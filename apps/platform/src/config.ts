import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse } from "yaml";
import type { StaticDirectoryMount } from "./types.ts";

export type PlatformNodeRole = "all" | "gateway" | "runtime";
export type PlatformKVBackend = "sqlite" | "redis";
export type PlatformDatabaseBackend = "sqlite" | "postgres";
export type PlatformObjectBackend = "filesystem" | "s3" | "gcs";

export type PlatformAuthConfig =
  | { mode: "none" }
  | { mode: "local" }
  | {
      mode: "oidc";
      issuer: string;
      clientId: string;
      clientSecret?: string;
      clientSecretFile?: string;
      adminEmails: string[];
      allowedEmails: string[];
      allowedDomains: string[];
      providerName?: string;
      allowHttpIssuer: boolean;
    };

export interface PlatformConfig {
  server: {
    host: string;
    port: number;
    publicUrl?: string;
    uploadLimitBytes?: number;
  };
  role: PlatformNodeRole;
  hostId?: string;
  runtimeEndpoint?: string;
  paths: {
    database: string;
    apps?: string;
    data: string;
    artifactCache: string;
    cli?: string;
  };
  capabilities: {
    kv: {
      backend: PlatformKVBackend;
      redisUrl?: string;
    };
    database: {
      backend: PlatformDatabaseBackend;
      postgresUrl?: string;
    };
    storage: {
      backend: PlatformObjectBackend;
      bucket?: string;
    };
  };
  artifacts: {
    backend: PlatformObjectBackend;
    bucket?: string;
    filesystemRoot: string;
  };
  analytics: {
    enabled: boolean;
    backend: PlatformObjectBackend;
    bucket?: string;
    filesystemRoot: string;
    flushIntervalSeconds: number;
    segmentBytes: number;
    retentionDays: number;
  };
  secrets: {
    internalSecretFile?: string;
    masterKeyFile?: string;
    toolCredentialsFile?: string;
  };
  auth: PlatformAuthConfig;
  allowUnrestrictedApps: boolean;
  studio?: { url: string; tokenFile: string };
  tools: Record<
    string,
    {
      provider: "mcp";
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
  >;
  staticDirectories: StaticDirectoryMount[];
}

const defaults: PlatformConfig = {
  server: {
    host: "0.0.0.0",
    port: 8080,
  },
  role: "all",
  paths: {
    database: "/var/lib/nosrv/platform.sqlite",
    data: "/var/lib/nosrv/apps",
    artifactCache: "/var/cache/nosrv/artifacts",
  },
  capabilities: {
    kv: { backend: "sqlite" },
    database: { backend: "sqlite" },
    storage: { backend: "filesystem" },
  },
  artifacts: {
    backend: "filesystem",
    filesystemRoot: "/var/lib/nosrv/artifacts",
  },
  analytics: {
    enabled: false,
    backend: "filesystem",
    filesystemRoot: "/var/lib/nosrv/analytics",
    flushIntervalSeconds: 300,
    segmentBytes: 1024 * 1024,
    retentionDays: 180,
  },
  secrets: {},
  auth: { mode: "local" },
  allowUnrestrictedApps: false,
  tools: {},
  staticDirectories: [],
};

export class PlatformConfigurationError extends Error {
  override readonly name = "PlatformConfigurationError";
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: string[], path: string): void {
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unexpected.length) throw new Error(`Unknown ${path} setting: ${unexpected.join(", ")}`);
}

