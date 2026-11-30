import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import type { ObjectStorage } from "@nosrv/core";

const PREFIX = "access-logs/v1";
const MAX_QUERY_RECORDS = 1_000_000;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const LATENCY_BUCKETS = [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, Infinity];

export type AccessLogOutcome =
  "completed" | "client_aborted" | "upstream_failed" | "platform_failed";

export interface AccessLogRecord {
  schema: 1;
  timestamp: number;
  appId: string;
  versionId?: string;
  principalId?: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  outcome: AccessLogOutcome;
}

export interface AccessAnalyticsPoint {
  timestamp: string;
  requests: number;
  errors: number;
  averageLatencyMs: number;
}

export interface AccessAnalytics {
  from: string;
  to: string;
  interval: "hour" | "day";
  summary: {
    requests: number;
    uniqueUsers: number;
    anonymousRequests: number;
    errorRate: number;
    averageLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    p99LatencyMs: number;
  };
  statusClasses: Record<"2xx" | "3xx" | "4xx" | "5xx" | "other", number>;
  outcomes: Record<AccessLogOutcome, number>;
  series: AccessAnalyticsPoint[];
  users: Array<{ principalId?: string; requests: number; errors: number; lastActive: string }>;
}

export interface AccessLogOptions {
  storage: ObjectStorage;
  hostId: string;
  flushIntervalMs?: number;
  segmentBytes?: number;
  retentionDays?: number;
  logger?: Pick<Console, "warn" | "error">;
}

function dayPrefix(date: Date): string {
  const day = date.toISOString().slice(0, 10).replaceAll("-", "/");
  return `${PREFIX}/${day}/`;
}

function segmentKey(date: Date, hostId: string, bootId: string, sequence: number): string {
  const timestamp = date.toISOString().replaceAll(/[-:.]/g, "");
  return `${dayPrefix(date)}${timestamp}-${encodeURIComponent(hostId)}-${bootId}-${String(sequence).padStart(8, "0")}.ndjson.gz`;
}

function validRecord(value: unknown): value is AccessLogRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<AccessLogRecord>;
  return (
    record.schema === 1 &&
    Number.isFinite(record.timestamp) &&
    typeof record.appId === "string" &&
    typeof record.method === "string" &&
    typeof record.path === "string" &&
    Number.isInteger(record.status) &&
    Number.isFinite(record.durationMs) &&
    ["completed", "client_aborted", "upstream_failed", "platform_failed"].includes(
      String(record.outcome),
    )
  );
}

async function listPrefix(storage: ObjectStorage, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const result = await storage.list({ prefix, ...(cursor ? { cursor } : {}), limit: 1000 });
    keys.push(...result.objects.map(({ key }) => key));
    cursor = result.truncated ? result.cursor : undefined;
  } while (cursor);
  return keys;
}

async function readLines(
  body: ReadableStream<Uint8Array>,
  consume: (line: string) => void,
): Promise<void> {
  const decompressor = new DecompressionStream("gzip") as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >;
  const reader = body.pipeThrough(decompressor).getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let expandedBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    expandedBytes += value.byteLength;
    if (expandedBytes > MAX_EXPANDED_BYTES) throw new Error("Analytics data exceeds query limit");
    pending += decoder.decode(value, { stream: true });
    if (Buffer.byteLength(pending) > MAX_LINE_BYTES && !pending.includes("\n")) {
      throw new Error("Analytics record exceeds line limit");
    }
    let newline: number;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES)
        throw new Error("Analytics record exceeds line limit");
      if (line) consume(line);
    }
  }
  pending += decoder.decode();
  if (pending) consume(pending);
}

function percentile(histogram: number[], total: number, fraction: number): number {
  if (!total) return 0;
  const target = Math.ceil(total * fraction);
  let count = 0;
  for (let index = 0; index < histogram.length; index += 1) {
    count += histogram[index];
    if (count >= target)
      return LATENCY_BUCKETS[index] === Infinity ? 10_000 : LATENCY_BUCKETS[index];
  }
  return 0;
}

export class AccessLogService {
  readonly #storage: ObjectStorage;
  readonly #hostId: string;
  readonly #bootId = randomUUID();
  readonly #flushIntervalMs: number;
  readonly #segmentBytes: number;
  readonly #retentionDays: number;
  readonly #logger: Pick<Console, "warn" | "error">;
  #lines: string[] = [];
  #bytes = 0;
  #sequence = 0;
  #timer?: NodeJS.Timeout;
  #cleanupTimer?: NodeJS.Timeout;
  #uploads = Promise.resolve();
  #closed = false;

  constructor(options: AccessLogOptions) {
    this.#storage = options.storage;
    this.#hostId = options.hostId;
    this.#flushIntervalMs = options.flushIntervalMs ?? 5 * 60 * 1000;
    this.#segmentBytes = options.segmentBytes ?? 1024 * 1024;
    this.#retentionDays = options.retentionDays ?? 180;
    this.#logger = options.logger ?? console;
  }

