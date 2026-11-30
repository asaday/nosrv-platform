import { PlatformServer } from "./index.ts";
import { loadPlatformConfig, PlatformConfigurationError } from "./config.ts";
import { parseSecretsMasterKey } from "./secrets.ts";
import { PostgresDatabase } from "@nosrv/postgres";
import { FilesystemObjectStorage } from "nosrv/runtime/filesystem";
import { GCSObjectStorage } from "@nosrv/google-cloud";
import { S3ObjectStorage } from "@nosrv/aws";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";

async function readSecret(path: string | undefined, name: string): Promise<string | undefined> {
  if (!path) return undefined;
  const value = (await readFile(path, "utf8")).replace(/[\r\n]+$/, "");
  if (!value) throw new Error(`${name} secret file is empty: ${path}`);
  return value;
}

const config = await loadPlatformConfig().catch((error: unknown) => {
  if (error instanceof PlatformConfigurationError) {
    console.error(`Platform configuration error: ${error.message}`);
    process.exit(1);
  }
  throw error;
});
const internalSecret = await readSecret(
  config.secrets.internalSecretFile,
  "Platform internal trust",
);
const secretsMasterKey = await readSecret(
  config.secrets.masterKeyFile,
  "App encryption master key",
);
const oidcClientSecret = await readSecret(
  config.auth.mode === "oidc" && !config.auth.clientSecret
    ? config.auth.clientSecretFile
    : undefined,
  "OIDC client",
);
const studioToken = await readSecret(config.studio?.tokenFile, "Studio integration");
const toolCredentialsSource = config.secrets.toolCredentialsFile
  ? await readFile(config.secrets.toolCredentialsFile, "utf8")
  : undefined;
const toolCredentialsValue = toolCredentialsSource
  ? (JSON.parse(toolCredentialsSource) as unknown)
  : {};
if (
  !toolCredentialsValue ||
  typeof toolCredentialsValue !== "object" ||
  Array.isArray(toolCredentialsValue)
) {
  throw new Error("Tool credentials file must contain a JSON object");
}
const toolCredentials = toolCredentialsValue as Record<string, unknown>;
const platformTools = Object.fromEntries(
  await Promise.all(
    Object.entries(config.tools).map(async ([name, configured]) => {
      const credentialValue = toolCredentials[name];
      if (
        credentialValue !== undefined &&
        (!credentialValue || typeof credentialValue !== "object" || Array.isArray(credentialValue))
      ) {
        throw new Error(`Tool credentials for ${name} must be an object`);
      }
      const credential = (credentialValue ?? {}) as Record<string, unknown>;
      const credentialHeaders = credential.headers;
      const credentialClientId = credential.clientId;
      const credentialClientSecret = credential.clientSecret;
      if (
        credentialHeaders !== undefined &&
        (typeof credentialHeaders !== "object" ||
          Array.isArray(credentialHeaders) ||
          Object.values(credentialHeaders as Record<string, unknown>).some(
            (value) => typeof value !== "string",
          ))
      ) {
        throw new Error(`Tool credential headers for ${name} must be a string map`);
      }
      if (
        credentialClientId !== undefined &&
        (typeof credentialClientId !== "string" || !credentialClientId)
      ) {
        throw new Error(`Tool credential clientId for ${name} must be a non-empty string`);
      }
      if (credentialClientSecret !== undefined && typeof credentialClientSecret !== "string") {
        throw new Error(`Tool credential clientSecret for ${name} must be a string`);
      }
      const headers = { ...configured.headers };
      for (const [headerName, headerValue] of Object.entries(
        (credentialHeaders as Record<string, string> | undefined) ?? {},
      )) {
        const existingName = Object.keys(headers).find(
          (configuredName) => configuredName.toLowerCase() === headerName.toLowerCase(),
        );
        if (existingName) delete headers[existingName];
        headers[headerName] = headerValue;
      }
      const clientId = (credentialClientId as string | undefined) ?? configured.auth?.clientId;
      const clientSecret =
        (credentialClientSecret as string | undefined) ?? configured.auth?.clientSecret;
      return [
        name,
        {
          ...(configured.provider ? { provider: configured.provider } : {}),
          ...(configured.url ? { url: configured.url } : {}),
          ...(configured.command ? { command: configured.command } : {}),
          ...(configured.args ? { args: configured.args } : {}),
          ...(configured.env ? { env: configured.env } : {}),
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(configured.timeoutMs ? { timeoutMs: configured.timeoutMs } : {}),
          ...(configured.auth
            ? {
                auth: {
                  type: "oauth",
                  ...(clientId ? { clientId: clientId as string } : {}),
                  ...(clientSecret ? { clientSecret: clientSecret as string } : {}),
                  ...(configured.auth?.scopes ? { scopes: configured.auth.scopes } : {}),
                },
              }
            : {}),
          ...(configured.allowedTools ? { allowedTools: configured.allowedTools } : {}),
          ...(configured.deniedTools ? { deniedTools: configured.deniedTools } : {}),
        },
      ];
    }),
  ),
);
if (config.role !== "all" && !internalSecret) {
  throw new Error("secrets.internalSecretFile is required for separated Platform roles");
}

