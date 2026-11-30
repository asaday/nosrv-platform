import type { AppRecord, VersionRecord } from "./types.ts";

export interface AppRow {
  id: string;
  name: string;
  source_key: string;
  route_prefix: string;
  env: string | null;
  desired_state: "running" | "stopped";
  desired_replicas: number;
  created_at: string | Date;
  updated_at: string | Date;
  active_version_id: string | null;
  active_digest: string | null;
}

export interface VersionRow {
  id: string;
  app_id: string;
  digest: string;
  artifact_key: string;
  created_at: string | Date;
}

export interface SecretRow {
  name: string;
  encrypted_value: string;
  updated_at: string | Date;
}

export interface RuntimeInstanceRow {
  slot_key: string;
  app_id: string;
  slot: number;
  version_id: string;
  host_id: string;
  endpoint: string;
  expires_at: string | Date;
}

export function desiredReplicas(value: unknown, fallback = 1): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 100) {
    throw new Error("replicas must be an integer between 1 and 100");
  }
  return Number(value);
}

export function storedTimestamp(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  const timezone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  return new Date(timezone ? value : value.replace(" ", "T") + "Z").toISOString();
}

export function rowToApp(row: AppRow): AppRecord {
  return {
    id: row.id,
    name: row.name,
    sourcePath: "",
    sourceKey: row.source_key,
    routePrefix: row.route_prefix,
    env: row.env ? (JSON.parse(row.env) as Record<string, string>) : {},
    desiredState: row.desired_state,
    desiredReplicas: Number(row.desired_replicas),
    ...(row.active_version_id ? { activeVersionId: row.active_version_id } : {}),
    ...(row.active_digest ? { activeDigest: row.active_digest } : {}),
    createdAt: storedTimestamp(row.created_at),
    updatedAt: storedTimestamp(row.updated_at),
  };
}

export function rowToVersion(row: VersionRow): VersionRecord {
  return {
    id: row.id,
    appId: row.app_id,
    digest: row.digest,
    artifactKey: row.artifact_key,
    createdAt: storedTimestamp(row.created_at),
  };
}