function string(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} must be a string`);
  return value;
}

function boolean(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  return value;
}

function positiveInteger(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new Error(`${path} must be a positive integer`);
  }
  return Number(value);
}

function stringArray(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry)) {
    throw new Error(`${path} must be a string array`);
  }
  if (new Set(value).size !== value.length) throw new Error(`${path} contains duplicates`);
  return value;
}

function enumeration<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`${path} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function requiredEnumeration<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (value === undefined) throw new Error(`${path} is required`);
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`${path} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

async function parsePlatformConfig(
  path = process.env.NOSRV_CONFIG ?? "/etc/nosrv/platform.yaml",
): Promise<PlatformConfig> {
  let source: unknown;
  try {
    source = parse(await readFile(resolve(path), "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT") {
      throw new Error(`Platform configuration file not found: ${path}`);
    }
    throw error;
  }

  const root = object(source, "Platform configuration");
  keys(
    root,
    [
      "server",
      "role",
      "hostId",
      "runtimeEndpoint",
      "paths",
      "capabilities",
      "artifacts",
      "analytics",
      "secrets",
      "auth",
      "allowUnrestrictedApps",
      "studio",
      "tools",
      "static",
    ],
    "Platform configuration",
  );

  const server = object(root.server, "server");
  keys(server, ["host", "port", "publicUrl", "uploadLimitBytes"], "server");
  const paths = object(root.paths, "paths");
  keys(paths, ["database", "apps", "data", "artifactCache", "cli"], "paths");
  const capabilities = object(root.capabilities, "capabilities");
  keys(capabilities, ["kv", "database", "storage"], "capabilities");
  const kv = object(capabilities.kv, "capabilities.kv");
  keys(kv, ["backend", "redisUrl"], "capabilities.kv");
  const database = object(capabilities.database, "capabilities.database");
  keys(database, ["backend", "postgresUrl"], "capabilities.database");
  const storage = object(capabilities.storage, "capabilities.storage");
  keys(storage, ["backend", "bucket"], "capabilities.storage");
  const artifacts = object(root.artifacts, "artifacts");
  keys(artifacts, ["backend", "bucket", "filesystemRoot"], "artifacts");
  const analytics = object(root.analytics, "analytics");
  keys(
    analytics,
    [
      "enabled",
      "backend",
      "bucket",
      "filesystemRoot",
      "flushIntervalSeconds",
      "segmentBytes",
      "retentionDays",
    ],
    "analytics",
  );
  const secrets = object(root.secrets, "secrets");
  keys(secrets, ["internalSecretFile", "masterKeyFile", "toolCredentialsFile"], "secrets");
  const studio = object(root.studio, "studio");
  keys(studio, ["url", "tokenFile"], "studio");
  const configuredTools = object(root.tools, "tools");
  const configuredStatic = root.static === undefined ? [] : root.static;
  if (!Array.isArray(configuredStatic)) throw new Error("static must be an array");
  const staticDirectories: StaticDirectoryMount[] = configuredStatic.map((entry, index) => {
    const value = object(entry, `static[${index}]`);
    keys(value, ["route", "directory", "cacheControl"], `static[${index}]`);
    const route = string(value.route, `static[${index}].route`);
    const directory = string(value.directory, `static[${index}].directory`);
    const cacheControl = string(value.cacheControl, `static[${index}].cacheControl`);
    if (!route) throw new Error(`static[${index}].route is required`);
    if (!directory) throw new Error(`static[${index}].directory is required`);
    return { route, directory, ...(cacheControl ? { cacheControl } : {}) };
  });
  const staticRoutes = staticDirectories.map((entry) => {
    let normalized = entry.route.trim();
    if (!normalized.startsWith("/")) normalized = `/${normalized}`;
    return normalized.replace(/\/+$/, "") || "/";
  });
  if (new Set(staticRoutes).size !== staticRoutes.length) {
    throw new Error("static routes must be unique");
  }
  const tools: PlatformConfig["tools"] = {};
  for (const [name, configured] of Object.entries(configuredTools)) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name)) throw new Error(`Invalid tool name: ${name}`);
    const toolGroup = object(configured, `tools.${name}`);
    keys(
      toolGroup,
      [
        "provider",
        "url",
        "command",
        "args",
        "env",
        "headers",
        "timeoutMs",
        "auth",
        "allowedTools",
        "deniedTools",
      ],
      `tools.${name}`,
    );
    const provider =
      toolGroup.provider === undefined
        ? "mcp"
        : requiredEnumeration(toolGroup.provider, ["mcp"], `tools.${name}.provider`);
    const url = string(toolGroup.url, `tools.${name}.url`);
    const command = string(toolGroup.command, `tools.${name}.command`);
    const args = stringArray(toolGroup.args, `tools.${name}.args`);
    const envValue = object(toolGroup.env, `tools.${name}.env`);
    const env = Object.fromEntries(
      Object.entries(envValue).map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string") {
          throw new Error(`tools.${name}.env must be a string environment map`);
        }
        return [key, value];
      }),
    );
    const headersValue = object(toolGroup.headers, `tools.${name}.headers`);
    const headers = Object.fromEntries(
      Object.entries(headersValue).map(([key, value]) => {
        if (!key || typeof value !== "string") {
          throw new Error(`tools.${name}.headers must be a string map`);
        }
        return [key, value];
      }),
    );
    if (Boolean(url) === Boolean(command)) {
      throw new Error(`tools.${name} must configure exactly one of url or command`);
    }
    if (url && !/^https?:\/\//.test(url)) throw new Error(`tools.${name}.url must be an HTTP URL`);
    if (!command && (toolGroup.args !== undefined || toolGroup.env !== undefined)) {
      throw new Error(`tools.${name}.args and env require command`);
    }
    const timeoutMs = positiveInteger(toolGroup.timeoutMs, `tools.${name}.timeoutMs`);
    const authValue = object(toolGroup.auth, `tools.${name}.auth`);
    keys(authValue, ["type", "clientId", "clientSecret", "scopes"], `tools.${name}.auth`);
    if (toolGroup.auth !== undefined)
      requiredEnumeration(authValue.type, ["oauth"], `tools.${name}.auth.type`);
    if (toolGroup.auth !== undefined && !url) throw new Error(`tools.${name}.auth requires url`);
    const clientId = string(authValue.clientId, `tools.${name}.auth.clientId`);
    const clientSecret = string(authValue.clientSecret, `tools.${name}.auth.clientSecret`);
    const scopes = stringArray(authValue.scopes, `tools.${name}.auth.scopes`);
    const allowedTools = stringArray(toolGroup.allowedTools, `tools.${name}.allowedTools`);
    const deniedTools = stringArray(toolGroup.deniedTools, `tools.${name}.deniedTools`);
    const overlap = allowedTools?.filter((tool) => deniedTools?.includes(tool)) ?? [];
    if (overlap.length) {
      throw new Error(`tools.${name} allows and denies the same tools: ${overlap.join(", ")}`);
    }
    tools[name] = {
      provider,
      ...(url ? { url } : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(toolGroup.auth !== undefined
        ? {
            auth: {
              type: "oauth",
              ...(clientId ? { clientId } : {}),
              ...(clientSecret ? { clientSecret } : {}),
              ...(scopes ? { scopes } : {}),
            },
          }
        : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(deniedTools ? { deniedTools } : {}),
    };
  }
  const auth = object(root.auth, "auth");
  keys(
    auth,
    [
      "mode",
      "issuer",
      "clientId",
      "clientSecret",
      "clientSecretFile",
      "adminEmails",
      "allowedEmails",
      "allowedDomains",
      "providerName",
      "allowHttpIssuer",
    ],
    "auth",
  );
  const authMode = enumeration(auth.mode, ["none", "local", "oidc"], "auth.mode", "local");
  const publicUrl = string(server.publicUrl, "server.publicUrl");
  const uploadLimitBytes = positiveInteger(server.uploadLimitBytes, "server.uploadLimitBytes");
  const hostId = string(root.hostId, "hostId");
  const runtimeEndpoint = string(root.runtimeEndpoint, "runtimeEndpoint");
  const appsPath = string(paths.apps, "paths.apps");
  const cliPath = string(paths.cli, "paths.cli");
  const redisUrl = string(kv.redisUrl, "capabilities.kv.redisUrl");
  const postgresUrl = string(database.postgresUrl, "capabilities.database.postgresUrl");
  const storageBucket = string(storage.bucket, "capabilities.storage.bucket");
  const artifactBucket = string(artifacts.bucket, "artifacts.bucket");
  const analyticsBucket = string(analytics.bucket, "analytics.bucket");
  const internalSecretFile = string(secrets.internalSecretFile, "secrets.internalSecretFile");
  const masterKeyFile = string(secrets.masterKeyFile, "secrets.masterKeyFile");
  const toolCredentialsFile = string(secrets.toolCredentialsFile, "secrets.toolCredentialsFile");
  const issuer = string(auth.issuer, "auth.issuer");
  const clientId = string(auth.clientId, "auth.clientId");
  const clientSecret = string(auth.clientSecret, "auth.clientSecret");
  const clientSecretFile = string(auth.clientSecretFile, "auth.clientSecretFile");
  const adminEmails = stringArray(auth.adminEmails, "auth.adminEmails")?.map((email) =>
    email.trim().toLowerCase(),
  );
  const allowedEmails = stringArray(auth.allowedEmails, "auth.allowedEmails")?.map((email) =>
    email.trim().toLowerCase(),
  );
  const allowedDomains = stringArray(auth.allowedDomains, "auth.allowedDomains")?.map((domain) =>
    domain.trim().toLowerCase(),
  );
  const providerName = string(auth.providerName, "auth.providerName");
  const studioUrl = string(studio.url, "studio.url");
  const studioTokenFile = string(studio.tokenFile, "studio.tokenFile");

  const config: PlatformConfig = {
    server: {
      host: string(server.host, "server.host") ?? defaults.server.host,
      port: positiveInteger(server.port, "server.port") ?? defaults.server.port,
      ...(publicUrl ? { publicUrl } : {}),
      ...(uploadLimitBytes ? { uploadLimitBytes } : {}),
    },
    role: enumeration(root.role, ["all", "gateway", "runtime"], "role", defaults.role),
    ...(hostId ? { hostId } : {}),
    ...(runtimeEndpoint ? { runtimeEndpoint } : {}),
    paths: {
      database: string(paths.database, "paths.database") ?? defaults.paths.database,
      ...(appsPath ? { apps: appsPath } : {}),
      data: string(paths.data, "paths.data") ?? defaults.paths.data,
      artifactCache:
        string(paths.artifactCache, "paths.artifactCache") ?? defaults.paths.artifactCache,
      ...(cliPath ? { cli: cliPath } : {}),
    },
    capabilities: {
      kv: {
        backend: enumeration(
          kv.backend,
          ["sqlite", "redis"],
          "capabilities.kv.backend",
          defaults.capabilities.kv.backend,
        ),
        ...(redisUrl ? { redisUrl } : {}),
      },
      database: {
        backend: enumeration(
          database.backend,
          ["sqlite", "postgres"],
          "capabilities.database.backend",
          defaults.capabilities.database.backend,
        ),
        ...(postgresUrl ? { postgresUrl } : {}),
      },
      storage: {
        backend: enumeration(
          storage.backend,
          ["filesystem", "s3", "gcs"],
          "capabilities.storage.backend",
          defaults.capabilities.storage.backend,
        ),
        ...(storageBucket ? { bucket: storageBucket } : {}),
      },
    },
    artifacts: {
      backend: enumeration(
        artifacts.backend,
        ["filesystem", "s3", "gcs"],
        "artifacts.backend",
        defaults.artifacts.backend,
      ),
      ...(artifactBucket ? { bucket: artifactBucket } : {}),
      filesystemRoot:
        string(artifacts.filesystemRoot, "artifacts.filesystemRoot") ??
        defaults.artifacts.filesystemRoot,
    },
    analytics: {
      enabled: boolean(analytics.enabled, "analytics.enabled", defaults.analytics.enabled),
      backend: enumeration(
        analytics.backend,
        ["filesystem", "s3", "gcs"],
        "analytics.backend",
        defaults.analytics.backend,
      ),
      ...(analyticsBucket ? { bucket: analyticsBucket } : {}),
      filesystemRoot:
        string(analytics.filesystemRoot, "analytics.filesystemRoot") ??
        defaults.analytics.filesystemRoot,
      flushIntervalSeconds:
        positiveInteger(analytics.flushIntervalSeconds, "analytics.flushIntervalSeconds") ??
        defaults.analytics.flushIntervalSeconds,
      segmentBytes:
        positiveInteger(analytics.segmentBytes, "analytics.segmentBytes") ??
        defaults.analytics.segmentBytes,
      retentionDays:
        positiveInteger(analytics.retentionDays, "analytics.retentionDays") ??
        defaults.analytics.retentionDays,
    },
    secrets: {
      ...(internalSecretFile ? { internalSecretFile } : {}),
      ...(masterKeyFile ? { masterKeyFile } : {}),
      ...(toolCredentialsFile ? { toolCredentialsFile } : {}),
    },
    auth:
      authMode !== "oidc"
        ? { mode: authMode }
        : {
            mode: "oidc",
            issuer: issuer ?? "",
            clientId: clientId ?? "",
            ...(clientSecret ? { clientSecret } : {}),
            ...(clientSecretFile ? { clientSecretFile } : {}),
            adminEmails: adminEmails ?? [],
            allowedEmails: [...new Set(allowedEmails ?? [])],
            allowedDomains: [...new Set(allowedDomains ?? [])],
            ...(providerName ? { providerName } : {}),
            allowHttpIssuer: boolean(auth.allowHttpIssuer, "auth.allowHttpIssuer", false),
          },
    allowUnrestrictedApps: boolean(
      root.allowUnrestrictedApps,
      "allowUnrestrictedApps",
      defaults.allowUnrestrictedApps,
    ),
    ...(studioUrl && studioTokenFile
      ? { studio: { url: studioUrl, tokenFile: studioTokenFile } }
      : {}),
    tools,
    staticDirectories,
  };

  if (config.capabilities.kv.backend === "redis" && !config.capabilities.kv.redisUrl) {
    throw new Error("capabilities.kv.redisUrl is required when the KV backend is redis");
  }
  if (
    config.capabilities.database.backend === "postgres" &&
    !config.capabilities.database.postgresUrl
  ) {
    throw new Error(
      "capabilities.database.postgresUrl is required when the database backend is postgres",
    );
  }
  if (
    ["s3", "gcs"].includes(config.capabilities.storage.backend) &&
    !config.capabilities.storage.bucket
  ) {
    throw new Error("capabilities.storage.bucket is required for s3 or gcs storage");
  }
  if (["s3", "gcs"].includes(config.artifacts.backend) && !config.artifacts.bucket) {
    throw new Error("artifacts.bucket is required for s3 or gcs Artifacts");
  }
  if (
    config.analytics.enabled &&
    ["s3", "gcs"].includes(config.analytics.backend) &&
    !config.analytics.bucket
  ) {
    throw new Error("analytics.bucket is required for s3 or gcs Analytics");
  }
  if (config.role === "runtime" && !config.runtimeEndpoint) {
    throw new Error("runtimeEndpoint is required for a Runtime Host");
  }
  if (config.auth.mode === "oidc") {
    if (!config.auth.issuer) throw new Error("auth.issuer is required in oidc mode");
    if (!config.auth.clientId) throw new Error("auth.clientId is required in oidc mode");
    if (config.auth.clientSecret && config.auth.clientSecretFile) {
      throw new Error("auth.clientSecret and auth.clientSecretFile cannot both be set");
    }
    if (!config.auth.adminEmails.length) {
      throw new Error("auth.adminEmails must contain at least one email in oidc mode");
    }
    if (config.auth.adminEmails.some((email) => !/^[^@\s]+@[^@\s]+$/.test(email))) {
      throw new Error("auth.adminEmails must contain valid email addresses");
    }
    if (config.auth.allowedEmails.some((email) => !/^[^@\s]+@[^@\s]+$/.test(email))) {
      throw new Error("auth.allowedEmails must contain valid email addresses");
    }
    if (
      config.auth.allowedDomains.some(
        (domain) => !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || !domain.includes("."),
      )
    ) {
      throw new Error("auth.allowedDomains must contain valid domain names");
    }
    if (config.auth.allowedEmails.length || config.auth.allowedDomains.length) {
      const { allowedEmails, allowedDomains } = config.auth;
      const disallowedAdmins = config.auth.adminEmails.filter((email) => {
        const domain = email.slice(email.lastIndexOf("@") + 1);
        return !allowedEmails.includes(email) && !allowedDomains.includes(domain);
      });
      if (disallowedAdmins.length) {
        throw new Error(
          `auth.adminEmails must be included in the OIDC allowlist: ${disallowedAdmins.join(", ")}`,
        );
      }
    }
    if (!config.server.publicUrl) {
      throw new Error("server.publicUrl is required in oidc mode");
    }
    if (config.auth.allowHttpIssuer) {
      const hostname = new URL(config.auth.issuer).hostname;
      if (
        !["localhost", "127.0.0.1", "::1"].includes(hostname) &&
        !hostname.endsWith(".localhost")
      ) {
        throw new Error("auth.allowHttpIssuer may only be used with a localhost OIDC issuer");
      }
    }
  }
  if ((studioUrl && !studioTokenFile) || (!studioUrl && studioTokenFile)) {
    throw new Error("studio.url and studio.tokenFile must be configured together");
  }
  return config;
}

export async function loadPlatformConfig(
  path = process.env.NOSRV_CONFIG ?? "/etc/nosrv/platform.yaml",
): Promise<PlatformConfig> {
  try {
    return await parsePlatformConfig(path);
  } catch (error) {
    if (error instanceof PlatformConfigurationError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new PlatformConfigurationError(message, { cause: error });
  }
}
