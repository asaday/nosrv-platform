import type { ChildProcess } from "node:child_process";
import type { AppSchedule, Database, ObjectStorage } from "@nosrv/core";
import type { PlatformAuthOptions } from "./auth.ts";

export interface FilesystemPermissions {
  read: string[];
  write: string[];
}
export type AppPermissions = "*" | { filesystem?: FilesystemPermissions; childProcess?: true };
export interface AppMeta {
  description?: string;
  icon?: string;
}
export interface PlatformToolConfiguration {
  provider?: "mcp";
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  timeoutMs?: number;
  auth?: {
    type: "oauth";
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
  };
  allowedTools?: string[];
  deniedTools?: string[];
}

export interface StaticDirectoryMount {
  route: string;
  directory: string;
  cacheControl?: string;
}

export interface AppRecord {
  id: string;
  name: string;
  sourcePath: string;
  sourceKey: string;
  routePrefix: string;
  env: Record<string, string>;
  desiredState: "running" | "stopped";
  desiredReplicas: number;
  permissions?: AppPermissions;
  configuredEnvironment?: Record<string, string>;
  schedules?: AppSchedule[];
  timezone?: string;
  meta?: AppMeta;
  activeVersionId?: string;
  activeDigest?: string;
  createdAt: string;
  updatedAt: string;
  healthyInstances?: number;
  loadError?: string;
}

export interface VersionRecord {
  id: string;
  appId: string;
  digest: string;
  artifactKey: string;
  permissions?: AppPermissions;
  createdAt: string;
}

export interface PlatformOptions {
  hostname?: string;
  port?: number;
  publicUrl?: string;
  databasePath?: string;
  platformDatabase?: Database;
  closePlatformDatabase?: () => Promise<void> | void;
  appsRoot?: string;
  dataRoot?: string;
  artifactStorage?: ObjectStorage;
  artifactCacheRoot?: string;
  analyticsStorage?: ObjectStorage;
  analyticsFlushIntervalMs?: number;
  analyticsSegmentBytes?: number;
  analyticsRetentionDays?: number;
  hostId?: string;
  runtimeEndpoint?: string;
  leaseDurationMs?: number;
  role?: "all" | "gateway" | "runtime";
  internalSecret?: string;
  secretsMasterKey?: Buffer;
  auth?: PlatformAuthOptions;
  uploadLimitBytes?: number;
  allowUnrestrictedApps?: boolean;
  capabilityBackends?: { db: string; kv: string; storage: string };
  capabilityEnvironment?: NodeJS.ProcessEnv;
  cliPath?: string;
  studioUrl?: string;
  studioToken?: string;
  tools?: Record<string, PlatformToolConfiguration>;
  staticDirectories?: StaticDirectoryMount[];
  logger?: Pick<Console, "info" | "warn" | "error">;
}

export interface RunningInstance {
  app: AppRecord;
  port: number;
  process: ChildProcess;
  ready: Promise<void>;
  startedAt: number;
  slot: number;
}

export type RuntimeStatus = "starting" | "running" | "stopped" | "failed";
export interface RuntimeState {
  status: RuntimeStatus;
  logs: string[];
}

export interface AppActions {
  start: boolean;
  stop: boolean;
  restart: boolean;
  scale: boolean;
  delete: boolean;
}

export type PublicApp = Omit<AppRecord, "env"> & {
  envNames: string[];
  status: RuntimeStatus;
  actions: AppActions;
};

export interface AppLogs {
  logs: string[];
  truncated: boolean;
}