  start(): void {
    if (this.#timer || this.#closed) return;
    this.#timer = setInterval(() => void this.flush(), this.#flushIntervalMs);
    this.#timer.unref();
    this.#cleanupTimer = setInterval(
      () =>
        void this.cleanup().catch((error) => this.#logger.warn("Access log cleanup failed", error)),
      24 * 60 * 60 * 1000,
    );
    this.#cleanupTimer.unref();
  }

  record(record: AccessLogRecord): void {
    if (this.#closed) return;
    const line = `${JSON.stringify(record)}\n`;
    this.#lines.push(line);
    this.#bytes += Buffer.byteLength(line);
    if (this.#bytes >= this.#segmentBytes) void this.flush();
  }

  async flush(): Promise<void> {
    if (this.#lines.length) {
      const lines = this.#lines;
      this.#lines = [];
      this.#bytes = 0;
      const createdAt = new Date();
      const key = segmentKey(createdAt, this.#hostId, this.#bootId, ++this.#sequence);
      this.#uploads = this.#uploads
        .then(async () => {
          const compressed = gzipSync(lines.join(""));
          await this.#storage.put(key, compressed, {
            contentType: "application/x-ndjson",
            customMetadata: { contentEncoding: "gzip", schema: "1" },
          });
        })
        .catch((error) => this.#logger.error("Access log upload failed", error));
    }
    await this.#uploads;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    if (this.#cleanupTimer) clearInterval(this.#cleanupTimer);
    await this.flush();
  }

  async cleanup(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.#retentionDays * 24 * 60 * 60 * 1000);
    cutoff.setUTCHours(0, 0, 0, 0);
    const keys = await listPrefix(this.#storage, `${PREFIX}/`);
    const expired = keys.filter((key) => {
      const match = key.match(/^access-logs\/v1\/(\d{4})\/(\d{2})\/(\d{2})\//);
      if (!match) return false;
      const day = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z`);
      return Number.isFinite(day.getTime()) && day < cutoff;
    });
    await Promise.all(expired.map((key) => this.#storage.delete(key)));
    return expired.length;
  }

  async query(
    appId: string,
    from: Date,
    to: Date,
    interval: "hour" | "day",
  ): Promise<AccessAnalytics> {
    await this.flush();
    const keys: string[] = [];
    const cursor = new Date(from);
    cursor.setUTCHours(0, 0, 0, 0);
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    while (cursor < to) {
      keys.push(...(await listPrefix(this.#storage, dayPrefix(cursor))));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    let requests = 0;
    let anonymousRequests = 0;
    let totalLatency = 0;
    const users = new Set<string>();
    const userStats = new Map<string, { requests: number; errors: number; lastActive: number }>();
    const statusClasses = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 };
    const outcomes = { completed: 0, client_aborted: 0, upstream_failed: 0, platform_failed: 0 };
    const histogram = Array<number>(LATENCY_BUCKETS.length).fill(0);
    const points = new Map<string, { requests: number; errors: number; latency: number }>();

    const consume = (line: string) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return;
      }
      if (
        !validRecord(value) ||
        value.appId !== appId ||
        value.timestamp < from.getTime() ||
        value.timestamp >= to.getTime()
      )
        return;
      requests += 1;
      if (requests > MAX_QUERY_RECORDS) throw new Error("Analytics record limit exceeded");
      totalLatency += value.durationMs;
      const statusKey =
        value.status >= 200 && value.status < 600 ? `${Math.floor(value.status / 100)}xx` : "other";
      statusClasses[statusKey as keyof typeof statusClasses] += 1;
      outcomes[value.outcome] += 1;
      const bucket = LATENCY_BUCKETS.findIndex((limit) => value.durationMs <= limit);
      histogram[bucket === -1 ? histogram.length - 1 : bucket] += 1;
      if (value.principalId) {
        users.add(value.principalId);
        const current = userStats.get(value.principalId) ?? {
          requests: 0,
          errors: 0,
          lastActive: 0,
        };
        current.requests += 1;
        if (value.status >= 400) current.errors += 1;
        current.lastActive = Math.max(current.lastActive, value.timestamp);
        userStats.set(value.principalId, current);
      } else anonymousRequests += 1;
      const pointDate = new Date(value.timestamp);
      if (interval === "hour") pointDate.setUTCMinutes(0, 0, 0);
      else pointDate.setUTCHours(0, 0, 0, 0);
      const pointKey = pointDate.toISOString();
      const point = points.get(pointKey) ?? { requests: 0, errors: 0, latency: 0 };
      point.requests += 1;
      if (value.status >= 400) point.errors += 1;
      point.latency += value.durationMs;
      points.set(pointKey, point);
    };

    for (const key of keys) {
      const object = await this.#storage.get(key);
      if (object) await readLines(object.body, consume);
    }
    const errors = statusClasses["4xx"] + statusClasses["5xx"];
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      interval,
      summary: {
        requests,
        uniqueUsers: users.size,
        anonymousRequests,
        errorRate: requests ? errors / requests : 0,
        averageLatencyMs: requests ? Math.round(totalLatency / requests) : 0,
        p50LatencyMs: percentile(histogram, requests, 0.5),
        p95LatencyMs: percentile(histogram, requests, 0.95),
        p99LatencyMs: percentile(histogram, requests, 0.99),
      },
      statusClasses,
      outcomes,
      series: [...points.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([timestamp, point]) => ({
          timestamp,
          requests: point.requests,
          errors: point.errors,
          averageLatencyMs: Math.round(point.latency / point.requests),
        })),
      users: [...userStats.entries()]
        .map(([principalId, value]) => ({
          principalId,
          ...value,
          lastActive: new Date(value.lastActive).toISOString(),
        }))
        .sort((left, right) => right.requests - left.requests)
        .slice(0, 100),
    };
  }
}
