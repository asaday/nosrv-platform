import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { FilesystemObjectStorage } from "nosrv/runtime/filesystem";
import { AccessLogService } from "../apps/platform/src/access-logs.ts";

test("access logs flush compressed records and calculate analytics", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-access-logs-"));
  try {
    const storage = new FilesystemObjectStorage(root);
    const service = new AccessLogService({ storage, hostId: "gateway-1", segmentBytes: 1 });
    const timestamp = Date.now();
    service.record({
      schema: 1,
      timestamp,
      appId: "app-one",
      principalId: "principal-1",
      method: "GET",
      path: "/items",
      status: 200,
      durationMs: 42,
      outcome: "completed",
    });
    service.record({
      schema: 1,
      timestamp: timestamp + 1,
      appId: "app-one",
      method: "POST",
      path: "/items",
      status: 503,
      durationMs: 600,
      outcome: "upstream_failed",
    });
    service.record({
      schema: 1,
      timestamp,
      appId: "another-app",
      method: "GET",
      path: "/",
      status: 200,
      durationMs: 5,
      outcome: "completed",
    });
    await service.close();

    const analytics = await service.query(
      "app-one",
      new Date(timestamp - 1_000),
      new Date(timestamp + 2_000),
      "hour",
    );
    assert.equal(analytics.summary.requests, 2);
    assert.equal(analytics.summary.uniqueUsers, 1);
    assert.equal(analytics.summary.anonymousRequests, 1);
    assert.equal(analytics.summary.errorRate, 0.5);
    assert.equal(analytics.summary.averageLatencyMs, 321);
    assert.equal(analytics.statusClasses["2xx"], 1);
    assert.equal(analytics.statusClasses["5xx"], 1);
    assert.equal(analytics.outcomes.upstream_failed, 1);
    assert.equal(analytics.series.length, 1);
    assert.deepEqual(
      analytics.users.map(({ principalId, requests }) => ({ principalId, requests })),
      [{ principalId: "principal-1", requests: 1 }],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("access log queries include records still waiting for the periodic flush", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-access-live-"));
  try {
    const storage = new FilesystemObjectStorage(root);
    const service = new AccessLogService({
      storage,
      hostId: "gateway-1",
      flushIntervalMs: 5 * 60 * 1000,
    });
    const timestamp = Date.now();
    service.record({
      schema: 1,
      timestamp,
      appId: "app-one",
      method: "GET",
      path: "/",
      status: 200,
      durationMs: 12,
      outcome: "completed",
    });

    const analytics = await service.query(
      "app-one",
      new Date(timestamp - 1_000),
      new Date(timestamp + 1_000),
      "hour",
    );

    assert.equal(analytics.summary.requests, 1);
    await service.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("access log cleanup removes only expired dated segments", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-access-retention-"));
  try {
    const storage = new FilesystemObjectStorage(root);
    const service = new AccessLogService({ storage, hostId: "gateway-1", retentionDays: 180 });
    const body = gzipSync("{}\n");
    await storage.put("access-logs/v1/2024/01/01/old.ndjson.gz", body);
    await storage.put("access-logs/v1/2024/12/31/recent.ndjson.gz", body);
    await storage.put("unrelated/object", body);

    assert.equal(await service.cleanup(new Date("2025-01-01T12:00:00.000Z")), 1);
    assert.equal(await storage.get("access-logs/v1/2024/01/01/old.ndjson.gz"), null);
    assert.notEqual(await storage.get("access-logs/v1/2024/12/31/recent.ndjson.gz"), null);
    assert.notEqual(await storage.get("unrelated/object"), null);
    await service.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
