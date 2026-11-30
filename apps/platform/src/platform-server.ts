import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import * as tar from "tar";
import { parse } from "yaml";
import {
  EnvironmentSecrets,
  isAppName,
  MemoryResources,
  type AppContext,
  type NosrvApp,
  type ObjectStorage,
  type User,
} from "@nosrv/core";
import { PlatformStore, type PlatformUserRow } from "./store.ts";
import { PlatformAuth } from "./auth.ts";
import { PlatformAuthorization, type PlatformPrincipal } from "./authorization.ts";
import { SQLiteDatabase } from "nosrv/runtime/sqlite";
import { serveStaticFile } from "nosrv/runtime/static-files";
import { McpBinding, type McpToolDefinition } from "nosrv/runtime/mcp";
import { createPlatformAdminApp } from "./admin-app.ts";
import { createPlatformControlApp } from "./control-app.ts";
import { SecretCipher } from "./secrets.ts";
import { ToolOAuth } from "./tool-oauth.ts";
import { StdioMcpBinding } from "./stdio-mcp.ts";
import { readSourceConfiguration, validateArtifact, validateObjectKeys } from "./artifact.ts";
import { RuntimeHost, normalAppEnvironment } from "./runtime-host.ts";
import { AccessLogService, type AccessLogOutcome } from "./access-logs.ts";
import {
  appRouteRedirect,
  json,
  matchesPrefix,
  normalizeRoutePrefix,
  requestHasBody,
  sendWebResponse,
  staticMountRedirect,
  toWebRequest,
} from "./http.ts";
import type {
  AppMeta,
  AppPermissions,
  AppRecord,
  PlatformOptions,
  PublicApp,
  RuntimeStatus,
  StaticDirectoryMount,
  VersionRecord,
} from "./types.ts";
import {
  desiredReplicas,
  rowToApp,
  rowToVersion,
  storedTimestamp,
  type AppRow,
  type RuntimeInstanceRow,
  type SecretRow,
  type VersionRow,
} from "./records.ts";

export { SecretCipher, parseSecretsMasterKey } from "./secrets.ts";

interface ToolCatalogEntry {
  name: string;
  available: boolean;
  tools: McpToolDefinition[];
  auth?: { type: "oauth"; connected: boolean };
  error?: string;
}

type PolicyKind = "email" | "domain" | "group" | "role";

function normalizePolicyValues(kind: PolicyKind, value: unknown, label: string): string[] {
  const input = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,;]+/)
      : [];
  const values = [
    ...new Set(
      input
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => {
          const trimmed = entry.trim();
          return kind === "email" || kind === "domain"
            ? trimmed.toLowerCase().replace(/^@/, "")
            : trimmed;
        })
        .filter(Boolean),
    ),
  ];
  if (!values.length) throw new Error(`${label} value is required`);
  for (const normalized of values) {
    if (kind === "email" && !/^[^@\s]+@[^@\s]+$/.test(normalized)) {
      throw new Error(`${label} email is invalid: ${normalized}`);
    }
    if (kind === "domain" && (!normalized.includes(".") || normalized.includes("@"))) {
      throw new Error(`${label} domain is invalid: ${normalized}`);
    }
  }
  return values;
}

export class PlatformServer {
  readonly store: PlatformStore;
  readonly runtimeHost: RuntimeHost;
  readonly authorization: PlatformAuthorization;
  private server?: Server;
  private apps: AppRecord[] = [];
  private readonly hostname: string;
  private readonly port: number;
  private readonly appsRoot?: string;
  private readonly artifactStorage: ObjectStorage;
  private readonly artifactCacheRoot: string;
  private readonly artifactMaterializations = new Map<string, Promise<string>>();
  private readonly hostId: string;
  private runtimeEndpoint: string;
  private readonly leaseDurationMs: number;
  private readonly role: "all" | "gateway" | "runtime";
  private readonly runtimeToken: string;
  private readonly runtimeForwardToken: string;
  private readonly nextInstance = new Map<string, number>();
  private leaseTimer?: NodeJS.Timeout;
  private readonly leaseFences = new Map<string, NodeJS.Timeout>();
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly identityKey?: Buffer;
  private readonly uploadLimitBytes: number;
  private readonly adminApp: NosrvApp;
  private readonly controlApp: NosrvApp;
  private readonly systemAppContext: AppContext;
  private readonly databasePath: string;
  private readonly options: PlatformOptions;
  private readonly secretCipher?: SecretCipher;
  private readonly auth: PlatformAuth;
  private readonly studioUrl?: URL;
  private readonly studioToken?: string;
  private readonly toolOAuth: ToolOAuth;
  private readonly stdioTools = new Map<string, StdioMcpBinding>();
  private readonly toolCatalogCache = new Map<string, ToolCatalogEntry>();
  private readonly toolCatalogRefreshes = new Map<string, Promise<void>>();
  private readonly staticDirectories: StaticDirectoryMount[];
  private readonly accessLogs?: AccessLogService;