const platformDatabase =
  config.capabilities.database.backend === "postgres"
    ? new PostgresDatabase(config.capabilities.database.postgresUrl!, "platform")
    : undefined;
const nodeHostname = hostname();
const hostId = config.hostId?.replaceAll("{hostname}", nodeHostname);
const runtimeEndpoint = config.runtimeEndpoint?.replaceAll("{hostname}", nodeHostname);
const analyticsStorage = config.analytics.enabled
  ? config.analytics.backend === "s3"
    ? new S3ObjectStorage(config.analytics.bucket!)
    : config.analytics.backend === "gcs"
      ? new GCSObjectStorage(config.analytics.bucket!)
      : new FilesystemObjectStorage(config.analytics.filesystemRoot)
  : undefined;
const platform = new PlatformServer({
  databasePath: config.paths.database,
  ...(platformDatabase
    ? { platformDatabase, closePlatformDatabase: () => platformDatabase.close() }
    : {}),
  ...(internalSecret ? { internalSecret } : {}),
  ...(secretsMasterKey ? { secretsMasterKey: parseSecretsMasterKey(secretsMasterKey) } : {}),
  auth:
    config.auth.mode !== "oidc"
      ? { mode: config.auth.mode }
      : {
          mode: "oidc",
          issuer: config.auth.issuer,
          clientId: config.auth.clientId,
          ...((config.auth.clientSecret ?? oidcClientSecret)
            ? { clientSecret: config.auth.clientSecret ?? oidcClientSecret }
            : {}),
          redirectUri: new URL("/_platform/auth/oidc/callback", config.server.publicUrl).href,
          adminEmails: config.auth.adminEmails,
          ...(config.auth.allowedEmails.length ? { allowedEmails: config.auth.allowedEmails } : {}),
          ...(config.auth.allowedDomains.length
            ? { allowedDomains: config.auth.allowedDomains }
            : {}),
          ...(config.auth.providerName ? { providerName: config.auth.providerName } : {}),
          ...(config.auth.allowHttpIssuer ? { allowHttpIssuer: true } : {}),
        },
  hostname: config.server.host,
  port: config.server.port,
  ...(config.server.publicUrl ? { publicUrl: config.server.publicUrl } : {}),
  ...(config.paths.apps ? { appsRoot: config.paths.apps } : {}),
  artifactStorage:
    config.artifacts.backend === "s3"
      ? new S3ObjectStorage(config.artifacts.bucket!)
      : config.artifacts.backend === "gcs"
        ? new GCSObjectStorage(config.artifacts.bucket!)
        : new FilesystemObjectStorage(config.artifacts.filesystemRoot),
  artifactCacheRoot: config.paths.artifactCache,
  ...(analyticsStorage
    ? {
        analyticsStorage,
        analyticsFlushIntervalMs: config.analytics.flushIntervalSeconds * 1000,
        analyticsSegmentBytes: config.analytics.segmentBytes,
        analyticsRetentionDays: config.analytics.retentionDays,
      }
    : {}),
  hostId,
  runtimeEndpoint,
  role: config.role,
  tools: platformTools,
  staticDirectories: config.staticDirectories,
  dataRoot: config.paths.data,
  ...(config.paths.cli ? { cliPath: config.paths.cli } : {}),
  ...(config.server.uploadLimitBytes ? { uploadLimitBytes: config.server.uploadLimitBytes } : {}),
  allowUnrestrictedApps: config.allowUnrestrictedApps,
  ...(config.studio && studioToken ? { studioUrl: config.studio.url, studioToken } : {}),
  capabilityBackends: {
    db: config.capabilities.database.backend,
    kv: config.capabilities.kv.backend,
    storage: config.capabilities.storage.backend,
  },
  capabilityEnvironment: {
    ...(config.capabilities.kv.redisUrl
      ? { NOSRV_PLATFORM_REDIS_URL: config.capabilities.kv.redisUrl }
      : {}),
    ...(config.capabilities.database.postgresUrl
      ? { NOSRV_PLATFORM_POSTGRES_URL: config.capabilities.database.postgresUrl }
      : {}),
    ...(config.capabilities.storage.bucket
      ? { NOSRV_PLATFORM_STORAGE_BUCKET: config.capabilities.storage.bucket }
      : {}),
  },
});

async function shutdown(signal: string): Promise<void> {
  console.info(`Received ${signal}; stopping nosrv Platform`);
  await platform.close();
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await platform.start();
