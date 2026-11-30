import { createRouter, defineApp, json, noContent, readJson, type NosrvApp } from "@nosrv/core";
import { OidcAccessDeniedError } from "./auth.ts";

export interface ControlPlaneServices {
  authMode: "none" | "local" | "oidc";
  authProviderName?: string;
  authorized(request: Request): boolean | Promise<boolean>;
  managementSession(request: Request): Promise<unknown>;
  userSession(
    request: Request,
  ):
    | { authenticated: boolean; user?: unknown }
    | Promise<{ authenticated: boolean; user?: unknown }>;
  beginOidcLogin?(returnTo: string): Promise<URL | undefined>;
  finishOidcLogin?(request: Request): Promise<{ cookie: string; returnTo: string }>;
  loginLocal?(
    request: Request,
    username: string,
    password: string,
  ): Promise<{ cookie: string; user: unknown } | undefined>;
  localSetupRequired?(): Promise<boolean>;
  setupLocal?(
    request: Request,
    username: string,
    password: string,
  ): Promise<{ status: "created"; cookie: string; user: unknown } | { status: "configured" }>;
  logoutUser?(request: Request): Promise<string>;
  beginCliAuthorization?(request: Request): Promise<unknown>;
  approveCliAuthorization?(request: Request, userCode: string): Promise<boolean>;
  finishCliAuthorization?(deviceCode: string): Promise<unknown | undefined>;
  revokeCliToken?(request: Request): Promise<boolean>;
  authorizeAdmin(request: Request): boolean | Promise<boolean>;
  authorizeCreate(request: Request): boolean | Promise<boolean>;
  authorizeApp(
    request: Request,
    id: string,
    action: "manage" | "delete" | "members",
  ): boolean | Promise<boolean>;
  authorizeDeployment(request: Request): boolean | Promise<boolean>;
  ui: NosrvApp;
  health(): Promise<void>;
  platformInfo(): unknown;
  listTools(): Promise<unknown>;
  callTool(group: string, tool: string, arguments_: unknown): Promise<unknown>;
  beginToolOAuth?(name: string): Promise<string>;
  finishToolOAuth?(name: string, code: string, state: string): Promise<void>;
  disconnectToolOAuth?(name: string): Promise<boolean>;
  listAppsFor(request: Request): unknown[] | Promise<unknown[]>;
  appInfo(id: string): Promise<unknown | undefined>;
  createApp(input: unknown, request?: Request): Promise<unknown>;
  upload(request: Request): Promise<{ app: unknown; version: unknown }>;
  deleteApp(id: string): Promise<boolean>;
  logs(id: string): readonly string[] | undefined;
  analytics?(
    id: string,
    from: Date,
    to: Date,
    interval: "hour" | "day",
  ): Promise<unknown | undefined>;
  action(id: string, action: "start" | "stop" | "restart"): Promise<unknown | undefined>;
  scale(id: string, replicas: unknown): Promise<unknown | undefined>;
  runSchedule(id: string, name: string): Promise<unknown | undefined>;
  versions(id: string): Promise<unknown[] | undefined>;
  activate(id: string, versionId: string): Promise<unknown | undefined>;
  promoteApp?(id: string, targetAppId?: unknown): Promise<unknown | undefined>;
  listSecrets(id: string): Promise<unknown[] | undefined>;
  setSecret(id: string, name: string, value: string): Promise<unknown[] | undefined>;
  deleteSecret(id: string, name: string): Promise<boolean | undefined>;
  listAccessRules?(id: string): Promise<unknown[] | undefined>;
  addAccessRule?(
    id: string,
    kind: unknown,
    value: unknown,
    request: Request,
  ): Promise<unknown[] | undefined>;
  deleteAccessRule?(id: string, ruleId: string): Promise<boolean | undefined>;
  appVisibility?(id: string): Promise<unknown | undefined>;
  setAppVisibility?(id: string, visibility: unknown): Promise<unknown | undefined>;
  listMembers?(id: string): Promise<unknown[] | undefined>;
  addMember?(id: string, email: unknown, role: unknown, request: Request): Promise<unknown[]>;
  deleteMember?(id: string, principalId: string): Promise<boolean | undefined>;
  listPolicies?(): Promise<unknown[]>;
  addPolicy?(
    scope: unknown,
    kind: unknown,
    value: unknown,
    effect: unknown,
    request: Request,
  ): Promise<unknown[]>;
  deletePolicy?(id: string): Promise<boolean>;
  sharedConfiguration(): Promise<unknown>;
  setSharedEnvironment(name: string, value: string): Promise<unknown>;
  deleteSharedEnvironment(name: string): Promise<boolean>;
  setSharedSecret(name: string, value: string): Promise<unknown>;
  deleteSharedSecret(name: string): Promise<boolean>;
  recordAudit?(
    request: Request,
    event: {
      action: string;
      resourceType: string;
      resourceId: string;
      appId?: string;
      metadata?: Readonly<Record<string, string | number | boolean | null>>;
    },
  ): Promise<void>;
  auditLogs?(options: { appId?: string; cursor?: string; limit?: number }): Promise<unknown>;
}