  constructor(options: PlatformOptions) {
    this.options = options;
    this.staticDirectories = (options.staticDirectories ?? []).map((mount) => ({
      ...mount,
      route: normalizeRoutePrefix(mount.route),
      directory: resolve(mount.directory),
    }));
    this.secretCipher = options.secretsMasterKey
      ? new SecretCipher(options.secretsMasterKey)
      : undefined;
    this.hostname = options.hostname ?? "0.0.0.0";
    this.port = options.port ?? 8080;
    this.appsRoot = options.appsRoot ? resolve(options.appsRoot) : undefined;
    this.logger = options.logger ?? console;
    this.accessLogs = options.analyticsStorage
      ? new AccessLogService({
          storage: options.analyticsStorage,
          hostId: options.hostId ?? "platform",
          ...(options.analyticsFlushIntervalMs
            ? { flushIntervalMs: options.analyticsFlushIntervalMs }
            : {}),
          ...(options.analyticsSegmentBytes ? { segmentBytes: options.analyticsSegmentBytes } : {}),
          ...(options.analyticsRetentionDays
            ? { retentionDays: options.analyticsRetentionDays }
            : {}),
          logger: this.logger,
        })
      : undefined;
    const internalSecret = options.internalSecret ?? crypto.randomUUID();
    this.identityKey = createHash("sha256")
      .update(`nosrv-runtime-identity\0${internalSecret}`)
      .digest();
    this.runtimeForwardToken = createHash("sha256")
      .update(`nosrv-runtime-forward\0${internalSecret}`)
      .digest("base64url");
    this.uploadLimitBytes = options.uploadLimitBytes ?? 100 * 1024 * 1024;
    this.adminApp = createPlatformAdminApp(
      resolve(dirname(fileURLToPath(import.meta.url)), "../ui"),
    );
    this.databasePath = resolve(options.databasePath ?? ".nosrv/platform-data/platform.sqlite");
    if (options.platformDatabase) {
      this.store = new PlatformStore(options.platformDatabase, options.closePlatformDatabase);
    } else {
      const database = new SQLiteDatabase(this.databasePath);
      this.store = new PlatformStore(database, () => database.close());
    }
    this.authorization = new PlatformAuthorization(
      this.store,
      options.auth?.mode === "oidc" ? options.auth.adminEmails : [],
    );
    this.auth = new PlatformAuth(this.store, options.auth);
    this.studioUrl = options.studioUrl ? new URL(options.studioUrl) : undefined;
    this.studioToken = options.studioToken;
    this.toolOAuth = new ToolOAuth(
      options.tools ?? {},
      this.store,
      this.secretCipher,
      options.publicUrl,
    );
    this.systemAppContext = {
      env: Object.freeze({}),
      secrets: new EnvironmentSecrets({}),
      resources: new MemoryResources(),
      tools: Object.freeze({}),
      log: {
        debug: (message, data) => this.logger.info(message, data),
        info: (message, data) => this.logger.info(message, data),
        warn: (message, data) => this.logger.warn(message, data),
        error: (message, data) => this.logger.error(message, data),
      },
      platform: { name: "nosrv-platform-system" },
      user: null,
      waitUntil: (promise) =>
        void promise.catch((error) =>
          this.logger.error("Control Plane System App background task failed", error),
        ),
    };
    this.controlApp = createPlatformControlApp({
      authorized: (request) => this.authorized(request),
      managementSession: async (request) => {
        const principal = await this.principal(request);
        return {
          authenticated: await this.authorization.canAccessManagement(principal),
          ...(principal ? { role: principal.role } : {}),
          ...(principal?.user ? { user: this.publicUser(principal.user) } : {}),
        };
      },
      userSession: async (request) => {
        if (this.auth.mode === "none") {
          const principal = await this.principal(request);
          return {
            authenticated: true,
            ...(principal ? { user: this.publicUser(principal.user), role: principal.role } : {}),
          };
        }
        const oidcUser = await this.auth.userFromRequest(request);
        if (oidcUser) {
          const principal = await this.authorization.principal(oidcUser);
          return { authenticated: true, user: this.publicUser(oidcUser), role: principal.role };
        }
        return { authenticated: false };
      },
      authMode: this.auth.mode,
      ...(this.options.auth?.mode === "oidc" && this.options.auth.providerName
        ? { authProviderName: this.options.auth.providerName }
        : {}),
      beginOidcLogin: (returnTo) =>
        this.auth.mode === "oidc" ? this.auth.beginLogin(returnTo) : Promise.resolve(undefined),
      finishOidcLogin: async (request) => {
        const result = await this.auth.finishLogin(request);
        return { cookie: result.cookie, returnTo: result.returnTo };
      },
      ...(this.auth.mode === "local"
        ? {
            loginLocal: async (request: Request, username: string, password: string) => {
              const result = await this.auth.loginLocal(request, username, password);
              return result
                ? { cookie: result.cookie, user: this.publicUser(result.user) }
                : undefined;
            },
            localSetupRequired: () => this.auth.localSetupRequired(),
            setupLocal: async (request: Request, username: string, password: string) => {
              const result = await this.auth.setupLocal(request, username, password);
              return result.status === "created"
                ? { ...result, user: this.publicUser(result.user) }
                : result;
            },
          }
        : {}),
      logoutUser: (request) => this.auth.logout(request),
      ...(this.auth.mode !== "none"
        ? {
            beginCliAuthorization: (request: Request) => this.auth.beginCliAuthorization(request),
            approveCliAuthorization: (request: Request, userCode: string) =>
              this.auth.approveCliAuthorization(request, userCode),
            finishCliAuthorization: (deviceCode: string) =>
              this.auth.finishCliAuthorization(deviceCode),
            revokeCliToken: (request: Request) => this.auth.revokeRequestToken(request),
          }
        : {}),
      authorizeAdmin: async (request) => this.authorization.isAdmin(await this.principal(request)),
      authorizeCreate: async (request) =>
        this.authorization.canCreateApp(await this.principal(request)),
      authorizeApp: (request, id, action) => this.canManageApp(request, id, action),
      authorizeDeployment: (request) => this.canDeploy(request),
      ui: this.adminApp,
      health: async () => {
        await this.store.health();
      },
      platformInfo: () => ({
        linkedApps: Boolean(this.appsRoot),
        unrestrictedApps: options.allowUnrestrictedApps === true,
        oidcEnabled: this.auth.mode === "oidc",
        uploadLimitBytes: this.uploadLimitBytes,
        studioEnabled: Boolean(this.studioUrl),
        backends: options.capabilityBackends ?? {
          db: "sqlite",
          kv: "sqlite",
          storage: "filesystem",
        },
      }),
      listTools: () => this.toolCatalog(),
      callTool: (group, tool, arguments_) => this.callTool(group, tool, arguments_),
      beginToolOAuth: (name) => this.toolOAuth.begin(name),
      finishToolOAuth: async (name, code, state) => {
        await this.toolOAuth.finish(name, code, state);
        await this.refreshToolCatalogEntry(name);
      },
      disconnectToolOAuth: async (name) => {
        const disconnected = await this.toolOAuth.disconnect(name);
        if (disconnected) await this.refreshToolCatalogEntry(name);
        return disconnected;
      },
      listAppsFor: async (request) => {
        const principal = await this.principal(request);
        const managedIds = await this.authorization.managementAppIds(principal);
        const visible = (
          managedIds === "all"
            ? this.apps
            : principal
              ? (
                  await Promise.all(
                    this.apps.map(async (app) => ({
                      app,
                      visible: await this.authorization.canViewApp(principal, app.id),
                    })),
                  )
                )
                  .filter((entry) => entry.visible)
                  .map((entry) => entry.app)
              : []
        ).filter((app) => !app.routePrefix.startsWith("/_studio/"));
        const resolved = await Promise.all(
          visible.map(async (app) => {
            if (!app.activeVersionId) {
              const {
                name: _name,
                route: _route,
                ...configuration
              } = await readSourceConfiguration(app.sourcePath);
              Object.assign(app, configuration);
            }
            const manageable = managedIds === "all" || managedIds.has(app.id);
            const membership = principal
              ? await this.store.appMembership(app.id, principal.user.id)
              : undefined;
            return {
              ...(manageable ? await this.publicAppWithOwners(app) : this.publicApp(app)),
              manageable,
              accessRole: membership ?? (managedIds === "all" ? "admin" : "viewer"),
            };
          }),
        );
        return resolved;
      },
      appInfo: (id) => this.appInfo(id),
      createApp: async (input, request) => {
        const app = await this.createApp(input);
        if (request) await this.assignCreator(request, app.id);
        return this.publicApp(app);
      },
      upload: async (request) => {
        const deployed = await this.receiveArtifact(request);
        await this.assignCreator(request, deployed.app.id);
        return { app: this.publicApp(deployed.app), version: deployed.version };
      },
      deleteApp: (id) => this.deleteApp(id),
      logs: (id) => {
        const app = this.findApp(id);
        return app ? this.runtimeHost.getLogs(app.id) : undefined;
      },
      ...(this.accessLogs
        ? {
            analytics: async (id: string, from: Date, to: Date, interval: "hour" | "day") =>
              this.findApp(id) ? this.accessLogs!.query(id, from, to, interval) : undefined,
          }
        : {}),
      action: async (id, action) => {
        const app = await this.appAction(id, action);
        return app ? this.publicApp(app) : undefined;
      },
      scale: async (id, replicas) => {
        const app = await this.scaleApp(id, replicas);
        return app ? this.publicApp(app) : undefined;
      },
      runSchedule: (id, name) => this.runSchedule(id, name),
      versions: (id) => this.versions(id),
      activate: async (id, versionId) => {
        const app = await this.activateVersion(id, versionId);
        return app ? this.publicApp(app) : undefined;
      },
      promoteApp: async (id, targetAppId) => {
        const app = await this.promoteApp(id, targetAppId);
        return app ? this.publicApp(app) : undefined;
      },
      listSecrets: (id) => this.listSecrets(id),
      setSecret: (id, name, value) => this.setSecret(id, name, value),
      deleteSecret: (id, name) => this.deleteSecret(id, name),
      listAccessRules: async (id) =>
        this.findApp(id) ? this.store.listPolicies("app_viewer", id) : undefined,
      addAccessRule: async (id, kind, value, request) => {
        const app = this.findApp(id);
        const principal = await this.principal(request);
        if (!app || !principal) return undefined;
        if (!["email", "domain", "group", "role"].includes(String(kind))) {
          throw new Error("Access rule kind must be email, domain, group, or role");
        }
        const values = normalizePolicyValues(kind as PolicyKind, value, "Access rule");
        await this.store.addPolicies(
          "app_viewer",
          kind as PolicyKind,
          values,
          "allow",
          principal.user.id,
          id,
        );
        await this.store.setAppVisibility(id, "restricted");
        return this.store.listPolicies("app_viewer", id);
      },
      deleteAccessRule: async (id, ruleId) =>
        this.findApp(id) ? this.store.deletePolicy(ruleId, id) : undefined,
      appVisibility: async (id) => (this.findApp(id) ? this.store.appVisibility(id) : undefined),
      setAppVisibility: async (id, visibility) => {
        if (!this.findApp(id)) return undefined;
        if (!["private", "published", "restricted"].includes(String(visibility))) {
          throw new Error("Visibility must be private, published, or restricted");
        }
        await this.store.setAppVisibility(id, visibility as "private" | "published" | "restricted");
        return visibility;
      },
      listMembers: async (id) => {
        if (!this.findApp(id)) return undefined;
        return (await this.store.appMemberships(id)).map(({ user, role }) => ({
          user: this.publicUser(user),
          role,
        }));
      },
      addMember: async (id, email, role, request) => {
        if (!this.findApp(id)) throw new Error("App not found");
        if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(email.trim())) {
          throw new Error("Member email must be a valid email address");
        }
        if (role !== "owner" && role !== "editor") {
          throw new Error("Member role must be owner or editor");
        }
        const principal = await this.principal(request);
        if (!principal) throw new Error("Authentication required");
        const member = await this.store.principalByEmail(
          email.trim().toLowerCase(),
          principal.user.issuer,
        );
        if (!member) {
          throw new Error("The user must sign in to the Platform before being added to an App");
        }
        await this.store.setAppMembership(id, member, role);
        return (await this.store.appMemberships(id)).map(({ user, role: memberRole }) => ({
          user: this.publicUser(user),
          role: memberRole,
        }));
      },
      deleteMember: async (id, principalId) =>
        this.findApp(id) ? this.store.deleteAppMembership(id, principalId) : undefined,
      listPolicies: () => this.store.listPolicies("app_manager"),
      addPolicy: async (scope, kind, value, effect, request) => {
        if (scope !== "app_manager") {
          throw new Error("Policy scope must be app_manager");
        }
        if (!["email", "domain", "group", "role"].includes(String(kind))) {
          throw new Error("Access policy kind must be email, domain, group, or role");
        }
        if (!["allow", "deny"].includes(String(effect))) {
          throw new Error("App manager rule effect must be allow or deny");
        }
        const values = normalizePolicyValues(kind as PolicyKind, value, "Access policy");
        const principal = await this.principal(request);
        if (!principal) throw new Error("Authentication required");
        await this.store.addPolicies(
          "app_manager",
          kind as PolicyKind,
          values,
          effect as "allow" | "deny",
          principal.user.id,
        );
        return this.store.listPolicies("app_manager");
      },
      deletePolicy: (id) => this.store.deletePolicy(id),
      sharedConfiguration: () => this.sharedConfiguration(),
      setSharedEnvironment: (name, value) => this.setSharedEnvironment(name, value),
      deleteSharedEnvironment: (name) => this.deleteSharedEnvironment(name),
      setSharedSecret: (name, value) => this.setSharedSecret(name, value),
      deleteSharedSecret: (name) => this.deleteSharedSecret(name),
      auditLogs: (options) => this.store.listAuditLogs(options),
      recordAudit: async (request, event) => {
        try {
          const principal = await this.principal(request);
          if (!principal) return;
          await this.store.appendAuditLog({
            ...event,
            actor: {
              id: principal.user.id,
              type: principal.user.issuer === "none" ? "system" : "user",
              email: principal.user.email,
              ...(principal.user.name ? { name: principal.user.name } : {}),
              role: principal.role,
            },
          });
        } catch (error) {
          this.logger.error("Failed to record Platform audit log", error);
        }
      },
    });
    const defaultCli = createRequire(import.meta.url).resolve("nosrv/bin/nosrv.js");
    const dataRoot = resolve(options.dataRoot ?? ".nosrv/platform-data/apps");
    if (!options.artifactStorage) throw new Error("Platform artifactStorage is required");
    this.artifactStorage = options.artifactStorage;
    this.artifactCacheRoot = resolve(
      options.artifactCacheRoot ?? ".nosrv/platform-cache/artifacts",
    );
    this.hostId = options.hostId ?? crypto.randomUUID();
    this.runtimeEndpoint = options.runtimeEndpoint ?? "";
    this.leaseDurationMs = options.leaseDurationMs ?? 30_000;
    this.role = options.role ?? "all";
    this.runtimeToken = createHash("sha256")
      .update(`nosrv-runtime-control\0${internalSecret}`)
      .digest("base64url");
    this.runtimeHost = new RuntimeHost(
      options.cliPath ?? defaultCli,
      dataRoot,
      options.allowUnrestrictedApps === true,
      {
        ...options.capabilityEnvironment,
        NOSRV_PLATFORM_KV_BACKEND: options.capabilityBackends?.kv ?? "sqlite",
        NOSRV_PLATFORM_DB_BACKEND: options.capabilityBackends?.db ?? "sqlite",
        NOSRV_PLATFORM_STORAGE_BACKEND: options.capabilityBackends?.storage ?? "filesystem",
      },
      this.logger,
      this.identityKey?.toString("base64url"),
      (appId) => this.secretValues(appId),
      () => this.sharedEnvironmentValues(),
      false,
      options.tools,
      () =>
        this.toolCatalog() as Promise<
          Array<{ name: string; available: boolean; tools: Array<{ name: string }> }>
        >,
      (group, tool, arguments_) => this.callTool(group, tool, arguments_),
    );
  }

  private async toolCatalog(): Promise<ToolCatalogEntry[]> {
    return Object.keys(this.options.tools ?? {}).map(
      (name) =>
        this.toolCatalogCache.get(name) ?? {
          name,
          available: false,
          tools: [],
          error: "Tool discovery has not completed",
        },
    );
  }

  private async refreshToolCatalog(): Promise<void> {
    await Promise.allSettled(
      Object.keys(this.options.tools ?? {}).map((name) => this.refreshToolCatalogEntry(name)),
    );
  }

  private refreshToolCatalogEntry(name: string): Promise<void> {
    const running = this.toolCatalogRefreshes.get(name);
    if (running) return running;
    const refresh = this.discoverToolCatalogEntry(name).finally(() => {
      this.toolCatalogRefreshes.delete(name);
    });
    this.toolCatalogRefreshes.set(name, refresh);
    return refresh;
  }

  private async discoverToolCatalogEntry(name: string): Promise<void> {
    const configured = this.options.tools?.[name];
    if (!configured) return;
    const previous = this.toolCatalogCache.get(name);
    let auth: ToolCatalogEntry["auth"];
    try {
      auth = configured.auth
        ? { type: configured.auth.type, connected: await this.toolOAuth.connected(name) }
        : undefined;
      if (auth && !auth.connected) {
        this.toolCatalogCache.set(name, {
          name,
          available: false,
          tools: previous?.tools ?? [],
          auth,
          error: "OAuth connection is required",
        });
        return;
      }
      const timeoutMs = configured.timeoutMs ?? 15_000;
      const discovery = async () => {
        const tools = configured.command
          ? await this.stdioTool(name, configured).listTools()
          : await new McpBinding({
              url: configured.url!,
              headers: await this.toolOAuth.headers(name),
              tools: [],
              timeoutMs,
            }).listTools();
        return tools.filter(
          (tool) =>
            (!configured.allowedTools || configured.allowedTools.includes(tool.name)) &&
            !configured.deniedTools?.includes(tool.name),
        );
      };
      let timer: NodeJS.Timeout | undefined;
      try {
        const tools = await Promise.race([
          discovery(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Tool discovery timed out after ${timeoutMs} ms`)),
              timeoutMs,
            );
          }),
        ]);
        this.toolCatalogCache.set(name, {
          name,
          available: true,
          tools,
          ...(auth ? { auth } : {}),
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Tool discovery failed";
      this.logger.warn(`Could not discover Platform tools for ${name}`, error);
      this.toolCatalogCache.set(name, {
        name,
        available: false,
        tools: previous?.tools ?? [],
        ...(auth ? { auth } : {}),
        error: message,
      });
    }
  }

  private async callTool(name: string, tool: string, arguments_: unknown): Promise<unknown> {
    const configured = this.options.tools?.[name];
    if (!configured) throw new Error(`Platform tool is not registered: ${name}`);
    if (configured.allowedTools && !configured.allowedTools.includes(tool)) {
      throw new Error(`Tool is not allowed: ${name}.${tool}`);
    }
    if (configured.deniedTools?.includes(tool)) {
      throw new Error(`Tool is denied: ${name}.${tool}`);
    }
    if (!arguments_ || typeof arguments_ !== "object" || Array.isArray(arguments_)) {
      throw new Error("Tool arguments must be an object");
    }
    const result = configured.command
      ? await this.stdioTool(name, configured).call(tool, arguments_ as Record<string, unknown>)
      : await new McpBinding({
          url: configured.url!,
          headers: await this.toolOAuth.headers(name),
          tools: [tool],
          ...(configured.timeoutMs ? { timeoutMs: configured.timeoutMs } : {}),
        }).call(tool, arguments_ as Record<string, unknown>);
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > 256 * 1024) {
      throw new Error("Tool result exceeds 256 KiB");
    }
    return result;
  }

  private stdioTool(
    name: string,
    configured: NonNullable<PlatformOptions["tools"]>[string],
  ): StdioMcpBinding {
    let client = this.stdioTools.get(name);
    if (!client) {
      client = new StdioMcpBinding(
        configured.command!,
        configured.args ?? [],
        configured.env ?? {},
        configured.timeoutMs,
        this.logger,
      );
      this.stdioTools.set(name, client);
    }
    return client;
  }

  private assertUnrestrictedAllowed(permissions: AppPermissions | undefined): void {
    if (permissions === "*" && !this.options.allowUnrestrictedApps) {
      throw new Error(
        "Unrestricted App execution is disabled; set allowUnrestrictedApps: true in the Platform configuration",
      );
    }
  }

  private async initializeDatabase(): Promise<void> {
    await this.store.initialize();
    await this.refreshApps();
  }

  private async refreshApps(): Promise<Set<string>> {
    const result = { rows: await this.store.listApps<AppRow>() };
    const previous = new Map(this.apps.map((app) => [app.id, app]));
    const next = await Promise.all(
      result.rows.map(async (row) => {
        const app = rowToApp(row);
        const old = previous.get(app.id);
        if (
          old?.loadError &&
          !app.sourceKey.startsWith("linked:") &&
          old.activeVersionId === app.activeVersionId &&
          old.sourceKey === app.sourceKey
        ) {
          app.sourcePath = "";
          app.healthyInstances = 0;
          app.loadError = old.loadError;
          return app;
        }
        try {
          app.sourcePath = app.sourceKey.startsWith("linked:")
            ? app.sourceKey.slice("linked:".length)
            : await this.materializeArtifact(app.sourceKey);
          const {
            name: _name,
            route: _route,
            ...configuration
          } = await readSourceConfiguration(app.sourcePath);
          Object.assign(app, configuration);
          app.healthyInstances = app.activeVersionId
            ? (
                await this.store.activeRuntimeInstances<RuntimeInstanceRow>(
                  app.id,
                  app.activeVersionId,
                )
              ).length
            : 0;
        } catch (error) {
          app.sourcePath = "";
          app.healthyInstances = 0;
          app.loadError = error instanceof Error ? error.message : "App could not be loaded";
          this.logger.error(`Could not load ${app.name}`, error);
        }
        return app;
      }),
    );
    const changed = new Set<string>();
    for (const app of next) {
      const old = previous.get(app.id);
      if (
        !old ||
        old.updatedAt !== app.updatedAt ||
        old.activeVersionId !== app.activeVersionId ||
        old.loadError !== app.loadError
      ) {
        changed.add(app.id);
      }
    }
    for (const id of previous.keys()) if (!next.some((app) => app.id === id)) changed.add(id);
    this.apps = next;
    return changed;
  }

  private async materializeArtifact(key: string): Promise<string> {
    const running = this.artifactMaterializations.get(key);
    if (running) return running;
    const materialization = this.materializeArtifactOnce(key);
    this.artifactMaterializations.set(key, materialization);
    try {
      return await materialization;
    } finally {
      this.artifactMaterializations.delete(key);
    }
  }

  private async materializeArtifactOnce(key: string): Promise<string> {
    const identifier = createHash("sha256").update(key).digest("hex");
    const directory = resolve(this.artifactCacheRoot, identifier);
    const complete = `${directory}.complete`;
    if (existsSync(complete)) return directory;
    const object = await this.artifactStorage.get(key);
    if (!object) throw new Error(`Artifact object is missing: ${key}`);
    const temporary = await mkdtemp(resolve(tmpdir(), "nosrv-artifact-cache-"));
    const archive = resolve(temporary, "artifact.tar.gz");
    const extracted = resolve(temporary, "artifact");
    try {
      await writeFile(archive, new Uint8Array(await new Response(object.body).arrayBuffer()), {
        flag: "wx",
      });
      await mkdir(extracted);
      await tar.extract({ file: archive, cwd: extracted, strict: true, preservePaths: false });
      await validateArtifact(extracted);
      await mkdir(this.artifactCacheRoot, { recursive: true });
      await rm(directory, { recursive: true, force: true });
      await cp(extracted, directory, { recursive: true, errorOnExist: true });
      await writeFile(complete, "", { flag: "wx" });
      return directory;
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private async resolveSourcePath(input: string): Promise<string> {
    if (!this.appsRoot)
      throw new Error("Linked Apps are disabled; set paths.apps in the Platform configuration");
    const candidate = isAbsolute(input) ? input : resolve(this.appsRoot, input);
    const path = await realpath(candidate);
    const root = await realpath(this.appsRoot);
    const child = relative(root, path);
    if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
      throw new Error(`path must be inside ${root}`);
    }
    return path;
  }

  private async deployArtifact(
    body: unknown,
    uploadedSource: string,
    uploadedArchive?: string,
  ): Promise<{ app: AppRecord; version: VersionRecord }> {
    if (!body || typeof body !== "object") throw new Error("JSON object required");
    const value = body as Record<string, unknown>;
    const source = uploadedSource;
    const manifest = await validateArtifact(source);
    this.assertUnrestrictedAllowed(manifest.permissions);
    const name = value.studioPreview === true ? value.name : manifest.name;
    if (typeof name !== "string") throw new Error("Studio Preview name is required");
    if (!isAppName(name))
      throw new Error(
        "name must contain lowercase letters, digits, or hyphens and be at most 63 characters",
      );
    const digestDirectory = manifest.digest.slice("sha256:".length);
    const artifactKey = `artifacts/v1/${digestDirectory}.tar.gz`;
    if (!(await this.artifactStorage.head(artifactKey))) {
      if (uploadedArchive) {
        await this.artifactStorage.put(artifactKey, await readFile(uploadedArchive), {
          contentType: "application/gzip",
          customMetadata: { digest: manifest.digest },
        });
      } else {
        const temporary = await mkdtemp(resolve(tmpdir(), "nosrv-artifact-store-"));
        const archive = resolve(temporary, "artifact.tar.gz");
        try {
          await tar.create({ gzip: true, cwd: source, file: archive }, ["."]);
          await this.artifactStorage.put(artifactKey, await readFile(archive), {
            contentType: "application/gzip",
            customMetadata: { digest: manifest.digest },
          });
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      }
    }
    const storedPath = await this.materializeArtifact(artifactKey);

    let app = this.apps.find((candidate) => candidate.name === name);
    const requestedRoute =
      value.studioPreview === true
        ? `/_studio/${crypto.randomUUID()}`
        : (manifest.route ?? (app ? app.routePrefix : `/apps/${name}`));
    const routePrefix = normalizeRoutePrefix(requestedRoute, value.studioPreview === true);
    if (
      this.apps.some(
        (candidate) => candidate.id !== app?.id && candidate.routePrefix === routePrefix,
      )
    ) {
      throw new Error(`App route is already in use: ${routePrefix}`);
    }
    if (!app) {
      const row = await this.store.createApp<AppRow>({
        id: crypto.randomUUID(),
        name,
        source_key: artifactKey,
        route_prefix: routePrefix,
        env: "{}",
        desired_state: "running",
        desired_replicas: desiredReplicas(value.replicas),
      });
      app = rowToApp({ ...row, active_digest: null });
      this.apps = [...this.apps, app].sort((a, b) => a.name.localeCompare(b.name));
    }

    const version = rowToVersion(
      await this.store.saveVersion<VersionRow>({
        id: crypto.randomUUID(),
        app_id: app.id,
        digest: manifest.digest,
        artifact_key: artifactKey,
      }),
    );
    await this.store.updateApp(app.id, {
      source_key: artifactKey,
      route_prefix: routePrefix,
      active_version_id: version.id,
      desired_state: "running",
      ...(value.replicas !== undefined
        ? { desired_replicas: desiredReplicas(value.replicas) }
        : {}),
    });
    app.sourcePath = storedPath;
    app.sourceKey = artifactKey;
    app.routePrefix = routePrefix;
    app.meta = manifest.meta;
    app.permissions = manifest.permissions;
    app.configuredEnvironment = manifest.configuredEnvironment;
    app.schedules = manifest.schedules;
    app.timezone = manifest.timezone;
    app.activeVersionId = version.id;
    app.activeDigest = version.digest;
    app.desiredState = "running";
    app.loadError = undefined;
    if (value.replicas !== undefined) app.desiredReplicas = desiredReplicas(value.replicas);
    app.updatedAt = new Date().toISOString();
    await this.startApp(app, true);
    return { app, version };
  }

  private publicUser(user: PlatformUserRow): User {
    return {
      id: user.id,
      email: user.email,
      ...(user.name ? { name: user.name } : {}),
      ...(user.thumbnail ? { thumbnail: user.thumbnail } : {}),
    };
  }

  private sameOriginWrite(request: Request): boolean {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
    const origin = request.headers.get("origin");
    if (!origin) return false;
    try {
      return new URL(origin).host === new URL(request.url).host;
    } catch {
      return false;
    }
  }

  private async principal(request: Request): Promise<PlatformPrincipal | undefined> {
    if (this.auth.mode === "none") {
      return {
        user: {
          id: "platform-anonymous-admin",
          issuer: "none",
          subject: "anonymous",
          email: "anonymous@localhost",
          name: "Anonymous administrator",
          thumbnail: null,
        },
        role: "admin",
      };
    }
    const authorization = request.headers.get("authorization");
    const user = await this.auth.userFromRequest(request);
    const userBearer = authorization?.startsWith("Bearer ");
    if (!user || (!userBearer && !this.sameOriginWrite(request))) return undefined;
    return this.authorization.principal(user);
  }

  private async authorized(request: Request): Promise<boolean> {
    return this.authorization.canAccessManagement(await this.principal(request));
  }

  private async canManageApp(
    request: Request,
    reference: string,
    action: "manage" | "delete" | "members",
  ): Promise<boolean> {
    const principal = await this.principal(request);
    const app = this.apps.find(
      (candidate) => candidate.id === reference || candidate.name === reference,
    );
    if (!app) return false;
    return this.authorization.canManageApp(principal, app.id, action);
  }

  private async canDeploy(request: Request): Promise<boolean> {
    return this.authorization.canDeploy(await this.principal(request));
  }

  private async canDeployName(
    request: Request,
    name: string,
    studioPreview: boolean,
  ): Promise<boolean> {
    const principal = await this.principal(request);
    if (studioPreview) return this.authorization.canDeploy(principal);
    const existing = this.apps.find((candidate) => candidate.name === name);
    if (existing) return this.canManageApp(request, existing.id, "manage");
    return this.authorization.canDeploy(principal);
  }

  private async assignCreator(request: Request, appId: string): Promise<void> {
    const principal = await this.principal(request);
    if (!principal?.user) return;
    if (!(await this.store.appMembership(appId, principal.user.id))) {
      if ((await this.store.appOwners(appId)).length > 0) return;
      await this.store.setAppMembership(appId, principal.user, "owner");
    }
  }

  private async receiveArtifact(
    request: Request,
  ): Promise<{ app: AppRecord; version: VersionRecord }> {
    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/gzip") {
      throw new Error("Artifact upload must use application/gzip");
    }
    const nameHeader = request.headers.get("x-nosrv-name");
    const digestHeader = request.headers.get("x-nosrv-digest");
    const studioPreview = request.headers.get("x-nosrv-studio-preview") === "true";
    if (studioPreview && !isAppName(nameHeader)) {
      throw new Error("x-nosrv-name is invalid for Studio Preview");
    }
    if (!studioPreview && nameHeader) {
      throw new Error("x-nosrv-name is only valid for Studio Preview");
    }
    const temporary = await mkdtemp(resolve(tmpdir(), "nosrv-upload-"));
    const archive = resolve(temporary, "artifact.tar.gz");
    const extracted = resolve(temporary, "artifact");
    try {
      const output = createWriteStream(archive, { flags: "wx" });
      let size = 0;
      if (!request.body) throw new Error("Artifact upload body is required");
      const reader = request.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buffer = Buffer.from(value);
        size += buffer.length;
        if (size > this.uploadLimitBytes) {
          output.destroy();
          throw new Error(`Artifact exceeds upload limit of ${this.uploadLimitBytes} bytes`);
        }
        if (!output.write(buffer)) await once(output, "drain");
      }
      output.end();
      await once(output, "finish");

      let invalidEntry: string | undefined;
      let unpackedSize = 0;
      let entryCount = 0;
      await tar.list({
        file: archive,
        strict: true,
        onentry(entry) {
          entryCount += 1;
          unpackedSize += entry.size;
          const segments = entry.path.replace(/^\.\//, "").split("/");
          if (
            entry.path.startsWith("/") ||
            segments.includes("..") ||
            !["File", "Directory"].includes(entry.type)
          ) {
            invalidEntry = entry.path;
          }
        },
      });
      if (invalidEntry) throw new Error(`Unsafe Artifact archive entry: ${invalidEntry}`);
      if (entryCount > 10_000 || unpackedSize > this.uploadLimitBytes * 4) {
        throw new Error("Artifact archive expands beyond the allowed limit");
      }
      await mkdir(extracted, { recursive: true });
      await tar.extract({ file: archive, cwd: extracted, strict: true, preservePaths: false });
      const manifest = await validateArtifact(extracted);
      if (digestHeader && digestHeader !== manifest.digest)
        throw new Error("Uploaded Artifact digest does not match request header");
      if (!(await this.canDeployName(request, manifest.name, studioPreview))) {
        throw new Error("Not authorized to deploy this App");
      }
      return await this.deployArtifact(
        {
          ...(studioPreview ? { name: nameHeader, studioPreview: true } : {}),
        },
        extracted,
        archive,
      );
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private async versions(id: string): Promise<VersionRecord[] | undefined> {
    if (!this.findApp(id)) return undefined;
    const result = { rows: await this.store.listVersions<VersionRow>(id, true) };
    return Promise.all(
      result.rows.map(async (row) => {
        const version = rowToVersion(row);
        try {
          const configuration = await readSourceConfiguration(
            await this.materializeArtifact(version.artifactKey),
          );
          return {
            ...version,
            ...(configuration.permissions ? { permissions: configuration.permissions } : {}),
          };
        } catch {
          return version;
        }
      }),
    );
  }

  private async activateVersion(appId: string, versionId: string): Promise<AppRecord | undefined> {
    const app = this.findApp(appId);
    if (!app) return undefined;
    const row = await this.store.findVersion<VersionRow>(versionId, appId);
    if (!row) throw new Error("Version not found");
    const version = rowToVersion(row);
    const sourcePath = await this.materializeArtifact(version.artifactKey);
    const manifest = await validateArtifact(sourcePath);
    this.assertUnrestrictedAllowed(manifest.permissions);
    const routePrefix = normalizeRoutePrefix(manifest.route ?? app.routePrefix);
    if (
      this.apps.some(
        (candidate) => candidate.id !== app.id && candidate.routePrefix === routePrefix,
      )
    ) {
      throw new Error(`App route is already in use: ${routePrefix}`);
    }
    await this.store.updateApp(app.id, {
      source_key: version.artifactKey,
      route_prefix: routePrefix,
      active_version_id: version.id,
      desired_state: "running",
    });
    app.sourcePath = sourcePath;
    app.sourceKey = version.artifactKey;
    app.routePrefix = routePrefix;
    app.meta = manifest.meta;
    app.permissions = manifest.permissions;
    app.configuredEnvironment = manifest.configuredEnvironment;
    app.schedules = manifest.schedules;
    app.timezone = manifest.timezone;
    app.activeVersionId = version.id;
    app.activeDigest = version.digest;
    app.desiredState = "running";
    app.loadError = undefined;
    app.updatedAt = new Date().toISOString();
    await this.startApp(app, true);
    return app;
  }

  private async promoteApp(
    appId: string,
    targetAppIdValue?: unknown,
  ): Promise<AppRecord | undefined> {
    const app = this.findApp(appId);
    if (!app) return undefined;
    if (!app.routePrefix.startsWith("/_studio/")) {
      throw new Error("App is not a Studio Preview");
    }
    if (targetAppIdValue !== undefined && typeof targetAppIdValue !== "string") {
      throw new Error("targetAppId must be a string");
    }
    const target =
      typeof targetAppIdValue === "string" ? this.findApp(targetAppIdValue) : undefined;
    if (typeof targetAppIdValue === "string" && !target) return undefined;
    if (target?.id === app.id) throw new Error("targetAppId must identify the deployed App");
    if (!app.sourcePath) throw new Error("Studio Preview has no Artifact source");
    const manifest = await validateArtifact(app.sourcePath);
    const nameValue = manifest.name;
    if (!isAppName(nameValue)) {
      throw new Error(
        "Artifact name must contain lowercase letters, digits, or hyphens and be at most 63 characters",
      );
    }
    const routePrefix = normalizeRoutePrefix(
      manifest.route ?? (target ? target.routePrefix : `/apps/${nameValue}`),
    );
    const allowedIds = new Set([app.id, ...(target ? [target.id] : [])]);
    if (
      this.apps.some((candidate) => !allowedIds.has(candidate.id) && candidate.name === nameValue)
    ) {
      throw new Error(`App name is already in use: ${nameValue}`);
    }
    if (
      this.apps.some(
        (candidate) => !allowedIds.has(candidate.id) && candidate.routePrefix === routePrefix,
      )
    )
      throw new Error(`App route is already in use: ${routePrefix}`);
    if (target) {
      if (!app.activeVersionId || !app.activeDigest || !app.sourceKey) {
        throw new Error("Studio Preview has no active version");
      }
      const version = rowToVersion(
        await this.store.saveVersion<VersionRow>({
          id: crypto.randomUUID(),
          app_id: target.id,
          digest: app.activeDigest,
          artifact_key: app.sourceKey,
        }),
      );
      await this.store.updateApp(target.id, {
        name: nameValue,
        route_prefix: routePrefix,
        source_key: app.sourceKey,
        active_version_id: version.id,
        desired_state: "running",
      });
      target.name = nameValue;
      target.routePrefix = routePrefix;
      target.sourcePath = app.sourcePath;
      target.sourceKey = app.sourceKey;
      target.meta = app.meta;
      target.permissions = app.permissions;
      target.configuredEnvironment = app.configuredEnvironment;
      target.schedules = app.schedules;
      target.timezone = app.timezone;
      target.activeVersionId = version.id;
      target.activeDigest = version.digest;
      target.desiredState = "running";
      target.updatedAt = new Date().toISOString();
      await this.startApp(target, true);
      if (!(await this.deleteApp(app.id))) throw new Error("Could not remove Studio Preview");
      this.apps = [...this.apps].sort((a, b) => a.name.localeCompare(b.name));
      return target;
    }
    await this.store.updateApp(app.id, { name: nameValue, route_prefix: routePrefix });
    app.name = nameValue;
    app.routePrefix = routePrefix;
    app.updatedAt = new Date().toISOString();
    await this.startApp(app, true);
    this.apps = [...this.apps].sort((a, b) => a.name.localeCompare(b.name));
    return app;
  }

  private async createApp(body: unknown): Promise<AppRecord> {
    const value = validateObjectKeys(body, ["path", "env", "replicas"], "Linked App request");
    if (typeof value.path !== "string" || !value.path) throw new Error("path is required");
    const sourcePath = await this.resolveSourcePath(value.path);
    const configuration = await readSourceConfiguration(sourcePath);
    const routePrefix = normalizeRoutePrefix(configuration.route ?? `/apps/${configuration.name}`);
    if (this.apps.some((candidate) => candidate.name === configuration.name)) {
      throw new Error(`App name is already in use: ${configuration.name}`);
    }
    if (this.apps.some((candidate) => candidate.routePrefix === routePrefix)) {
      throw new Error(`App route is already in use: ${routePrefix}`);
    }
    const env: Record<string, string> = {};
    if (value.env !== undefined) {
      if (!value.env || typeof value.env !== "object" || Array.isArray(value.env))
        throw new Error("env must be an object");
      for (const [name, entry] of Object.entries(value.env)) {
        if (typeof entry !== "string") throw new Error(`env.${name} must be a string`);
        env[name] = entry;
      }
    }
    const id = crypto.randomUUID();
    const app = rowToApp(
      await this.store.createApp<AppRow>({
        id,
        name: configuration.name,
        source_key: `linked:${sourcePath}`,
        route_prefix: routePrefix,
        env: JSON.stringify(env),
        desired_replicas: desiredReplicas(value.replicas),
      }),
    );
    const { name: _name, route: _route, ...runtimeConfiguration } = configuration;
    Object.assign(app, runtimeConfiguration);
    app.sourcePath = sourcePath;
    app.sourceKey = `linked:${sourcePath}`;
    try {
      await this.startApp(app);
    } catch (error) {
      this.runtimeHost.forget(app.id);
      await this.store.deleteApp(app.id);
      throw error;
    }
    this.apps = [...this.apps, app].sort((a, b) => a.name.localeCompare(b.name));
    return app;
  }

  private async deleteApp(id: string): Promise<boolean> {
    if (!(await this.store.deleteApp(id))) return false;
    await this.releaseApp(id);
    this.runtimeHost.forget(id);
    this.apps = this.apps.filter((app) => app.id !== id);
    return true;
  }

  private async scaleApp(appId: string, replicas: unknown): Promise<AppRecord | undefined> {
    const app = this.findApp(appId);
    if (!app) return undefined;
    const count = desiredReplicas(replicas);
    await this.store.updateApp(app.id, { desired_replicas: count });
    app.desiredReplicas = count;
    app.updatedAt = new Date().toISOString();
    if (app.desiredState === "running") await this.startApp(app);
    return app;
  }

  private publicApp(app: AppRecord): PublicApp {
    const { env, ...publicFields } = app;
    const status = this.appStatus(app);
    return {
      ...publicFields,
      envNames: Object.keys(env).sort(),
      status,
      actions: {
        start: status === "stopped" || status === "failed",
        stop: status === "starting" || status === "running",
        restart: status === "starting" || status === "running" || status === "failed",
        scale: true,
        delete: true,
      },
    };
  }

  private async publicAppWithOwners(
    app: AppRecord,
  ): Promise<ReturnType<PlatformServer["publicApp"]> & { owners: User[] }> {
    const owners = await this.store.appOwners(app.id);
    return { ...this.publicApp(app), owners: owners.map((owner) => this.publicUser(owner)) };
  }

  private async appInfo(id: string): Promise<unknown | undefined> {
    const app = this.findApp(id);
    if (!app) return undefined;
    const [secrets, versions, owners] = await Promise.all([
      this.listSecrets(id),
      this.versions(id),
      this.store.appOwners(id),
    ]);
    let configuration: Record<string, unknown> = {};
    try {
      const parsed = parse(await readFile(resolve(app.sourcePath, "nosrv.yaml"), "utf8")) as Record<
        string,
        unknown
      > | null;
      const schedules = Array.isArray(parsed?.schedules)
        ? parsed.schedules
            .filter((entry): entry is { name: string; cron: string } =>
              Boolean(
                entry &&
                typeof entry === "object" &&
                typeof Reflect.get(entry, "name") === "string" &&
                typeof Reflect.get(entry, "cron") === "string",
              ),
            )
            .map((entry) => ({ name: entry.name, cron: entry.cron }))
        : [];
      configuration = {
        permissions: app.permissions,
        timezone:
          typeof parsed?.timezone === "string" && parsed.timezone.trim()
            ? parsed.timezone.trim()
            : undefined,
        schedules,
        public: existsSync(resolve(app.sourcePath, "public")),
        resources: existsSync(resolve(app.sourcePath, "resources")),
      };
    } catch {
      configuration = {
        permissions: app.permissions,
        timezone: undefined,
        schedules: [],
        public: false,
        resources: false,
      };
    }
    const logs = this.runtimeHost.getLogs(id);
    return {
      ...this.publicApp(app),
      owners: owners.map((owner) => this.publicUser(owner)),
      configuration,
      secrets: secrets ?? [],
      versionCount: versions?.length ?? 0,
      runtime: {
        ...(this.runtimeHost.getStartedAt(id)
          ? { startedAt: this.runtimeHost.getStartedAt(id) }
          : {}),
        recentLogs: logs.slice(-20),
      },
    };
  }

  private validateSecretName(name: string): void {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
      throw new Error(
        "Secret name must start with an uppercase letter and contain only A-Z, 0-9, and underscore",
      );
    }
  }

  private requireSecretCipher(): SecretCipher {
    if (!this.secretCipher) {
      throw new Error(
        "Secret management is disabled; configure secrets.masterKeyFile with a base64url-encoded 32-byte key",
      );
    }
    return this.secretCipher;
  }

  private async secretValues(appId: string): Promise<Record<string, string>> {
    const shared = await this.sharedSecretValues();
    const rows = await this.store.listAppSecrets<SecretRow>(appId);
    if (!rows.length) return shared;
    const cipher = this.requireSecretCipher();
    return {
      ...shared,
      ...Object.fromEntries(rows.map((row) => [row.name, cipher.decrypt(row.encrypted_value)])),
    };
  }

  private async sharedEnvironmentValues(): Promise<Record<string, string>> {
    const rows = await this.store.listSharedEnvironment<{ name: string; value: string }>();
    return Object.fromEntries(rows.map((row) => [row.name, row.value]));
  }

  private async sharedSecretValues(): Promise<Record<string, string>> {
    const rows = await this.store.listSharedSecrets<SecretRow>();
    if (!rows.length) return {};
    const cipher = this.requireSecretCipher();
    return Object.fromEntries(rows.map((row) => [row.name, cipher.decrypt(row.encrypted_value)]));
  }

  private async restartRunningApps(): Promise<void> {
    await this.store.touchAllApps();
    await this.refreshApps();
    await Promise.all(
      this.apps
        .filter((app) => app.desiredState === "running")
        .map((app) => this.startApp(app, true)),
    );
  }

  private async sharedConfiguration(): Promise<unknown> {
    const [environment, secrets] = await Promise.all([
      this.store.listSharedEnvironment<{
        name: string;
        value: string;
        updated_at: string | Date;
      }>(),
      this.store.listSharedSecrets<SecretRow>(),
    ]);
    return {
      environment: environment.map((row) => ({
        name: row.name,
        value: row.value,
        updatedAt: storedTimestamp(row.updated_at),
      })),
      secrets: secrets.map((row) => ({
        name: row.name,
        updatedAt: storedTimestamp(row.updated_at),
      })),
    };
  }

  private async setSharedEnvironment(name: string, value: string): Promise<unknown> {
    this.validateSecretName(name);
    if (Buffer.byteLength(value) > 64 * 1024) throw new Error("Environment value is too large");
    await this.store.setSharedEnvironment(name, value);
    await this.restartRunningApps();
    return this.sharedConfiguration();
  }

  private async deleteSharedEnvironment(name: string): Promise<boolean> {
    this.validateSecretName(name);
    const deleted = await this.store.deleteSharedEnvironment(name);
    if (deleted) await this.restartRunningApps();
    return deleted;
  }

  private async setSharedSecret(name: string, value: string): Promise<unknown> {
    this.validateSecretName(name);
    if (Buffer.byteLength(value) > 64 * 1024) throw new Error("Secret value is too large");
    const encrypted = this.requireSecretCipher().encrypt(value);
    await this.store.setSharedSecret(name, encrypted);
    await this.restartRunningApps();
    return this.sharedConfiguration();
  }

  private async deleteSharedSecret(name: string): Promise<boolean> {
    this.validateSecretName(name);
    const deleted = await this.store.deleteSharedSecret(name);
    if (deleted) await this.restartRunningApps();
    return deleted;
  }

  private async listSecrets(
    appId: string,
  ): Promise<Array<{ name: string; updatedAt: string }> | undefined> {
    if (!this.findApp(appId)) return undefined;
    const rows = await this.store.listAppSecrets<SecretRow>(appId);
    return rows.map((row) => ({
      name: row.name,
      updatedAt: storedTimestamp(row.updated_at),
    }));
  }

  private async setSecret(
    appId: string,
    name: string,
    value: string,
  ): Promise<Array<{ name: string; updatedAt: string }> | undefined> {
    const app = this.findApp(appId);
    if (!app) return undefined;
    this.validateSecretName(name);
    if (Buffer.byteLength(value) > 64 * 1024) throw new Error("Secret value is too large");
    const encrypted = this.requireSecretCipher().encrypt(value);
    await this.store.setAppSecret(app.id, name, encrypted);
    await this.store.touchApp(app.id);
    Object.assign(app, { updatedAt: new Date().toISOString() });
    if (app.desiredState === "running") await this.startApp(app, true);
    return this.listSecrets(app.id) as Promise<Array<{ name: string; updatedAt: string }>>;
  }

  private async deleteSecret(appId: string, name: string): Promise<boolean | undefined> {
    const app = this.findApp(appId);
    if (!app) return undefined;
    this.validateSecretName(name);
    const deleted = await this.store.deleteAppSecret(app.id, name);
    if (deleted) {
      await this.store.touchApp(app.id);
      Object.assign(app, { updatedAt: new Date().toISOString() });
      if (app.desiredState === "running") await this.startApp(app, true);
    }
    return deleted;
  }

  private findApp(id: string): AppRecord | undefined {
    return this.apps.find((app) => app.id === id);
  }

  private appStatus(app: AppRecord): RuntimeStatus {
    if (app.loadError) return "failed";
    const local = this.runtimeHost.getStatus(app.id);
    return local === "stopped" && (app.healthyInstances ?? 0) > 0 ? "running" : local;
  }

  private runtimeAppToken(appId: string): string {
    return createHmac("sha256", this.runtimeToken).update(appId).digest("base64url");
  }

  private async startApp(app: AppRecord, restartExisting = false): Promise<boolean> {
    if (this.role === "gateway") return false;
    if (!this.runtimeEndpoint) throw new Error("Platform runtime endpoint is not initialized");
    const versionId = app.activeVersionId ?? app.sourceKey;
    const current = this.runtimeHost.instances.get(app.id);
    const slots = current
      ? [current.slot]
      : Array.from({ length: app.desiredReplicas }, (_value, slot) => slot);
    for (const slot of slots) {
      const lease = await this.store.acquireRuntimeSlot(
        app.id,
        slot,
        versionId,
        this.hostId,
        this.runtimeEndpoint,
        this.leaseDurationMs,
        current && !restartExisting ? "ready" : "starting",
      );
      if (!lease.acquired) continue;
      this.armLeaseFence(app);
      if (current && !restartExisting) return true;
      try {
        const scheduleToken = this.runtimeAppToken(app.id);
        await this.runtimeHost.start(app, slot, {
          claim: {
            url: `${this.runtimeEndpoint}/_platform/runtime/schedules/claim`,
            token: scheduleToken,
          },
          disable: app.routePrefix.startsWith("/_studio/"),
          runToken: scheduleToken,
        });
        await this.store.markRuntimeSlotReady(app.id, slot, this.hostId);
        return true;
      } catch (error) {
        this.clearLeaseFence(app.id);
        await this.store.releaseRuntimeSlot(app.id, slot, this.hostId);
        throw error;
      }
    }
    return false;
  }

  private async runSchedule(appId: string, name: string): Promise<unknown | undefined> {
    await this.refreshApps();
    const app = this.findApp(appId);
    if (!app) return undefined;
    const schedule = app.schedules?.find((candidate) => candidate.name === name);
    if (!schedule) return undefined;
    const instances = app.activeVersionId
      ? await this.store.activeRuntimeInstances<RuntimeInstanceRow>(app.id, app.activeVersionId)
      : await this.store.activeRuntimeInstances<RuntimeInstanceRow>(app.id);
    if (!instances.length) throw new Error("App instance is unavailable");
    const token = this.runtimeAppToken(app.id);
    let unavailable: unknown;
    for (const selected of instances) {
      try {
        if (selected.host_id === this.hostId && this.runtimeHost.instances.has(app.id)) {
          return await this.runtimeHost.runSchedule(app.id, name, token);
        }
        const response = await fetch(
          new URL(
            `/_platform/runtime/apps/${encodeURIComponent(app.id)}/schedules/${encodeURIComponent(name)}/run`,
            `${selected.endpoint}/`,
          ),
          { method: "POST", headers: { authorization: `Bearer ${token}` } },
        );
        const result = (await response.json()) as Record<string, unknown>;
        if (!response.ok)
          throw Object.assign(
            new Error(typeof result.error === "string" ? result.error : "Schedule run failed"),
            { status: response.status },
          );
        return result;
      } catch (error) {
        if (typeof error === "object" && error && "status" in error) throw error;
        unavailable = error;
      }
    }
    throw new Error("App instance is unavailable", { cause: unavailable });
  }

  private clearLeaseFence(appId: string): void {
    const timer = this.leaseFences.get(appId);
    if (timer) clearTimeout(timer);
    this.leaseFences.delete(appId);
  }

  private armLeaseFence(app: AppRecord): void {
    this.clearLeaseFence(app.id);
    const safetyMargin = Math.min(5_000, Math.max(1_000, Math.floor(this.leaseDurationMs / 3)));
    const timer = setTimeout(
      () => {
        this.leaseFences.delete(app.id);
        this.logger.warn(
          `Runtime lease renewal deadline reached for ${app.name}; fencing instance`,
        );
        void this.runtimeHost
          .stop(app.id)
          .catch((error) => this.logger.error(`Could not fence ${app.name}`, error));
      },
      Math.max(1, this.leaseDurationMs - safetyMargin),
    );
    timer.unref();
    this.leaseFences.set(app.id, timer);
  }

  private startLeaseHeartbeat(): void {
    const interval = Math.max(1_000, Math.floor(this.leaseDurationMs / 3));
    this.leaseTimer = setInterval(() => {
      void (async () => {
        const changed = await this.refreshApps();
        await Promise.all(
          [...this.runtimeHost.instances.keys()].map(async (appId) => {
            const app = this.findApp(appId);
            const instance = this.runtimeHost.instances.get(appId);
            if (
              !app ||
              !instance ||
              app.loadError !== undefined ||
              app.desiredState !== "running" ||
              instance.slot >= app.desiredReplicas ||
              changed.has(appId)
            ) {
              await this.releaseApp(appId);
              return;
            }
            const renewed = await this.store.acquireRuntimeSlot(
              appId,
              instance.slot,
              app.activeVersionId ?? app.sourceKey,
              this.hostId,
              this.runtimeEndpoint,
              this.leaseDurationMs,
              "ready",
            );
            if (!renewed.acquired) {
              this.logger.warn(`Runtime lease lost for ${app.name}; stopping local instance`);
              this.clearLeaseFence(appId);
              await this.runtimeHost.stop(appId);
            } else {
              this.armLeaseFence(app);
            }
          }),
        );
        await Promise.all(
          this.apps
            .filter(
              (app) =>
                !app.loadError &&
                app.desiredState === "running" &&
                !this.runtimeHost.instances.has(app.id),
            )
            .map((app) => this.startApp(app)),
        );
      })().catch((error) => this.logger.error("Runtime lease heartbeat failed", error));
    }, interval);
    this.leaseTimer.unref();
  }

  private async releaseApp(appId: string): Promise<void> {
    this.clearLeaseFence(appId);
    const slot = this.runtimeHost.instances.get(appId)?.slot;
    await this.runtimeHost.stop(appId);
    if (slot !== undefined) await this.store.releaseRuntimeSlot(appId, slot, this.hostId);
  }

  private async setDesiredState(
    app: AppRecord,
    desiredState: AppRecord["desiredState"],
  ): Promise<void> {
    await this.store.updateApp(app.id, { desired_state: desiredState });
    app.desiredState = desiredState;
    app.updatedAt = new Date().toISOString();
  }

  private async appAction(id: string, action: string): Promise<AppRecord | undefined> {
    const app = this.findApp(id);
    if (!app) return undefined;
    if (action === "stop") {
      await this.setDesiredState(app, "stopped");
      await this.releaseApp(id);
    } else if (action === "start") {
      this.assertUnrestrictedAllowed(app.permissions);
      await this.setDesiredState(app, "running");
      await this.startApp(app);
    } else if (action === "restart") {
      this.assertUnrestrictedAllowed(app.permissions);
      await this.setDesiredState(app, "running");
      await this.startApp(app, true);
    } else {
      throw new Error(`Unknown app action: ${action}`);
    }
    return app;
  }

  private async control(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (await this.studioProxy(request, response, url)) return true;
    if (
      url.pathname !== "/" &&
      url.pathname !== "/_platform" &&
      !url.pathname.startsWith("/_platform/")
    )
      return false;
    await this.refreshApps();
    await sendWebResponse(
      response,
      await this.controlApp.fetch(toWebRequest(request, url), this.systemAppContext),
    );
    return true;
  }

  private async studioProxy(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const prefix = "/_platform/studio";
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return false;
    if (!this.studioUrl || !this.studioToken) {
      json(response, 404, { error: "Studio is not configured" });
      return true;
    }
    const authHeaders = new Headers();
    if (request.headers.cookie) authHeaders.set("cookie", request.headers.cookie);
    if (request.headers.authorization)
      authHeaders.set("authorization", request.headers.authorization);
    if (request.headers.origin) authHeaders.set("origin", request.headers.origin);
    const principal = await this.principal(
      new Request(url, { method: request.method, headers: authHeaders }),
    );
    if (!principal) {
      const acceptsHtml = request.headers.accept?.includes("text/html");
      if ((request.method === "GET" || request.method === "HEAD") && acceptsHtml) {
        response.writeHead(302, {
          location: `/_platform/auth?returnTo=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
          "cache-control": "no-store",
        });
        response.end();
      } else {
        json(response, 401, { error: "Authentication required" });
      }
      return true;
    }
    if (!["admin", "app_manager"].includes(principal.role)) {
      const acceptsHtml = request.headers.accept?.includes("text/html");
      if ((request.method === "GET" || request.method === "HEAD") && acceptsHtml) {
        response.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Studio access denied</title></head>
  <body><main><h1>Studio access denied</h1><p>Your Platform account does not have Studio access.</p><p><a href="/_platform/ui/">Return to Platform</a></p></main></body>
</html>`);
      } else {
        json(response, 403, { error: "Studio access is not permitted" });
      }
      return true;
    }
    const path = url.pathname.slice(prefix.length) || "/";
    const target = new URL(`${path}${url.search}`, this.studioUrl);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
      else if (value !== undefined) headers.set(name, value);
    }
    headers.delete("x-nosrv-studio-user");
    headers.delete("x-nosrv-studio-role");
    headers.set(
      "x-nosrv-studio-user",
      Buffer.from(JSON.stringify(this.publicUser(principal.user))).toString("base64url"),
    );
    headers.set("x-nosrv-studio-role", principal.role);
    headers.set("x-nosrv-studio-token", this.studioToken);
    headers.set("x-forwarded-prefix", `${prefix}/`);
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: requestHasBody(request.method) ? request : undefined,
      duplex: requestHasBody(request.method) ? "half" : undefined,
      redirect: "manual",
    } as RequestInit);
    await sendWebResponse(response, upstream);
    return true;
  }

  private async runtimeControl(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const runMatch = url.pathname.match(
      /^\/_platform\/runtime\/apps\/([^/]+)\/schedules\/([^/]+)\/run$/,
    );
    if (runMatch) {
      if (request.method !== "POST") {
        json(response, 405, { error: "Method not allowed" });
        return true;
      }
      const appId = decodeURIComponent(runMatch[1]);
      const name = decodeURIComponent(runMatch[2]);
      const supplied = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const expected = this.runtimeAppToken(appId);
      if (
        supplied.length !== expected.length ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
      ) {
        json(response, 401, { error: "Runtime authentication required" });
        return true;
      }
      try {
        json(response, 200, await this.runtimeHost.runSchedule(appId, name, expected));
      } catch (error) {
        const status = Number(Reflect.get(error as object, "status")) || 503;
        json(response, status, { error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    if (url.pathname !== "/_platform/runtime/schedules/claim") return false;
    if (request.method !== "POST") {
      json(response, 405, { error: "Method not allowed" });
      return true;
    }
    const input = (await toWebRequest(request, url).json()) as Record<string, unknown>;
    if (
      typeof input.appId !== "string" ||
      typeof input.scheduleName !== "string" ||
      typeof input.instanceId !== "string"
    ) {
      json(response, 400, { error: "appId, scheduleName, and instanceId are required" });
      return true;
    }
    const supplied = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const expected = this.runtimeAppToken(input.appId);
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
    ) {
      json(response, 401, { error: "Runtime authentication required" });
      return true;
    }
    const app = this.findApp(input.appId);
    if (!app) {
      json(response, 404, { error: "App not found" });
      return true;
    }
    const result = await this.store.claimSchedule(
      input.appId,
      input.scheduleName,
      input.instanceId,
    );
    json(response, result.claimed ? 201 : 200, {
      claimed: result.claimed,
      scheduledTime: result.scheduledAt.getTime(),
    });
    return true;
  }

  private async proxy(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    await this.refreshApps();
    const app = this.apps
      .filter((candidate) => matchesPrefix(url.pathname, candidate.routePrefix))
      .sort((a, b) => b.routePrefix.length - a.routePrefix.length)[0];
    if (!app) {
      json(response, 404, { error: "No deployment matches this route" });
      return;
    }
    const forwardedCredential = request.headers["x-nosrv-runtime-authorization"];
    const trustedForward =
      request.headers["x-nosrv-runtime-forwarded"] === "1" &&
      typeof forwardedCredential === "string" &&
      forwardedCredential.length === this.runtimeForwardToken.length &&
      timingSafeEqual(Buffer.from(forwardedCredential), Buffer.from(this.runtimeForwardToken));
    const startedAt = performance.now();
    let principalId: string | undefined;
    let outcome: AccessLogOutcome = "completed";
    let upstreamFailed = false;
    let recorded = false;
    const record = (completedOutcome: AccessLogOutcome) => {
      if (recorded || trustedForward || !this.accessLogs) return;
      recorded = true;
      this.accessLogs.record({
        schema: 1,
        timestamp: Date.now(),
        appId: app.id,
        ...(app.activeVersionId ? { versionId: app.activeVersionId } : {}),
        ...(principalId ? { principalId } : {}),
        method: request.method ?? "GET",
        path: url.pathname,
        status: response.statusCode,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        outcome: completedOutcome,
      });
    };
    response.once("finish", () => record(outcome));
    response.once("close", () => {
      if (!response.writableFinished) record("client_aborted");
    });
    try {
      if (app.loadError) {
        json(response, 503, { error: "App is unavailable", detail: app.loadError });
        return;
      }
      if (!app.activeVersionId) Object.assign(app, await readSourceConfiguration(app.sourcePath));
      const appRequest = new Request(url, {
        headers: {
          cookie: request.headers.cookie ?? "",
          ...(request.headers.authorization
            ? { authorization: request.headers.authorization }
            : {}),
        },
      });
      const oidcUser = await this.auth.userFromRequest(appRequest);
      principalId = oidcUser?.id;
      const userAuthenticated = Boolean(oidcUser);
      const authenticationDisabled = this.auth.mode === "none";
      if (!userAuthenticated && !authenticationDisabled) {
        const acceptsHtml = request.headers.accept?.includes("text/html");
        if ((request.method === "GET" || request.method === "HEAD") && acceptsHtml) {
          response.writeHead(302, {
            location: `/_platform/auth?returnTo=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
            "cache-control": "no-store",
          });
          response.end();
        } else {
          json(response, 401, { error: "Authentication required" });
        }
        return;
      }
      if (
        !authenticationDisabled &&
        (!oidcUser ||
          !(await this.authorization.canViewApp(
            await this.authorization.principal(oidcUser),
            app.id,
          )))
      ) {
        json(response, 403, { error: "App access is not permitted" });
        return;
      }
      const redirect = appRouteRedirect(url, app.routePrefix, request.method);
      if (redirect) {
        response.writeHead(308, { location: redirect });
        response.end();
        return;
      }
      const instance = this.runtimeHost.instances.get(app.id);
      if (request.headers["x-nosrv-runtime-forwarded"] === "1") {
        const supplied = request.headers["x-nosrv-runtime-authorization"];
        if (
          typeof supplied !== "string" ||
          supplied.length !== this.runtimeForwardToken.length ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(this.runtimeForwardToken))
        ) {
          json(response, 401, { error: "Invalid Runtime forwarding credential" });
          return;
        }
        if (!instance) {
          json(response, 503, { error: "App instance is unavailable" });
          return;
        }
      } else {
        const instances = app.activeVersionId
          ? await this.store.activeRuntimeInstances<RuntimeInstanceRow>(app.id, app.activeVersionId)
          : await this.store.activeRuntimeInstances<RuntimeInstanceRow>(app.id);
        if (!instances.length) {
          json(response, 503, { error: "App instance is unavailable" });
          return;
        }
        const index = (this.nextInstance.get(app.id) ?? 0) % instances.length;
        this.nextInstance.set(app.id, index + 1);
        const selected = instances[index];
        if (selected.host_id !== this.hostId || !instance || selected.slot !== instance.slot) {
          const target = new URL(`${url.pathname}${url.search}`, `${selected.endpoint}/`);
          const headers = new Headers();
          for (const [name, value] of Object.entries(request.headers)) {
            if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
            else if (value !== undefined) headers.set(name, value);
          }
          headers.set("x-nosrv-runtime-forwarded", "1");
          headers.set("x-nosrv-runtime-authorization", this.runtimeForwardToken);
          let upstream: Response;
          try {
            upstream = await fetch(target, {
              method: request.method,
              headers,
              body: requestHasBody(request.method) ? request : undefined,
              duplex: requestHasBody(request.method) ? "half" : undefined,
              redirect: "manual",
            } as RequestInit);
          } catch (error) {
            upstreamFailed = true;
            outcome = "upstream_failed";
            throw error;
          }
          await sendWebResponse(response, upstream);
          return;
        }
      }
      if (!instance) {
        json(response, 503, { error: "App instance is unavailable" });
        return;
      }
      await instance.ready;
      const appPath = url.pathname.slice(app.routePrefix.length) || "/";
      const target = new URL(`http://127.0.0.1:${instance.port}${appPath}${url.search}`);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
        else if (value !== undefined) headers.set(name, value);
      }
      headers.delete("x-nosrv-user");
      headers.delete("x-nosrv-user-signature");
      const verifiedUser = oidcUser ? this.publicUser(oidcUser) : undefined;
      if (verifiedUser && this.identityKey) {
        const encodedUser = Buffer.from(JSON.stringify(verifiedUser)).toString("base64url");
        const signature = createHmac("sha256", this.identityKey.toString("base64url"))
          .update(encodedUser)
          .digest("base64url");
        headers.set("x-nosrv-user", encodedUser);
        headers.set("x-nosrv-user-signature", signature);
      }
      headers.set("x-forwarded-prefix", app.routePrefix);
      let upstream: Response;
      try {
        upstream = await fetch(target, {
          method: request.method,
          headers,
          body: requestHasBody(request.method) ? request : undefined,
          duplex: requestHasBody(request.method) ? "half" : undefined,
          redirect: "manual",
        } as RequestInit);
      } catch (error) {
        upstreamFailed = true;
        outcome = "upstream_failed";
        throw error;
      }
      response.statusCode = upstream.status;
      upstream.headers.forEach((value, name) => response.setHeader(name, value));
      if (!upstream.body) {
        response.end();
        return;
      }
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!response.write(value)) await new Promise<void>((done) => response.once("drain", done));
      }
      response.end();
    } catch (error) {
      if (!upstreamFailed) outcome = "platform_failed";
      throw error;
    }
  }

  private async serveConfiguredStatic(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const mount = this.staticDirectories
      .filter((candidate) => matchesPrefix(url.pathname, candidate.route))
      .sort((a, b) => b.route.length - a.route.length)[0];
    if (!mount) return false;
    const redirect = staticMountRedirect(url, mount.route, request.method);
    if (redirect) {
      response.writeHead(308, { location: redirect });
      response.end();
      return true;
    }
    const pathname = url.pathname.slice(mount.route.length) || "/";
    const staticUrl = new URL(`${pathname}${url.search}`, url);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
      else if (value !== undefined) headers.set(name, value);
    }
    const staticResponse = await serveStaticFile(
      new Request(staticUrl, { method: request.method, headers }),
      mount.directory,
      mount.cacheControl ? { cacheControl: mount.cacheControl } : undefined,
    );
    if (!staticResponse) return false;
    await sendWebResponse(response, staticResponse);
    return true;
  }

  async start(): Promise<{ hostname: string; port: number }> {
    await this.initializeDatabase();
    this.accessLogs?.start();
    this.server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
        if (await this.runtimeControl(request, response, url)) return;
        if (await this.control(request, response, url)) return;
        if (await this.serveConfiguredStatic(request, response, url)) return;
        await this.proxy(request, response, url);
      } catch (error) {
        this.logger.error("Platform request failed", error);
        if (!response.headersSent)
          json(response, 400, { error: error instanceof Error ? error.message : "Request failed" });
        else if (!response.writableEnded) response.end();
      }
    });
    await new Promise<void>((done, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.hostname, done);
    });
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : this.port;
    await this.refreshToolCatalog();
    if (this.role !== "gateway") {
      this.runtimeEndpoint ||= `http://127.0.0.1:${port}`;
      for (const app of this.apps.filter(
        (candidate) => !candidate.loadError && candidate.desiredState === "running",
      )) {
        try {
          await this.startApp(app);
        } catch (error) {
          this.logger.error(`Could not start ${app.name}`, error);
        }
      }
      this.startLeaseHeartbeat();
    }
    this.logger.info(`nosrv Platform listening on http://${this.hostname}:${port}`);
    return { hostname: this.hostname, port };
  }

  async close(): Promise<void> {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    for (const appId of this.leaseFences.keys()) this.clearLeaseFence(appId);
    if (this.server)
      await new Promise<void>((done, reject) =>
        this.server!.close((error) => (error ? reject(error) : done())),
      );
    await this.accessLogs?.close();
    const ownedApps = [...this.runtimeHost.instances.entries()].map(([appId, instance]) => ({
      appId,
      slot: instance.slot,
    }));
    await this.runtimeHost.stopAll();
    await Promise.all([...this.stdioTools.values()].map((tool) => tool.close()));
    await Promise.all(
      ownedApps.map(({ appId, slot }) => this.store.releaseRuntimeSlot(appId, slot, this.hostId)),
    );
    await this.store.end();
  }
}