export function createPlatformControlApp(services: ControlPlaneServices): NosrvApp {
  const router = createRouter();
  const appNotFound = () => json({ error: "App not found" }, 404);
  const forbidden = () => json({ error: "Forbidden" }, 403);
  const canAdmin = (request: Request) => services.authorizeAdmin(request);
  const canCreate = (request: Request) => services.authorizeCreate(request);
  const canApp = async (
    request: Request,
    id: string,
    action: "manage" | "delete" | "members" = "manage",
  ) => services.authorizeApp(request, id, action);
  const audit = async (
    request: Request,
    event: Parameters<NonNullable<ControlPlaneServices["recordAudit"]>>[1],
  ) => services.recordAudit?.(request, event);
  const auditOptions = (url: URL) => {
    const configuredLimit = url.searchParams.get("limit");
    const limit = configuredLimit === null ? undefined : Number(configuredLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new RangeError("Audit log limit must be an integer between 1 and 100");
    }
    return { cursor: url.searchParams.get("cursor") ?? undefined, limit };
  };

  const redirectToUi = () =>
    new Response(null, {
      status: 302,
      headers: { location: "/_platform/ui/" },
    });
  router.use(({ request, url }) => {
    if (request.method === "GET" && ["/", "/_platform", "/_platform/ui"].includes(url.pathname)) {
      return redirectToUi();
    }
  });
  router.mount("/_platform/ui", services.ui);

  router.get("/_platform/auth", async ({ url }) => {
    if (services.authMode === "none") return redirectToUi();
    if (services.authMode === "local") {
      const returnTo = safeReturnTo(url.searchParams.get("returnTo"));
      return new Response(null, {
        status: 302,
        headers: {
          location: `/_platform/ui/?returnTo=${encodeURIComponent(returnTo)}`,
          "cache-control": "no-store",
        },
      });
    }
    if (!services.beginOidcLogin) return json({ error: "OIDC login is disabled" }, 404);
    const returnTo = safeReturnTo(url.searchParams.get("returnTo"));
    const oidcLocation = await services.beginOidcLogin?.(returnTo);
    if (!oidcLocation) return json({ error: "OIDC authentication is disabled" }, 404);
    return new Response(null, {
      status: 302,
      headers: { location: oidcLocation.href, "cache-control": "no-store" },
    });
  });
  router.get("/_platform/auth/oidc/callback", async ({ request }) => {
    try {
      if (services.authMode !== "oidc" || !services.finishOidcLogin) {
        return json({ error: "OIDC authentication is disabled" }, 404);
      }
      const result = await services.finishOidcLogin(request);
      return new Response(null, {
        status: 302,
        headers: {
          location: result.returnTo,
          "set-cookie": result.cookie,
          "cache-control": "no-store",
        },
      });
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "OIDC login failed" },
        error instanceof OidcAccessDeniedError ? 403 : 401,
      );
    }
  });
  router.get("/_platform/auth/session", async ({ request }) =>
    json(await services.userSession(request)),
  );
  router.post("/_platform/auth/local", async ({ request }) => {
    if (!services.loginLocal) return json({ error: "Local authentication is disabled" }, 404);
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).host !== new URL(request.url).host) return forbidden();
    const input = await readJson<{ username?: unknown; password?: unknown }>(request, {
      maxSize: 8 * 1024,
    });
    if (typeof input.username !== "string" || typeof input.password !== "string") {
      return json({ error: "Username and password are required" }, 400);
    }
    const result = await services.loginLocal(request, input.username, input.password);
    if (!result) return json({ error: "Invalid username or password" }, 401);
    return json(
      { authenticated: true, user: result.user, role: "admin" },
      { headers: { "set-cookie": result.cookie, "cache-control": "no-store" } },
    );
  });
  router.post("/_platform/auth/local/setup", async ({ request }) => {
    if (!services.setupLocal) return json({ error: "Local authentication is disabled" }, 404);
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).host !== new URL(request.url).host) return forbidden();
    const input = await readJson<{
      username?: unknown;
      password?: unknown;
      passwordConfirmation?: unknown;
    }>(request, { maxSize: 16 * 1024 });
    if (
      typeof input.username !== "string" ||
      typeof input.password !== "string" ||
      typeof input.passwordConfirmation !== "string"
    ) {
      return json({ error: "Username and password are required" }, 400);
    }
    const username = input.username.trim();
    if (!username || username.length > 256 || /[\u0000-\u001f\u007f]/.test(username)) {
      return json({ error: "Username must be 1 to 256 printable characters" }, 400);
    }
    if (input.password !== input.passwordConfirmation) {
      return json({ error: "Passwords do not match" }, 400);
    }
    if (!input.password || input.password.length > 4096) {
      return json({ error: "Password must be 1 to 4096 characters" }, 400);
    }
    const result = await services.setupLocal(request, username, input.password);
    if (result.status !== "created") {
      return json({ error: "Local administrator is already configured" }, 409);
    }
    return json(
      { authenticated: true, user: result.user, role: "admin" },
      { status: 201, headers: { "set-cookie": result.cookie, "cache-control": "no-store" } },
    );
  });
  router.get("/_platform/auth/config", async () =>
    json({
      mode: services.authMode,
      oidc: services.authMode === "oidc",
      ...(services.authMode === "oidc" && services.authProviderName
        ? { providerName: services.authProviderName }
        : {}),
      cliLogin: Boolean(services.beginCliAuthorization),
      setupRequired: services.localSetupRequired ? await services.localSetupRequired() : false,
    }),
  );
  router.delete("/_platform/auth/session", async ({ request }) =>
    json(
      { authenticated: false },
      {
        headers: {
          "set-cookie": services.logoutUser ? await services.logoutUser(request) : "",
        },
      },
    ),
  );
  router.post("/_platform/auth/cli/device", async ({ request }) =>
    services.beginCliAuthorization
      ? json(await services.beginCliAuthorization(request), 201)
      : json({ error: "CLI login is disabled" }, 404),
  );
  router.get("/_platform/auth/cli", async ({ request, url }) => {
    const code = url.searchParams.get("code");
    if (!code || !/^[A-F0-9]{10}$/.test(code)) return json({ error: "Invalid CLI code" }, 400);
    const session = await services.userSession(request);
    if (!session.authenticated) {
      const returnTo = `${url.pathname}${url.search}`;
      return new Response(null, {
        status: 302,
        headers: { location: `/_platform/auth?returnTo=${encodeURIComponent(returnTo)}` },
      });
    }
    const encodedCode = JSON.stringify(code);
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Authorize nosrv CLI</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:12vh auto;padding:1.5rem}button{font:inherit;padding:.75rem 1rem}code{font-size:1.2rem}</style></head><body><h1>Authorize nosrv CLI</h1><p>Confirm code <code>${code}</code>.</p><button>Authorize</button><p id="result" role="status"></p><script>document.querySelector("button").addEventListener("click",async()=>{const r=await fetch("/_platform/auth/cli/approve",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({userCode:${encodedCode}})});document.querySelector("#result").textContent=r.ok?"Authorized. You may close this window.":"Authorization failed."})</script></body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
    );
  });
  router.post("/_platform/auth/cli/approve", async ({ request }) => {
    if (!services.approveCliAuthorization) return json({ error: "CLI login is disabled" }, 404);
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).host !== new URL(request.url).host) return forbidden();
    const input = await readJson<{ userCode?: unknown }>(request, { maxSize: 8 * 1024 });
    if (typeof input.userCode !== "string") return json({ error: "userCode is required" }, 400);
    return (await services.approveCliAuthorization(request, input.userCode))
      ? json({ approved: true })
      : json({ error: "Authorization is missing, expired, or unauthenticated" }, 401);
  });
  router.post("/_platform/auth/cli/token", async ({ request }) => {
    if (!services.finishCliAuthorization) return json({ error: "CLI login is disabled" }, 404);
    const input = await readJson<{ deviceCode?: unknown }>(request, { maxSize: 8 * 1024 });
    if (typeof input.deviceCode !== "string") return json({ error: "deviceCode is required" }, 400);
    const result = await services.finishCliAuthorization(input.deviceCode);
    return result ? json(result) : json({ error: "CLI authorization expired" }, 400);
  });
  router.delete("/_platform/auth/cli/token", async ({ request }) =>
    services.revokeCliToken && (await services.revokeCliToken(request))
      ? noContent()
      : json({ error: "Personal token required" }, 401),
  );

  router.get("/_platform/health", async () => {
    await services.health();
    return json({ ok: true });
  });
  router.get("/_platform/tools/:name/oauth/callback", async ({ url, params }) => {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) return json({ error: "OAuth callback is missing code or state" }, 400);
    try {
      if (!services.finishToolOAuth) return json({ error: "Tool OAuth is disabled" }, 404);
      await services.finishToolOAuth(params.name, code, state);
      return new Response(null, {
        status: 302,
        headers: { location: "/_platform/ui/?toolConnected=1" },
      });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  router.get("/_platform/session", async ({ request }) =>
    json(await services.managementSession(request)),
  );
  router.use(async ({ request, url }) => {
    const publicDeployment =
      request.method === "POST" &&
      url.pathname === "/_platform/deployments/upload" &&
      (await services.authorizeDeployment(request));
    const viewerListing =
      request.method === "GET" &&
      ["/_platform/apps", "/_platform/info"].includes(url.pathname) &&
      (await services.userSession(request)).authenticated;
    if (publicDeployment || viewerListing || (await services.authorized(request))) return;
    return json(
      { error: "Authentication required" },
      {
        status: 401,
        headers: { "www-authenticate": "Bearer" },
      },
    );
  });

  router.get("/_platform/info", () => json({ platform: services.platformInfo() }));
  router.get("/_platform/audit-logs", async ({ request, url }) => {
    if (!(await canAdmin(request)) || !services.auditLogs) return forbidden();
    try {
      return json(await services.auditLogs(auditOptions(url)));
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Invalid audit query" }, 400);
    }
  });
  router.get("/_platform/tools", async () => json({ tools: await services.listTools() }));
  router.post("/_platform/tools/:group/:tool/call", async ({ request, params }) => {
    const input = await readJson<{ arguments?: unknown }>(request, { maxSize: 64 * 1024 });
    return json(await services.callTool(params.group, params.tool, input.arguments ?? {}));
  });
  router.post("/_platform/tools/:name/oauth/start", async ({ request, params }) =>
    (await canAdmin(request)) && services.beginToolOAuth
      ? (async () => {
          const authorizationUrl = await services.beginToolOAuth!(params.name);
          await audit(request, {
            action: "tool_oauth.start",
            resourceType: "tool",
            resourceId: params.name,
          });
          return json({ authorizationUrl });
        })()
      : forbidden(),
  );
  router.delete("/_platform/tools/:name/oauth", async ({ request, params }) => {
    if (!(await canAdmin(request))) return forbidden();
    if (!services.disconnectToolOAuth) return json({ error: "Tool OAuth is disabled" }, 404);
    if (!(await services.disconnectToolOAuth(params.name))) {
      return json({ error: "Tool is not connected" }, 404);
    }
    await audit(request, {
      action: "tool_oauth.disconnect",
      resourceType: "tool",
      resourceId: params.name,
    });
    return noContent();
  });
  router.get("/_platform/shared", async ({ request }) =>
    (await canAdmin(request)) ? json(await services.sharedConfiguration()) : forbidden(),
  );
  router.put("/_platform/shared/environment/:name", async ({ request, params }) => {
    if (!(await canAdmin(request))) return forbidden();
    const input = await readJson<{ value?: unknown }>(request, { maxSize: 64 * 1024 });
    if (typeof input.value !== "string") return json({ error: "Value must be a string" }, 400);
    const result = await services.setSharedEnvironment(params.name, input.value);
    await audit(request, {
      action: "shared_environment.set",
      resourceType: "shared_environment",
      resourceId: params.name,
    });
    return json(result);
  });
  router.delete("/_platform/shared/environment/:name", async ({ request, params }) => {
    if (!(await canAdmin(request))) return forbidden();
    if (!(await services.deleteSharedEnvironment(params.name))) {
      return json({ error: "Environment value not found" }, 404);
    }
    await audit(request, {
      action: "shared_environment.delete",
      resourceType: "shared_environment",
      resourceId: params.name,
    });
    return noContent();
  });
  router.put("/_platform/shared/secrets/:name", async ({ request, params }) => {
    if (!(await canAdmin(request))) return forbidden();
    const input = await readJson<{ value?: unknown }>(request, { maxSize: 64 * 1024 });
    if (typeof input.value !== "string" || !input.value)
      return json({ error: "Secret value is required" }, 400);
    const result = await services.setSharedSecret(params.name, input.value);
    await audit(request, {
      action: "shared_secret.set",
      resourceType: "shared_secret",
      resourceId: params.name,
    });
    return json(result);
  });
  router.delete("/_platform/shared/secrets/:name", async ({ request, params }) => {
    if (!(await canAdmin(request))) return forbidden();
    if (!(await services.deleteSharedSecret(params.name))) {
      return json({ error: "Secret not found" }, 404);
    }
    await audit(request, {
      action: "shared_secret.delete",
      resourceType: "shared_secret",
      resourceId: params.name,
    });
    return noContent();
  });
  router.get("/_platform/apps", async ({ request }) =>
    json({
      apps: await services.listAppsFor(request),
    }),
  );
  router.get("/_platform/apps/:id", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const info = await services.appInfo(params.id);
    return info
      ? json({
          app: info,
          capabilities: {
            manage: true,
            members: await canApp(request, params.id, "members"),
            delete: await canApp(request, params.id, "delete"),
          },
          authMode: services.authMode,
        })
      : appNotFound();
  });
  router.post("/_platform/apps", async ({ request }) => {
    if (!(await canCreate(request))) return forbidden();
    const app = await services.createApp(await readJson(request, { maxSize: 64 * 1024 }), request);
    const id = String((app as { id?: unknown }).id ?? "unknown");
    await audit(request, { action: "app.create", resourceType: "app", resourceId: id, appId: id });
    return json({ app }, 201);
  });
  router.post("/_platform/deployments/upload", async ({ request }) => {
    if (!(await services.authorizeDeployment(request))) {
      return forbidden();
    }
    const result = await services.upload(request);
    const appId = String((result.app as { id?: unknown }).id ?? "unknown");
    const versionId = String((result.version as { id?: unknown }).id ?? "unknown");
    await audit(request, {
      action: "deployment.upload",
      resourceType: "version",
      resourceId: versionId,
      appId,
    });
    return json(result, 201);
  });

  router.delete("/_platform/apps/:id", async ({ request, params }) => {
    if (!(await canApp(request, params.id, "delete"))) return appNotFound();
    if (!(await services.deleteApp(params.id))) return appNotFound();
    await audit(request, {
      action: "app.delete",
      resourceType: "app",
      resourceId: params.id,
      appId: params.id,
    });
    return noContent();
  });
  router.get("/_platform/apps/:id/audit-logs", async ({ request, params, url }) => {
    if (!(await canApp(request, params.id)) || !services.auditLogs) return appNotFound();
    try {
      return json(await services.auditLogs({ ...auditOptions(url), appId: params.id }));
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Invalid audit query" }, 400);
    }
  });
  router.get("/_platform/apps/:id/logs", async ({ request, params, url }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const logs = services.logs(params.id);
    if (!logs) return appNotFound();
    const configuredLimit = url.searchParams.get("limit");
    const limit = configuredLimit === null ? 100 : Number(configuredLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 300) {
      return json({ error: "Log limit must be an integer between 1 and 300" }, 400);
    }
    return json({ logs: logs.slice(-limit), truncated: logs.length > limit });
  });
  router.get("/_platform/apps/:id/analytics", async ({ request, params, url }) => {
    if (!(await canApp(request, params.id)) || !services.analytics) return appNotFound();
    const to = url.searchParams.has("to") ? new Date(url.searchParams.get("to")!) : new Date();
    const from = url.searchParams.has("from")
      ? new Date(url.searchParams.get("from")!)
      : new Date(to.getTime() - 24 * 60 * 60 * 1000);
    const interval = url.searchParams.get("interval") ?? "hour";
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
      return json({ error: "Analytics from and to must define a valid time range" }, 400);
    }
    if (to.getTime() - from.getTime() > 180 * 24 * 60 * 60 * 1000) {
      return json({ error: "Analytics range must not exceed 180 days" }, 400);
    }
    if (interval !== "hour" && interval !== "day") {
      return json({ error: "Analytics interval must be hour or day" }, 400);
    }
    const analytics = await services.analytics(params.id, from, to, interval);
    return analytics ? json({ analytics }) : appNotFound();
  });
  for (const action of ["start", "stop", "restart"] as const) {
    router.post(`/_platform/apps/:id/${action}`, async ({ request, params }) => {
      if (!(await canApp(request, params.id))) return appNotFound();
      const app = await services.action(params.id, action);
      if (!app) return appNotFound();
      await audit(request, {
        action: `app.${action}`,
        resourceType: "app",
        resourceId: params.id,
        appId: params.id,
      });
      return json({ app });
    });
  }
  router.put("/_platform/apps/:id/scale", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const input = await readJson<{ replicas?: unknown }>(request, { maxSize: 8 * 1024 });
    const app = await services.scale(params.id, input.replicas);
    if (!app) return appNotFound();
    await audit(request, {
      action: "app.scale",
      resourceType: "app",
      resourceId: params.id,
      appId: params.id,
      ...(typeof input.replicas === "number" ? { metadata: { replicas: input.replicas } } : {}),
    });
    return json({ app });
  });
  router.post("/_platform/apps/:id/schedules/:name/run", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const result = await services.runSchedule(params.id, params.name);
    if (!result) return json({ error: "Schedule not found" }, 404);
    await audit(request, {
      action: "schedule.run",
      resourceType: "schedule",
      resourceId: params.name,
      appId: params.id,
    });
    return json({ schedule: result });
  });
  router.get("/_platform/apps/:id/versions", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const versions = await services.versions(params.id);
    return versions ? json({ versions }) : appNotFound();
  });
  router.post("/_platform/apps/:id/versions/:versionId/activate", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const app = await services.activate(params.id, params.versionId);
    if (!app) return appNotFound();
    await audit(request, {
      action: "deployment.activate",
      resourceType: "version",
      resourceId: params.versionId,
      appId: params.id,
    });
    return json({ app });
  });
  router.post("/_platform/apps/:id/promote", async ({ request, params }) => {
    if (!services.promoteApp || !(await canApp(request, params.id))) return appNotFound();
    const input = await readJson<{
      targetAppId?: unknown;
    }>(request, { maxSize: 16 * 1024 });
    if (typeof input.targetAppId === "string" && !(await canApp(request, input.targetAppId))) {
      return appNotFound();
    }
    const app = await services.promoteApp(params.id, input.targetAppId);
    if (!app) return appNotFound();
    const targetAppId = String((app as { id?: unknown }).id ?? input.targetAppId ?? params.id);
    await audit(request, {
      action: "deployment.promote",
      resourceType: "app",
      resourceId: targetAppId,
      appId: targetAppId,
      metadata: { sourceAppId: params.id },
    });
    return json({ app });
  });
  router.get("/_platform/apps/:id/secrets", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const secrets = await services.listSecrets(params.id);
    return secrets ? json({ secrets }) : appNotFound();
  });
  router.put("/_platform/apps/:id/secrets/:name", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const input = await readJson<{ value?: unknown }>(request, { maxSize: 64 * 1024 });
    if (typeof input.value !== "string" || !input.value) {
      return json({ error: "Secret value is required" }, 400);
    }
    const secrets = await services.setSecret(params.id, params.name, input.value);
    if (!secrets) return appNotFound();
    await audit(request, {
      action: "app_secret.set",
      resourceType: "app_secret",
      resourceId: params.name,
      appId: params.id,
    });
    return json({ secrets });
  });
  router.delete("/_platform/apps/:id/secrets/:name", async ({ request, params }) => {
    if (!(await canApp(request, params.id))) return appNotFound();
    const deleted = await services.deleteSecret(params.id, params.name);
    if (deleted === undefined) return appNotFound();
    if (!deleted) return json({ error: "Secret not found" }, 404);
    await audit(request, {
      action: "app_secret.delete",
      resourceType: "app_secret",
      resourceId: params.name,
      appId: params.id,
    });
    return noContent();
  });

  router.get("/_platform/apps/:id/access", async ({ request, params }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canApp(request, params.id)) || !services.listAccessRules) return appNotFound();
    const rules = await services.listAccessRules(params.id);
    const visibility = services.appVisibility ? await services.appVisibility(params.id) : "private";
    return rules ? json({ rules, visibility }) : appNotFound();
  });
  router.put("/_platform/apps/:id/access/visibility", async ({ request, params }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canApp(request, params.id, "members")) || !services.setAppVisibility)
      return appNotFound();
    const input = await readJson<{ visibility?: unknown }>(request, { maxSize: 64 * 1024 });
    const visibility = await services.setAppVisibility(params.id, input.visibility);
    if (!visibility) return appNotFound();
    await audit(request, {
      action: "app_visibility.set",
      resourceType: "app",
      resourceId: params.id,
      appId: params.id,
      metadata: { visibility: String(visibility) },
    });
    return json({ visibility });
  });
  router.post("/_platform/apps/:id/access", async ({ request, params }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canApp(request, params.id, "members")) || !services.addAccessRule)
      return appNotFound();
    const input = await readJson<{ kind?: unknown; value?: unknown }>(request, {
      maxSize: 64 * 1024,
    });
    const rules = await services.addAccessRule(params.id, input.kind, input.value, request);
    if (!rules) return appNotFound();
    await audit(request, {
      action: "app_access_rule.add",
      resourceType: "app",
      resourceId: params.id,
      appId: params.id,
      ...(typeof input.kind === "string" ? { metadata: { kind: input.kind } } : {}),
    });
    return json({ rules }, 201);
  });
  router.delete("/_platform/apps/:id/access/:ruleId", async ({ request, params }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canApp(request, params.id, "members")) || !services.deleteAccessRule)
      return appNotFound();
    const deleted = await services.deleteAccessRule(params.id, params.ruleId);
    if (deleted === undefined) return appNotFound();
    if (!deleted) return json({ error: "Access rule not found" }, 404);
    await audit(request, {
      action: "app_access_rule.delete",
      resourceType: "access_rule",
      resourceId: params.ruleId,
      appId: params.id,
    });
    return noContent();
  });

  router.get("/_platform/apps/:id/members", async ({ request, params }) => {
    if (!(await canApp(request, params.id)) || !services.listMembers) return appNotFound();
    const members = await services.listMembers(params.id);
    return members
      ? json({ members, editable: await canApp(request, params.id, "members") })
      : appNotFound();
  });
  router.post("/_platform/apps/:id/members", async ({ request, params }) => {
    if (!(await canApp(request, params.id, "members")) || !services.addMember) return appNotFound();
    const input = await readJson<{ email?: unknown; role?: unknown }>(request, {
      maxSize: 64 * 1024,
    });
    const members = await services.addMember(params.id, input.email, input.role, request);
    await audit(request, {
      action: "app_member.add",
      resourceType: "app",
      resourceId: params.id,
      appId: params.id,
      ...(typeof input.role === "string" ? { metadata: { role: input.role } } : {}),
    });
    return json({ members }, 201);
  });
  router.delete("/_platform/apps/:id/members/:principalId", async ({ request, params }) => {
    if (!(await canApp(request, params.id, "members")) || !services.deleteMember)
      return appNotFound();
    const deleted = await services.deleteMember(params.id, params.principalId);
    if (deleted === undefined) return appNotFound();
    if (!deleted) return json({ error: "App member not found" }, 404);
    await audit(request, {
      action: "app_member.delete",
      resourceType: "principal",
      resourceId: params.principalId,
      appId: params.id,
    });
    return noContent();
  });

  router.get("/_platform/access-policies", async ({ request }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canAdmin(request)) || !services.listPolicies) return forbidden();
    return json({ rules: await services.listPolicies() });
  });
  router.post("/_platform/access-policies", async ({ request }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canAdmin(request)) || !services.addPolicy) return forbidden();
    const input = await readJson<{
      scope?: unknown;
      kind?: unknown;
      value?: unknown;
      effect?: unknown;
    }>(request, { maxSize: 64 * 1024 });
    const rules = await services.addPolicy(
      input.scope,
      input.kind,
      input.value,
      input.effect,
      request,
    );
    await audit(request, {
      action: "access_policy.add",
      resourceType: "access_policy",
      resourceId: "app_manager",
      metadata: {
        ...(typeof input.kind === "string" ? { kind: input.kind } : {}),
        ...(typeof input.effect === "string" ? { effect: input.effect } : {}),
      },
    });
    return json({ rules }, 201);
  });
  router.delete("/_platform/access-policies/:id", async ({ request, params }) => {
    if (services.authMode !== "oidc") return json({ error: "Access policies require OIDC" }, 404);
    if (!(await canAdmin(request)) || !services.deletePolicy) return forbidden();
    if (!(await services.deletePolicy(params.id))) {
      return json({ error: "Access policy not found" }, 404);
    }
    await audit(request, {
      action: "access_policy.delete",
      resourceType: "access_policy",
      resourceId: params.id,
    });
    return noContent();
  });

  return defineApp({
    fetch: router,
  });
}

function safeReturnTo(value: string | null): string {
  return value && value.startsWith("/") && !value.startsWith("//") ? value : "/";
}
