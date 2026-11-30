import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { MemoryResources } from "@nosrv/core";
import { FilesystemObjectStorage } from "nosrv/runtime/filesystem";
import {
  createPlatformAdminApp,
  createPlatformControlApp,
  appRouteRedirect,
  matchesPrefix,
  normalizeRoutePrefix,
  staticMountRedirect,
  normalAppEnvironment,
  PlatformServer,
  RuntimeHost,
  SecretCipher,
} from "@nosrv/platform";
import { loadPlatformConfig } from "../apps/platform/src/config.ts";
import { oidcEmailAllowed } from "../apps/platform/src/auth.ts";
import { ToolOAuth } from "../apps/platform/src/tool-oauth.ts";
import { StdioMcpBinding } from "../apps/platform/src/stdio-mcp.ts";

const cli = createRequire(import.meta.url).resolve("nosrv/bin/nosrv.js");

test("Platform startup reports configuration errors without an exception stack", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-startup-config-invalid-"));
  const path = resolve(directory, "platform.yaml");
  try {
    await writeFile(path, "auth: mode:none\n");
    const result = await new Promise<{ code: number | null; stderr: string }>((resolveResult) => {
      const child = spawn(process.execPath, ["apps/platform/src/server.ts"], {
        cwd: resolve(import.meta.dirname, ".."),
        env: { ...process.env, NOSRV_CONFIG: path },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => (stderr += chunk));
      child.on("close", (code) => resolveResult({ code, stderr }));
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Platform configuration error: auth must be an object/);
    assert.doesNotMatch(result.stderr, /PlatformConfigurationError|\n\s+at /);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform configuration loads operational settings from YAML", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-"));
  const path = resolve(directory, "platform.yaml");
  try {
    await writeFile(
      path,
      `server:
  port: 9090
  publicUrl: https://nosrv.example.com
capabilities:
  kv:
    backend: redis
    redisUrl: redis://redis:6379
  database:
    backend: postgres
    postgresUrl: postgres://nosrv:secret@postgres/nosrv
  storage:
    backend: s3
    bucket: app-data
artifacts:
  backend: s3
  bucket: artifacts
analytics:
  enabled: true
  backend: s3
  bucket: access-logs
  flushIntervalSeconds: 300
  segmentBytes: 1048576
  retentionDays: 180
secrets:
  internalSecretFile: /run/secrets/internal
  masterKeyFile: /run/secrets/master-key
  toolCredentialsFile: /run/secrets/tool-credentials.json
studio:
  url: http://studio:3200
  tokenFile: /run/secrets/studio-token
tools:
  drive:
    provider: mcp
    url: https://drivemcp.googleapis.com/mcp/v1
    headers:
      X-Test-Environment: local
    timeoutMs: 12000
    auth:
      type: oauth
      clientId: test-client
      clientSecret: test-secret
      scopes: [https://www.googleapis.com/auth/drive.readonly]
    allowedTools: [search_files, read_file_content]
    deniedTools: [delete_file]
auth:
  mode: oidc
  issuer: https://accounts.example.com
  clientId: nosrv-platform
  clientSecret: inline-test-secret
  adminEmails: [owner@example.com, operations@example.com]
  allowedEmails: [OWNER@example.com]
  allowedDomains: [EXAMPLE.com]
  providerName: Company account
static:
  - route: /guide
    directory: fixtures/static/guides
    cacheControl: no-cache
  - route: /spec
    directory: fixtures/static/spec
allowUnrestrictedApps: true
`,
    );
    const config = await loadPlatformConfig(path);
    assert.equal(config.server.port, 9090);
    assert.equal(config.capabilities.kv.backend, "redis");
    assert.equal(
      config.capabilities.database.postgresUrl,
      "postgres://nosrv:secret@postgres/nosrv",
    );
    assert.equal(config.capabilities.storage.bucket, "app-data");
    assert.equal(config.artifacts.bucket, "artifacts");
    assert.deepEqual(config.analytics, {
      enabled: true,
      backend: "s3",
      bucket: "access-logs",
      filesystemRoot: "/var/lib/nosrv/analytics",
      flushIntervalSeconds: 300,
      segmentBytes: 1048576,
      retentionDays: 180,
    });
    assert.equal(config.secrets.internalSecretFile, "/run/secrets/internal");
    assert.equal(config.secrets.masterKeyFile, "/run/secrets/master-key");
    assert.equal(config.secrets.toolCredentialsFile, "/run/secrets/tool-credentials.json");
    assert.deepEqual(config.studio, {
      url: "http://studio:3200",
      tokenFile: "/run/secrets/studio-token",
    });
    assert.deepEqual(config.tools.drive, {
      provider: "mcp",
      url: "https://drivemcp.googleapis.com/mcp/v1",
      headers: { "X-Test-Environment": "local" },
      timeoutMs: 12000,
      auth: {
        type: "oauth",
        clientId: "test-client",
        clientSecret: "test-secret",
        scopes: ["https://www.googleapis.com/auth/drive.readonly"],
      },
      allowedTools: ["search_files", "read_file_content"],
      deniedTools: ["delete_file"],
    });
    assert.equal(config.auth.mode, "oidc");
    if (config.auth.mode !== "oidc") assert.fail("Expected OIDC configuration");
    assert.equal(config.auth.clientId, "nosrv-platform");
    assert.equal(config.auth.clientSecret, "inline-test-secret");
    assert.deepEqual(config.auth.adminEmails, ["owner@example.com", "operations@example.com"]);
    assert.deepEqual(config.auth.allowedEmails, ["owner@example.com"]);
    assert.deepEqual(config.auth.allowedDomains, ["example.com"]);
    assert.equal(config.auth.providerName, "Company account");
    assert.equal(config.auth.allowHttpIssuer, false);
    assert.equal(config.allowUnrestrictedApps, true);
    assert.deepEqual(config.staticDirectories, [
      {
        route: "/guide",
        directory: "fixtures/static/guides",
        cacheControl: "no-cache",
      },
      { route: "/spec", directory: "fixtures/static/spec" },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform configuration rejects unknown and incomplete settings", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-invalid-"));
  const path = resolve(directory, "platform.yaml");
  try {
    await writeFile(path, "auth:\n  mode: local\nunexpected: true\n");
    await assert.rejects(loadPlatformConfig(path), /Unknown Platform configuration setting/);
    await writeFile(path, "auth:\n  mode: local\ncapabilities:\n  kv:\n    backend: redis\n");
    await assert.rejects(loadPlatformConfig(path), /redisUrl is required/);
    await writeFile(path, "auth:\n  mode: anonymous\n");
    await assert.rejects(loadPlatformConfig(path), /auth.mode must be one of: none, local, oidc/);
    await writeFile(path, "auth:\n  mode: local\n  allowInsecure: true\n");
    await assert.rejects(loadPlatformConfig(path), /Unknown auth setting: allowInsecure/);
    await writeFile(path, "auth:\n  mode: local\nstudio:\n  url: http://studio:3200\n");
    await assert.rejects(loadPlatformConfig(path), /must be configured together/);
    await writeFile(
      path,
      "auth:\n  mode: local\ntools:\n  example:\n    provider: openapi\n    url: https://example.test/mcp\n",
    );
    await assert.rejects(loadPlatformConfig(path), /tools.example.provider must be one of: mcp/);
    await writeFile(
      path,
      "auth:\n  mode: local\nstatic:\n  - route: /same\n    directory: /one\n  - route: /same\n    directory: /two\n",
    );
    await assert.rejects(loadPlatformConfig(path), /static routes must be unique/);
    await writeFile(path, "auth:\n  mode: local\nanalytics:\n  enabled: true\n  backend: s3\n");
    await assert.rejects(loadPlatformConfig(path), /analytics.bucket is required/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform configuration limits HTTP OIDC issuers to localhost", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-http-issuer-"));
  const path = resolve(directory, "platform.yaml");
  try {
    const oidcConfig = (issuer: string) => `server:
  publicUrl: http://127.0.0.1:3100
auth:
  mode: oidc
  issuer: ${issuer}
  clientId: nosrv-platform
  adminEmails: [admin@example.test]
  allowHttpIssuer: true
`;
    await writeFile(path, oidcConfig("http://oidc.localhost:9009"));
    const config = await loadPlatformConfig(path);
    assert.equal(config.auth.mode, "oidc");
    if (config.auth.mode !== "oidc") assert.fail("Expected OIDC configuration");
    assert.equal(config.auth.allowHttpIssuer, true);

    await writeFile(path, oidcConfig("http://identity.example.com"));
    await assert.rejects(loadPlatformConfig(path), /allowHttpIssuer may only be used with/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform configuration requires administrator emails in OIDC mode", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-admin-email-"));
  const path = resolve(directory, "platform.yaml");
  try {
    await writeFile(
      path,
      "server:\n  publicUrl: https://nosrv.example.com\nauth:\n  mode: oidc\n  issuer: https://issuer.example\n  clientId: nosrv-platform\n",
    );
    await assert.rejects(loadPlatformConfig(path), /auth.adminEmails must contain at least one/);

    await writeFile(
      path,
      "server:\n  publicUrl: https://nosrv.example.com\nauth:\n  mode: oidc\n  issuer: https://issuer.example\n  clientId: nosrv-platform\n  clientSecret: inline\n  clientSecretFile: /run/secrets/oidc\n  adminEmails: [admin@example.com]\n",
    );
    await assert.rejects(loadPlatformConfig(path), /cannot both be set/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform configuration validates the OIDC login allowlist", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-oidc-allowlist-"));
  const path = resolve(directory, "platform.yaml");
  try {
    const configuration = (allowlist: string) => `server:
  publicUrl: https://nosrv.example.com
auth:
  mode: oidc
  issuer: https://issuer.example
  clientId: nosrv-platform
  adminEmails: [admin@example.com]
${allowlist}`;
    await writeFile(path, configuration("  allowedEmails: [member@example.com]\n"));
    await assert.rejects(loadPlatformConfig(path), /adminEmails must be included/);

    await writeFile(path, configuration("  allowedDomains: [example.com]\n"));
    const config = await loadPlatformConfig(path);
    assert.equal(config.auth.mode, "oidc");
    if (config.auth.mode !== "oidc") assert.fail("Expected OIDC configuration");
    assert.deepEqual(config.auth.allowedDomains, ["example.com"]);

    await writeFile(path, configuration("  allowedDomains: [invalid_domain]\n"));
    await assert.rejects(loadPlatformConfig(path), /allowedDomains must contain valid/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("OIDC login allowlist accepts configured emails or domains", () => {
  assert.equal(oidcEmailAllowed("anyone@gmail.com"), true);
  assert.equal(oidcEmailAllowed("Owner@Example.com", ["owner@example.com"]), true);
  assert.equal(oidcEmailAllowed("member@example.com", [], ["example.com"]), true);
  assert.equal(oidcEmailAllowed("outsider@gmail.com", [], ["example.com"]), false);
});

test("Platform configuration accepts local authentication without credentials", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-local-"));
  const path = resolve(directory, "platform.yaml");
  try {
    await writeFile(path, "auth:\n  mode: local\n");
    const config = await loadPlatformConfig(path);
    assert.deepEqual(config.auth, { mode: "local" });
    await writeFile(path, "auth:\n  mode: local\n  username: admin\n");
    await assert.rejects(loadPlatformConfig(path), /Unknown auth setting: username/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform configuration defaults to local authentication and accepts none", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-platform-config-auth-default-"));
  const path = resolve(directory, "platform.yaml");
  try {
    await writeFile(path, "server:\n  port: 9090\n");
    assert.deepEqual((await loadPlatformConfig(path)).auth, { mode: "local" });
    await writeFile(path, "auth:\n  mode: none\n");
    assert.deepEqual((await loadPlatformConfig(path)).auth, { mode: "none" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("normalizeRoutePrefix produces an absolute prefix", () => {
  assert.equal(normalizeRoutePrefix("apps/hello/"), "/apps/hello");
  assert.throws(() => normalizeRoutePrefix("/"), /platform root/);
  assert.throws(() => normalizeRoutePrefix("/_platform/apps"), /reserved/);
  assert.throws(() => normalizeRoutePrefix("/_studio/preview"), /Studio previews/);
  assert.equal(normalizeRoutePrefix("/_studio/preview", true), "/_studio/preview");
  assert.throws(() => normalizeRoutePrefix("/apps/hello?admin=true"), /URL path/);
});

test("matchesPrefix respects path segment boundaries", () => {
  assert.equal(matchesPrefix("/apps/hello", "/apps/hello"), true);
  assert.equal(matchesPrefix("/apps/hello/api", "/apps/hello"), true);
  assert.equal(matchesPrefix("/apps/hello-world", "/apps/hello"), false);
});

test("App route roots redirect browsers to a trailing slash", () => {
  assert.equal(
    appRouteRedirect(new URL("http://platform.test/apps/todo?view=open"), "/apps/todo"),
    "/apps/todo/?view=open",
  );
  assert.equal(
    appRouteRedirect(new URL("http://platform.test/apps/todo/"), "/apps/todo"),
    undefined,
  );
  assert.equal(
    appRouteRedirect(new URL("http://platform.test/apps/todo"), "/apps/todo", "POST"),
    undefined,
  );
});

test("static mount roots redirect browsers to preserve relative assets", () => {
  assert.equal(
    staticMountRedirect(new URL("http://platform.test/intro?view=full"), "/intro"),
    "/intro/?view=full",
  );
  assert.equal(staticMountRedirect(new URL("http://platform.test/intro/"), "/intro"), undefined);
  assert.equal(
    staticMountRedirect(new URL("http://platform.test/intro"), "/intro", "POST"),
    undefined,
  );
});

test("normal App environment excludes Platform administration credentials", () => {
  assert.deepEqual(
    normalAppEnvironment({
      PATH: "/bin",
      NOSRV_CONFIG: "/etc/nosrv/platform.yaml",
      NOSRV_PLATFORM_DB_BACKEND: "sqlite",
    }),
    {
      PATH: "/bin",
      NOSRV_PLATFORM_DB_BACKEND: "sqlite",
    },
  );
});

test("Platform secret encryption is authenticated and non-deterministic", () => {
  const cipher = new SecretCipher(Buffer.alloc(32, 7));
  const first = cipher.encrypt("private-value");
  const second = cipher.encrypt("private-value");
  assert.notEqual(first, second);
  assert.equal(cipher.decrypt(first), "private-value");
  assert.throws(() => new SecretCipher(Buffer.alloc(32, 8)).decrypt(first));
});

test("Tool OAuth dynamically registers a client when credentials are absent", async () => {
  const originalFetch = globalThis.fetch;
  let registration: Record<string, unknown> | undefined;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://mcp.example.test/mcp") {
      return new Response(null, {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
        },
      });
    }
    if (url.includes("oauth-protected-resource")) {
      return Response.json({
        authorization_servers: ["https://auth.example.test"],
        scopes_supported: ["read"],
      });
    }
    if (url.endsWith("/.well-known/oauth-authorization-server")) {
      return Response.json({
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
      });
    }
    if (url.endsWith("/register")) {
      registration = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ client_id: "dynamic-client", client_secret: "dynamic-secret" });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const oauth = new ToolOAuth(
      {
        linear: {
          url: "https://mcp.example.test/mcp",
          auth: { type: "oauth" },
        },
      },
      { getToolOAuth: async () => undefined } as never,
      new SecretCipher(Buffer.alloc(32, 7)),
      "http://localhost:3100",
    );
    const authorization = new URL(await oauth.begin("linear"));
    assert.equal(
      authorization.origin + authorization.pathname,
      "https://auth.example.test/authorize",
    );
    assert.equal(authorization.searchParams.get("client_id"), "dynamic-client");
    assert.equal(authorization.searchParams.get("scope"), "read");
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    assert.deepEqual(registration?.redirect_uris, [
      "http://localhost:3100/_platform/tools/linear/oauth/callback",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("stdio MCP initializes, lists tools, and calls a tool", async () => {
  const source = `
    import readline from "node:readline";
    const input = readline.createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === undefined) return;
      let result;
      if (message.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
      else if (message.method === "tools/list") result = { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] };
      else if (message.method === "tools/call") result = { content: [{ type: "text", text: message.params.arguments.text }] };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    });
  `;
  const client = new StdioMcpBinding(process.execPath, ["--input-type=module", "-e", source]);
  try {
    assert.deepEqual(await client.listTools(), [
      { name: "echo", description: "Echo", inputSchema: { type: "object" } },
    ]);
    assert.deepEqual(await client.call("echo", { text: "hello" }), {
      content: [{ type: "text", text: "hello" }],
    });
  } finally {
    await client.close();
  }
});

test("Runtime Host rejects unrestricted Apps unless globally enabled", async () => {
  const host = new RuntimeHost(cli, ".nosrv/test-data");
  await assert.rejects(
    host.start({
      id: "test",
      name: "admin",
      sourcePath: ".",
      sourceKey: "test",
      routePrefix: "/apps/admin",
      env: {},
      desiredState: "running",
      desiredReplicas: 1,
      permissions: "*",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
    /allowUnrestrictedApps: true/,
  );
});

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("Timed out waiting for Runtime Host state");
}

test("Runtime Host watches Linked Apps, restarts failures, and persists logs", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-runtime-test-"));
  const source = resolve(root, "app");
  const data = resolve(root, "data");
  await mkdir(source);
  await writeFile(resolve(source, "index.html"), "<!doctype html><title>one</title>");
  const app = {
    id: "linked-test",
    name: "linked-test",
    sourcePath: source,
    sourceKey: "test",
    routePrefix: "/apps/linked-test",
    env: {},
    desiredState: "running" as const,
    desiredReplicas: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const silent = { info() {}, warn() {}, error() {} };
  const host = new RuntimeHost(cli, data, false, {}, silent);
  try {
    await host.start(app);
    const initial = host.instances.get(app.id)?.process;
    assert(initial);
    assert(initial.spawnargs.includes("--permission"));
    assert(initial.spawnargs.some((argument) => argument.startsWith("--allow-fs-read=")));
    assert(initial.spawnargs.some((argument) => argument.startsWith("--allow-fs-write=")));
    assert(!initial.spawnargs.includes("--allow-child-process"));
    assert(!initial.spawnargs.includes("--allow-worker"));
    assert(!initial.spawnargs.includes("--allow-addons"));

    await writeFile(resolve(source, "index.html"), "<!doctype html><title>two</title>");
    await waitUntil(() => {
      const current = host.instances.get(app.id)?.process;
      return Boolean(current && current !== initial);
    });
    const watched = host.instances.get(app.id)?.process;
    assert(watched);

    watched.kill("SIGKILL");
    await waitUntil(() => {
      const current = host.instances.get(app.id)?.process;
      return Boolean(current && current !== watched && host.getStatus(app.id) === "running");
    });
    assert(host.getLogs(app.id).some((line) => line.includes("Restarting after failure")));
  } finally {
    await host.stopAll();
  }

  const restored = new RuntimeHost(cli, data, false, {}, silent);
  assert(restored.getLogs(app.id).some((line) => line.includes("App instance ready")));
  await rm(root, { recursive: true, force: true });
});

test("serves the management UI through a built-in nosrv System App", async () => {
  const app = createPlatformAdminApp(resolve("apps/platform/ui"));
  const context = {
    env: {},
    secrets: {
      async get() {
        return null;
      },
    },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    platform: { name: "test" as const },
    user: null,
    waitUntil() {},
    resources: new MemoryResources(),
    tools: Object.freeze({}),
  };
  const index = await app.fetch(new Request("http://platform.test/"), context);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await index.text(), /nosrv Platform/);
  const indexBody = await (await app.fetch(new Request("http://platform.test/"), context)).text();
  assert.match(indexBody, /id="cli-help-button"/);
  assert.match(indexBody, /id="cli-help-dialog"/);
  assert.match(indexBody, /CLI guide/);
  assert.match(indexBody, /id="configure-command"/);
  assert.doesNotMatch(indexBody, /Add an App/);
  assert.match(indexBody, /href="\/_platform\/ui\/favicon\.svg"/);
  assert.equal((indexBody.match(/role="tab"/g) ?? []).length, 0);
  assert.match(indexBody, /id="user-menu"/);
  assert.match(indexBody, /id="logout-button"/);
  assert.match(indexBody, /id="platform-settings-link"/);
  assert.match(indexBody, /href="\/_platform\/ui\/settings\/"/);
  assert.match(indexBody, /id="studio-link"[^>]*>Studio<\/a>/);
  assert.match(indexBody, /aria-current="page">Platform<\/a>/);
  assert.doesNotMatch(indexBody, /<small>Operate<\/small>|<small>Build<\/small>/);
  assert.doesNotMatch(indexBody, /id="summary"/);
  assert.match(indexBody, /id="current-role"/);
  assert.doesNotMatch(indexBody, /id="access-dialog"/);
  assert.doesNotMatch(indexBody, /id="logs-dialog"/);
  assert.doesNotMatch(indexBody, /id="access-policies-dialog"/);
  assert.doesNotMatch(indexBody, /id="tools-dialog"/);
  assert.doesNotMatch(indexBody, /id="shared-settings-dialog"/);
  assert.doesNotMatch(indexBody, /data-policy-form="app_manager"/);
  assert.doesNotMatch(indexBody, /data-policy-form="admin"/);
  assert.doesNotMatch(indexBody, /data-policy-form="global_viewer"/);

  for (const path of [
    "/settings/",
    "/settings/status",
    "/settings/access",
    "/settings/tools",
    "/settings/environment",
    "/settings/audit",
  ]) {
    const settings = await app.fetch(new Request(`http://platform.test${path}`), context);
    assert.equal(settings.status, 200);
    const settingsBody = await settings.text();
    assert.match(settingsBody, /<h1>Settings<\/h1>/);
    assert.match(settingsBody, /data-settings-nav="status"/);
    assert.match(settingsBody, /data-settings-nav="access"/);
    assert.match(settingsBody, /data-settings-nav="tools"/);
    assert.match(settingsBody, /data-settings-nav="environment"/);
    assert.match(settingsBody, /data-settings-nav="audit"/);
    assert.match(settingsBody, /data-settings-page="audit"/);
    assert.match(settingsBody, /id="audit-log"/);
    assert.match(settingsBody, /id="load-more-audit"/);
    assert.match(settingsBody, /data-policy-form="app_manager"/);
    assert.match(settingsBody, /id="shared-env-form"/);
    assert.match(settingsBody, /id="platform-health"/);
    assert.match(settingsBody, /id="status-database"/);
  }

  const favicon = await app.fetch(new Request("http://platform.test/favicon.svg"), context);
  assert.equal(favicon.status, 200);
  assert.match(favicon.headers.get("content-type") ?? "", /image\/svg\+xml/);
  assert.match(await favicon.text(), /#8fd3a8/);

  const css = await app.fetch(
    new Request("http://platform.test/style.css", { method: "HEAD" }),
    context,
  );
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /text\/css/);
  assert.equal(await css.text(), "");

  const missing = await app.fetch(new Request("http://platform.test/missing.js"), context);
  assert.equal(missing.status, 404);

  const detail = await app.fetch(
    new Request("http://platform.test/apps/550e8400-e29b-41d4-a716-446655440000"),
    context,
  );
  assert.equal(detail.status, 200);
  const detailBody = await detail.text();
  assert.match(detailBody, /id="detail-content"/);
  assert.match(detailBody, /data-member-role="owner"/);
  assert.match(detailBody, /data-member-role="editor"/);
  assert.match(detailBody, /id="viewer-form"/);
  assert.match(detailBody, /id="user-menu"/);
  assert.doesNotMatch(detailBody, /id="runtime"/);
  assert.ok(detailBody.indexOf('id="overview"') < detailBody.indexOf('id="access"'));
  assert.ok(detailBody.indexOf('id="access"') < detailBody.indexOf('id="members"'));
  assert.ok(detailBody.indexOf('id="members"') < detailBody.indexOf('id="configuration"'));
  assert.ok(detailBody.indexOf('id="configuration"') < detailBody.indexOf('id="logs"'));
  assert.ok(detailBody.indexOf('id="logs"') < detailBody.indexOf('id="deployments"'));
  assert.ok(detailBody.indexOf('id="deployments"') < detailBody.indexOf('id="activity"'));
  assert.ok(detailBody.indexOf('id="activity"') < detailBody.indexOf('id="danger-zone"'));
  assert.match(detailBody, /data-app-nav="activity"/);
  assert.match(detailBody, /id="app-audit-log"/);
  assert.match(detailBody, /id="load-more-app-audit"/);

  const detailScript = await app.fetch(new Request("http://platform.test/app-detail.js"), context);
  assert.equal(detailScript.status, 200);
  const detailScriptBody = await detailScript.text();
  assert.match(detailScriptBody, /refreshVersions/);
  assert.match(detailScriptBody, /audit-logs/);
  assert.match(detailScriptBody, /refreshAudit/);

  const commonScript = await app.fetch(new Request("http://platform.test/common.js"), context);
  assert.equal(commonScript.status, 200);
  const commonScriptBody = await commonScript.text();
  assert.match(commonScriptBody, /export function createApi/);
  assert.match(commonScriptBody, /favicon\.ico.*favicon\.svg.*favicon\.png/);

  const script = await app.fetch(new Request("http://platform.test/app.js"), context);
  const scriptBody = await script.text();
  assert.doesNotMatch(scriptBody, /sessionStorage|localStorage/);
  assert.match(scriptBody, /app\.meta\?\.description/);
  assert.match(scriptBody, /renderAppIcon\(appIcon/);
  assert.match(scriptBody, /className = "app-name-link"/);
  assert.match(scriptBody, /appIcon\.href = appUrl/);
  assert.doesNotMatch(scriptBody, /app\.activeDigest/);
  assert.match(scriptBody, /new URLSearchParams\(window\.location\.search\)/);
  assert.match(scriptBody, /window\.location\.replace\(returnTo\)/);
  assert.doesNotMatch(scriptBody, /function selectPolicyTab/);
  assert.match(scriptBody, /Continue with \$\{providerName\}/);
  assert.match(scriptBody, /Owned by you/);
  assert.match(scriptBody, /Editable by you/);
  assert.match(scriptBody, /Available to you/);
  assert.match(scriptBody, /_platform\/ui\/apps/);

  const settingsScript = await app.fetch(new Request("http://platform.test/settings.js"), context);
  assert.equal(settingsScript.status, 200);
  const settingsScriptBody = await settingsScript.text();
  assert.match(settingsScriptBody, /access-policies/);
  assert.match(settingsScriptBody, /example\.com/);
  assert.match(settingsScriptBody, /user@example\.com/);
  assert.match(settingsScriptBody, /refreshEnvironment/);
  assert.match(settingsScriptBody, /refreshTools/);
  assert.match(settingsScriptBody, /refreshStatus/);
  assert.match(settingsScriptBody, /api\("\/health"\)/);
  assert.match(settingsScriptBody, /audit-logs/);
  assert.match(settingsScriptBody, /load-more-audit/);

  const style = await app.fetch(new Request("http://platform.test/style.css"), context);
  assert.match(await style.text(), /\[hidden\]\s*\{\s*display: none !important;/);
});

test("routes the Control Plane as a nosrv System App", async () => {
  const promotions: unknown[][] = [];
  const audits: Array<{ action: string; resourceId: string; appId?: string; metadata?: unknown }> =
    [];
  const auditQueries: unknown[] = [];
  const app = createPlatformControlApp({
    authMode: "local",
    authorized: (request) =>
      ["Bearer test", "Bearer viewer"].includes(request.headers.get("authorization") ?? ""),
    managementSession: async (request) => ({
      authenticated: request.headers.get("authorization") === "Bearer test",
    }),
    userSession: () => ({ authenticated: false }),
    authorizeAdmin: (request) => request.headers.get("authorization") === "Bearer test",
    authorizeCreate: (request) => request.headers.get("authorization") === "Bearer test",
    authorizeApp: (request) => request.headers.get("authorization") === "Bearer test",
    authorizeDeployment: (request) => request.headers.get("authorization") === "Bearer test",
    ui: { fetch: (request) => new Response(new URL(request.url).pathname) },
    health: async () => {},
    platformInfo: () => ({ linkedApps: true }),
    listTools: async () => [
      {
        name: "slack",
        available: true,
        tools: [{ name: "search_messages", inputSchema: { type: "object" } }],
      },
    ],
    callTool: async (group, tool, arguments_) => ({ group, tool, arguments_ }),
    listAppsFor: () => [{ name: "hello" }],
    appInfo: async (id) => (id === "hello" ? { name: "hello", versionCount: 2 } : undefined),
    createApp: async (input) => input,
    upload: async () => ({ app: {}, version: {} }),
    deleteApp: async () => true,
    logs: () => ["one", "two", "three"],
    action: async () => ({}),
    scale: async (_id, replicas) => ({ replicas }),
    runSchedule: async () => undefined,
    versions: async () => [],
    activate: async () => ({}),
    promoteApp: async (...input) => {
      promotions.push(input);
      return { id: "production", name: "pong", routePrefix: "/apps/pong" };
    },
    listSecrets: async () => [],
    setSecret: async () => [],
    deleteSecret: async () => true,
    sharedConfiguration: async () => ({ environment: [], secrets: [] }),
    setSharedEnvironment: async () => ({}),
    deleteSharedEnvironment: async () => true,
    setSharedSecret: async () => ({}),
    deleteSharedSecret: async () => true,
    recordAudit: async (_request, event) => {
      audits.push(event);
    },
    auditLogs: async (options) => {
      auditQueries.push(options);
      return { entries: [], nextCursor: "next-page" };
    },
  });
  const context = {
    env: {},
    secrets: {
      async get() {
        return null;
      },
    },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    platform: { name: "test" as const },
    user: null,
    waitUntil() {},
    resources: new MemoryResources(),
    tools: Object.freeze({}),
  };
  const unauthorizedDeployment = await app.fetch(
    new Request("http://platform.test/_platform/deployments/upload", {
      method: "POST",
    }),
    context,
  );
  assert.equal(unauthorizedDeployment.status, 401);

  const deployment = await app.fetch(
    new Request("http://platform.test/_platform/deployments/upload", {
      method: "POST",
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(deployment.status, 201);
  assert.deepEqual(audits[0], {
    action: "deployment.upload",
    resourceType: "version",
    resourceId: "unknown",
    appId: "unknown",
  });

  const globalAudit = await app.fetch(
    new Request("http://platform.test/_platform/audit-logs?limit=25&cursor=cursor-one", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(globalAudit.status, 200);
  assert.deepEqual(await globalAudit.json(), { entries: [], nextCursor: "next-page" });
  assert.deepEqual(auditQueries[0], { cursor: "cursor-one", limit: 25 });
  const forbiddenAudit = await app.fetch(
    new Request("http://platform.test/_platform/audit-logs", {
      headers: { authorization: "Bearer viewer" },
    }),
    context,
  );
  assert.equal(forbiddenAudit.status, 403);
  const invalidAudit = await app.fetch(
    new Request("http://platform.test/_platform/audit-logs?limit=101", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(invalidAudit.status, 400);
  assert.equal(auditQueries.length, 1);
  const privateAppAudit = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello/audit-logs", {
      headers: { authorization: "Bearer viewer" },
    }),
    context,
  );
  assert.equal(privateAppAudit.status, 404);
  const appAudit = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello/audit-logs", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(appAudit.status, 200);
  assert.deepEqual(auditQueries[1], { cursor: undefined, limit: undefined, appId: "hello" });

  const health = await app.fetch(new Request("http://platform.test/_platform/health"), context);
  assert.deepEqual(await health.json(), { ok: true });

  const authConfig = await app.fetch(
    new Request("http://platform.test/_platform/auth/config"),
    context,
  );
  assert.deepEqual(await authConfig.json(), {
    mode: "local",
    oidc: false,
    cliLogin: false,
    setupRequired: false,
  });

  const oidcCallback = await app.fetch(
    new Request("http://platform.test/_platform/auth/oidc/callback"),
    context,
  );
  assert.equal(oidcCallback.status, 404);

  const root = await app.fetch(new Request("http://platform.test/"), context);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/_platform/ui/");

  const unauthorized = await app.fetch(new Request("http://platform.test/_platform/apps"), context);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("www-authenticate"), "Bearer");

  const apps = await app.fetch(
    new Request("http://platform.test/_platform/apps", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.deepEqual(await apps.json(), { apps: [{ name: "hello" }] });

  const tools = await app.fetch(
    new Request("http://platform.test/_platform/tools", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.deepEqual(await tools.json(), {
    tools: [
      {
        name: "slack",
        available: true,
        tools: [{ name: "search_messages", inputSchema: { type: "object" } }],
      },
    ],
  });

  const toolCall = await app.fetch(
    new Request("http://platform.test/_platform/tools/slack/search_messages/call", {
      method: "POST",
      headers: {
        authorization: "Bearer test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ arguments: { query: "report" } }),
    }),
    context,
  );
  assert.deepEqual(await toolCall.json(), {
    group: "slack",
    tool: "search_messages",
    arguments_: { query: "report" },
  });

  const localAccessPolicies = await app.fetch(
    new Request("http://platform.test/_platform/access-policies", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(localAccessPolicies.status, 404);
  assert.deepEqual(await localAccessPolicies.json(), {
    error: "Access policies require OIDC",
  });

  const appInfo = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.deepEqual(await appInfo.json(), {
    app: { name: "hello", versionCount: 2 },
    capabilities: { manage: true, members: true, delete: true },
    authMode: "local",
  });

  const logs = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello/logs?limit=2", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.deepEqual(await logs.json(), { logs: ["two", "three"], truncated: true });

  const invalidLogs = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello/logs?limit=0", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(invalidLogs.status, 400);

  const scaled = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello/scale", {
      method: "PUT",
      headers: { authorization: "Bearer test", "content-type": "application/json" },
      body: JSON.stringify({ replicas: 3 }),
    }),
    context,
  );
  assert.deepEqual(await scaled.json(), { app: { replicas: 3 } });
  assert.deepEqual(audits.at(-1), {
    action: "app.scale",
    resourceType: "app",
    resourceId: "hello",
    appId: "hello",
    metadata: { replicas: 3 },
  });

  const secretSentinel = "super-secret-audit-sentinel";
  const secret = await app.fetch(
    new Request("http://platform.test/_platform/apps/hello/secrets/API_TOKEN", {
      method: "PUT",
      headers: { authorization: "Bearer test", "content-type": "application/json" },
      body: JSON.stringify({ value: secretSentinel }),
    }),
    context,
  );
  assert.equal(secret.status, 200);
  assert.deepEqual(audits.at(-1), {
    action: "app_secret.set",
    resourceType: "app_secret",
    resourceId: "API_TOKEN",
    appId: "hello",
  });
  assert.doesNotMatch(JSON.stringify(audits), new RegExp(secretSentinel));

  const redeployed = await app.fetch(
    new Request("http://platform.test/_platform/apps/preview/promote", {
      method: "POST",
      headers: { authorization: "Bearer test", "content-type": "application/json" },
      body: JSON.stringify({
        targetAppId: "production",
      }),
    }),
    context,
  );
  assert.equal(redeployed.status, 200);
  assert.deepEqual(await redeployed.json(), {
    app: { id: "production", name: "pong", routePrefix: "/apps/pong" },
  });
  assert.deepEqual(promotions, [["preview", "production"]]);

  const info = await app.fetch(
    new Request("http://platform.test/_platform/info", {
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.deepEqual(await info.json(), { platform: { linkedApps: true } });

  const ui = await app.fetch(new Request("http://platform.test/_platform/ui/style.css"), context);
  assert.equal(await ui.text(), "/style.css");
  const uiIndex = await app.fetch(new Request("http://platform.test/_platform/ui/"), context);
  assert.equal(uiIndex.status, 200);
  assert.equal(await uiIndex.text(), "/");

  const removedLogin = await app.fetch(
    new Request("http://platform.test/_platform/session", {
      method: "POST",
      headers: { authorization: "Bearer test" },
    }),
    context,
  );
  assert.equal(removedLogin.status, 405);
});

test("Platform management requires local authentication by default", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-session-test-"));
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    assert.equal(
      await Reflect.apply(Reflect.get(platform, "canDeploy"), platform, [
        new Request(`${origin}/_platform/deployments/upload`, {
          method: "POST",
        }),
      ]),
      false,
    );
    assert.equal((await fetch(`${origin}/_platform/apps`)).status, 401);
    assert.equal((await fetch(`${origin}/_platform/info`)).status, 401);
    assert.equal((await fetch(`${origin}/_platform/session`, { method: "POST" })).status, 401);
    const session = await fetch(`${origin}/_platform/session`);
    assert.deepEqual(await session.json(), {
      authenticated: false,
    });
    const action = await fetch(`${origin}/_platform/apps/missing/restart`, {
      method: "POST",
    });
    assert.equal(action.status, 401);
  } finally {
    await platform.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("none authentication permits anonymous Platform management", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-none-auth-test-"));
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    auth: { mode: "none" },
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${origin}/_platform/apps`)).status, 200);
    assert.equal((await fetch(`${origin}/_platform/info`)).status, 200);
    assert.deepEqual(await (await fetch(`${origin}/_platform/session`)).json(), {
      authenticated: true,
      role: "admin",
      user: {
        id: "platform-anonymous-admin",
        email: "anonymous@localhost",
        name: "Anonymous administrator",
      },
    });
    assert.deepEqual(await (await fetch(`${origin}/_platform/auth/config`)).json(), {
      mode: "none",
      oidc: false,
      cliLogin: false,
      setupRequired: false,
    });
    assert.equal((await fetch(`${origin}/_platform/auth/local`, { method: "POST" })).status, 404);
  } finally {
    await platform.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Platform exposes filtered logical tools without connection details", async () => {
  let listCalls = 0;
  const mcp = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (message.method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    if (message.method === "tools/list") listCalls += 1;
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize"
            ? {}
            : message.method === "tools/call"
              ? { content: [{ type: "text", text: JSON.stringify(message.params) }] }
              : {
                  tools: [
                    { name: "search_messages", inputSchema: { type: "object" } },
                    { name: "send_message", inputSchema: { type: "object" } },
                    { name: "delete_message", inputSchema: { type: "object" } },
                  ],
                },
      }),
    );
  });
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  const mcpAddress = mcp.address();
  assert(mcpAddress && typeof mcpAddress === "object");
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-tools-test-"));
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    auth: { mode: "none" },
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    tools: {
      slack: {
        url: `http://127.0.0.1:${mcpAddress.port}`,
        allowedTools: ["search_messages", "send_message", "delete_message"],
        deniedTools: ["delete_message"],
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const response = await fetch(`http://127.0.0.1:${address.port}/_platform/tools`);
    assert.deepEqual(await response.json(), {
      tools: [
        {
          name: "slack",
          available: true,
          tools: [
            { name: "search_messages", inputSchema: { type: "object" } },
            { name: "send_message", inputSchema: { type: "object" } },
          ],
        },
      ],
    });
    const cachedResponse = await fetch(`http://127.0.0.1:${address.port}/_platform/tools`);
    assert.equal(cachedResponse.status, 200);
    assert.equal(listCalls, 1);
    const called = await fetch(
      `http://127.0.0.1:${address.port}/_platform/tools/slack/search_messages/call`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ arguments: { query: "report" } }),
      },
    );
    assert.equal(called.status, 200);
    assert.deepEqual(await called.json(), {
      content: [
        {
          type: "text",
          text: JSON.stringify({ name: "search_messages", arguments: { query: "report" } }),
        },
      ],
    });
    const blocked = await fetch(
      `http://127.0.0.1:${address.port}/_platform/tools/slack/delete_message/call`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ arguments: {} }),
      },
    );
    assert.equal(blocked.status, 400);
  } finally {
    await platform.close();
    await new Promise<void>((resolve, reject) =>
      mcp.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test("Platform isolates an App whose Artifact cannot be loaded", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-invalid-artifact-test-"));
  const databasePath = resolve(root, "platform.sqlite");
  const options = {
    hostname: "127.0.0.1",
    port: 0,
    auth: { mode: "none" } as const,
    databasePath,
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    logger: { info() {}, warn() {}, error() {} },
  };
  const setup = new PlatformServer(options);
  try {
    await setup.start();
    const appId = "invalid-artifact-app";
    const versionId = "invalid-artifact-version";
    await setup.store.createApp({
      id: appId,
      name: "invalid-artifact",
      source_key: "missing-artifact.tgz",
      route_prefix: "/apps/invalid-artifact",
      env: "{}",
      desired_state: "running",
      desired_replicas: 1,
    });
    await setup.store.saveVersion({
      id: versionId,
      app_id: appId,
      digest: `sha256:${"0".repeat(64)}`,
      artifact_key: "missing-artifact.tgz",
    });
    await setup.store.updateApp(appId, { active_version_id: versionId });
  } finally {
    await setup.close();
  }

  const platform = new PlatformServer(options);
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    const listed = await fetch(`${origin}/_platform/apps`);
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as {
      apps: Array<{ id: string; status: string; loadError?: string }>;
    };
    const app = body.apps.find((candidate) => candidate.id === "invalid-artifact-app");
    assert.equal(app?.status, "failed");
    assert.match(app?.loadError ?? "", /Artifact object is missing/);

    const response = await fetch(`${origin}/apps/invalid-artifact/`);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /App is unavailable/);
  } finally {
    await platform.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Studio distinguishes authentication from insufficient access", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-studio-access-test-"));
  const studio = createServer((_request, response) => response.end("Studio"));
  await new Promise<void>((resolve) => studio.listen(0, "127.0.0.1", resolve));
  const studioAddress = studio.address();
  if (!studioAddress || typeof studioAddress === "string") assert.fail("Studio did not start");
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    auth: { mode: "local" },
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    studioUrl: `http://127.0.0.1:${studioAddress.port}`,
    studioToken: "test-studio-token",
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    const rawSession = "user-session";
    await platform.store.createSession(
      createHash("sha256").update(rawSession).digest("base64url"),
      {
        id: "user@example.com",
        issuer: "https://identity.example.com",
        subject: "user-1",
        email: "user@example.com",
        name: "Platform User",
        thumbnail: null,
      },
      new Date(Date.now() + 60_000),
    );

    const unauthenticated = await fetch(`${origin}/_platform/studio/`, {
      headers: { accept: "text/html" },
      redirect: "manual",
    });
    assert.equal(unauthenticated.status, 302);
    assert.match(unauthenticated.headers.get("location") ?? "", /^\/_platform\/auth\?/);

    const forbidden = await fetch(`${origin}/_platform/studio/`, {
      headers: { accept: "text/html", cookie: `nosrv_user_session=${rawSession}` },
      redirect: "manual",
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.get("location"), null);
    assert.match(await forbidden.text(), /does not have Studio access/);
  } finally {
    await platform.close();
    await new Promise<void>((resolve, reject) =>
      studio.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test("local authentication creates an administrator session", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-local-auth-test-"));
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    auth: { mode: "local" },
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    const configBefore = await fetch(`${origin}/_platform/auth/config`);
    assert.equal((await configBefore.json()).setupRequired, true);

    const emptyPassword = await fetch(`${origin}/_platform/auth/local/setup`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin",
        password: "",
        passwordConfirmation: "",
      }),
    });
    assert.equal(emptyPassword.status, 400);

    const setup = await fetch(`${origin}/_platform/auth/local/setup`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin",
        password: "x",
        passwordConfirmation: "x",
      }),
    });
    assert.equal(setup.status, 201);
    assert.equal((await setup.json()).role, "admin");
    assert.equal(
      (await (await fetch(`${origin}/_platform/auth/config`)).json()).setupRequired,
      false,
    );

    const rejected = await fetch(`${origin}/_platform/auth/local`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "wrong" }),
    });
    assert.equal(rejected.status, 401);

    const login = await fetch(`${origin}/_platform/auth/local`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "x" }),
    });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).role, "admin");
    const cookie = login.headers.get("set-cookie");
    assert(cookie);
    const session = await fetch(`${origin}/_platform/session`, { headers: { cookie } });
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), {
      authenticated: true,
      role: "admin",
      user: {
        id: createHash("sha256").update("local\u0000admin").digest("base64url"),
        email: "admin",
        name: "admin",
      },
    });
  } finally {
    await platform.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("App managers can create and manage only their owned Apps", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-app-manager-test-"));
  const source = resolve(root, "owned-app");
  await mkdir(source, { recursive: true });
  await writeFile(resolve(source, "package.json"), '{"type":"module"}\n');
  await writeFile(
    resolve(source, "app.ts"),
    'import { defineApp } from "@nosrv/core"; export default defineApp({ fetch(){ return new Response("ok") } });\n',
  );
  await writeFile(resolve(source, "nosrv.yaml"), "name: owned\napp: ./app.ts\n");
  const linkedSource = async (name: string): Promise<string> => {
    const directoryName = `${name}-source`;
    const directory = resolve(root, directoryName);
    await cp(source, directory, { recursive: true });
    await writeFile(resolve(directory, "nosrv.yaml"), `name: ${name}\napp: ./app.ts\n`);
    return directoryName;
  };
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    auth: {
      mode: "oidc",
      issuer: "https://issuer.example",
      clientId: "test-client",
      redirectUri: "http://127.0.0.1/_platform/auth/oidc/callback",
      adminEmails: ["admin@example.com", "admin2@example.com"],
    },
    appsRoot: root,
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    const owner = {
      id: "owner-principal",
      issuer: "https://issuer.example",
      subject: "owner",
      email: "owner@example.com",
      name: null,
      thumbnail: null,
    };
    const other = {
      id: "other-principal",
      issuer: "https://issuer.example",
      subject: "other",
      email: "other@example.com",
      name: null,
      thumbnail: null,
    };
    const reader = {
      id: "reader-principal",
      issuer: "https://issuer.example",
      subject: "reader",
      email: "reader@example.com",
      name: null,
      thumbnail: null,
    };
    const tokenHash = (value: string) => createHash("sha256").update(value).digest("base64url");
    await platform.store.createAccessToken(
      tokenHash("admin-token"),
      {
        id: "admin-principal",
        issuer: "https://issuer.example",
        subject: "admin",
        email: "admin@example.com",
        name: null,
        thumbnail: null,
      },
      "test",
      new Date(Date.now() + 60_000),
    );
    await platform.store.createAccessToken(
      tokenHash("owner-token"),
      owner,
      "test",
      new Date(Date.now() + 60_000),
    );
    await platform.store.createAccessToken(
      tokenHash("reader-token"),
      reader,
      "test",
      new Date(Date.now() + 60_000),
    );
    await platform.store.createAccessToken(
      tokenHash("other-token"),
      other,
      "test",
      new Date(Date.now() + 60_000),
    );
    const policyUser = {
      id: "policy-principal",
      issuer: "https://issuer.example",
      subject: "policy-user",
      email: "policy@example.com",
      name: null,
      thumbnail: null,
    };
    await platform.store.createAccessToken(
      tokenHash("policy-token"),
      policyUser,
      "test",
      new Date(Date.now() + 60_000),
    );
    const canDeploy = (token?: string) =>
      Reflect.apply(Reflect.get(platform, "canDeploy"), platform, [
        new Request(`${origin}/_platform/deployments/upload`, {
          method: "POST",
          headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        }),
      ]) as Promise<boolean>;
    assert.equal(await canDeploy(), false);
    assert.equal(await canDeploy("policy-token"), false);
    assert.equal(await canDeploy("admin-token"), true);
    await platform.store.addPolicy("app_manager", "email", owner.email, "allow", "test");
    await platform.store.addPolicy("app_manager", "email", other.email, "allow", "test");
    const created = await fetch(`${origin}/_platform/apps`, {
      method: "POST",
      headers: { authorization: "Bearer owner-token", "content-type": "application/json" },
      body: JSON.stringify({ path: "owned-app" }),
    });
    const createdBody = await created.text();
    assert.equal(created.status, 201, createdBody);
    const app = JSON.parse(createdBody).app;
    assert.equal(await platform.store.appMembership(app.id, owner.id), "owner");
    assert.equal((await fetch(`${origin}/apps/owned/`)).status, 401);
    assert.equal(
      (
        await fetch(`${origin}/apps/owned/`, {
          headers: { authorization: "Bearer reader-token" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${origin}/apps/owned/`, {
          headers: { authorization: "Bearer owner-token" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${origin}/apps/owned/`, {
          headers: { authorization: "Bearer admin-token" },
        })
      ).status,
      200,
    );
    const adminSource = await linkedSource("admin-owned");
    const adminCreated = await fetch(`${origin}/_platform/apps`, {
      method: "POST",
      headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
      body: JSON.stringify({ path: adminSource }),
    });
    const adminCreatedBody = await adminCreated.text();
    assert.equal(adminCreated.status, 201, adminCreatedBody);
    const adminApp = JSON.parse(adminCreatedBody).app;
    assert.deepEqual(
      (await platform.store.appOwners(adminApp.id)).map((entry) => entry.email),
      ["admin@example.com"],
    );
    const ownedInfo = await fetch(`${origin}/_platform/apps/${app.id}`, {
      headers: { authorization: "Bearer owner-token" },
    });
    assert.equal(ownedInfo.status, 200);
    assert.deepEqual(
      (await ownedInfo.json()).app.owners.map((entry: { email: string }) => entry.email),
      ["owner@example.com"],
    );
    const ownerList = await fetch(`${origin}/_platform/apps`, {
      headers: { authorization: "Bearer owner-token" },
    });
    assert.deepEqual(
      (await ownerList.json()).apps.map((entry: { name: string }) => entry.name),
      ["owned"],
    );
    const otherList = await fetch(`${origin}/_platform/apps`, {
      headers: { authorization: "Bearer other-token" },
    });
    assert.deepEqual((await otherList.json()).apps, []);
    assert.equal(
      (
        await fetch(`${origin}/_platform/shared`, {
          headers: { authorization: "Bearer owner-token" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${origin}/_platform/apps/${app.id}`, {
          method: "DELETE",
          headers: { authorization: "Bearer other-token" },
        })
      ).status,
      404,
    );
    const initialAccess = await fetch(`${origin}/_platform/apps/${app.id}/access`, {
      headers: { authorization: "Bearer owner-token" },
    });
    assert.equal(initialAccess.status, 200);
    assert.equal((await initialAccess.json()).visibility, "private");
    const access = await fetch(`${origin}/_platform/apps/${app.id}/access`, {
      method: "POST",
      headers: { authorization: "Bearer owner-token", "content-type": "application/json" },
      body: JSON.stringify({ kind: "email", value: " Reader@Example.com " }),
    });
    const accessBody = await access.text();
    assert.equal(access.status, 201, accessBody);
    assert.equal(JSON.parse(accessBody).rules[0].value, "reader@example.com");
    const viewerApps = await fetch(`${origin}/_platform/apps`, {
      headers: { authorization: "Bearer reader-token" },
    });
    const viewerAppsBody = await viewerApps.text();
    assert.equal(viewerApps.status, 200, viewerAppsBody);
    assert.deepEqual(
      JSON.parse(viewerAppsBody).apps.map(
        (entry: { id: string; manageable: boolean; accessRole: string }) => [
          entry.id,
          entry.manageable,
          entry.accessRole,
        ],
      ),
      [[app.id, false, "viewer"]],
    );
    const member = await fetch(`${origin}/_platform/apps/${app.id}/members`, {
      method: "POST",
      headers: { authorization: "Bearer owner-token", "content-type": "application/json" },
      body: JSON.stringify({ email: reader.email, role: "editor" }),
    });
    const memberBody = await member.text();
    assert.equal(member.status, 201, memberBody);
    assert.deepEqual(
      JSON.parse(memberBody).members.map((entry: { user: { email: string }; role: string }) => [
        entry.user.email,
        entry.role,
      ]),
      [
        [owner.email, "owner"],
        [reader.email, "editor"],
      ],
    );
    const editorApps = await fetch(`${origin}/_platform/apps`, {
      headers: { authorization: "Bearer reader-token" },
    });
    const editorAppsBody = await editorApps.text();
    assert.equal(editorApps.status, 200, editorAppsBody);
    assert.deepEqual(
      JSON.parse(editorAppsBody).apps.map((entry: { id: string; accessRole: string }) => [
        entry.id,
        entry.accessRole,
      ]),
      [[app.id, "editor"]],
    );
    const canDeployName = (token: string, name: string) =>
      Reflect.apply(Reflect.get(platform, "canDeployName"), platform, [
        new Request(`${origin}/_platform/deployments/upload`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
        name,
        false,
      ]) as Promise<boolean>;
    assert.equal(await canDeploy("owner-token"), true);
    assert.equal(await canDeployName("owner-token", app.name), true);
    assert.equal(await canDeploy("reader-token"), false);
    assert.equal(await canDeployName("reader-token", app.name), true);
    assert.equal(await canDeploy("other-token"), true);
    assert.equal(await canDeployName("other-token", app.name), false);
    assert.equal(await canDeployName("admin-token", app.name), true);
    assert.equal(await canDeployName("owner-token", "new-cli-app"), true);
    assert.equal(await canDeployName("reader-token", "new-cli-app"), false);
    assert.equal(
      (
        await fetch(`${origin}/_platform/apps/${app.id}/members`, {
          method: "POST",
          headers: { authorization: "Bearer reader-token", "content-type": "application/json" },
          body: JSON.stringify({ email: other.email, role: "owner" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${origin}/apps/owned/`, {
          headers: { authorization: "Bearer reader-token" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${origin}/apps/owned/`, {
          headers: { authorization: "Bearer other-token" },
        })
      ).status,
      403,
    );
    const published = await fetch(`${origin}/_platform/apps/${app.id}/access/visibility`, {
      method: "PUT",
      headers: { authorization: "Bearer owner-token", "content-type": "application/json" },
      body: JSON.stringify({ visibility: "published" }),
    });
    assert.equal(published.status, 200, await published.text());
    assert.equal(
      (
        await fetch(`${origin}/apps/owned/`, {
          headers: { authorization: "Bearer other-token" },
        })
      ).status,
      200,
    );
    const restricted = await fetch(`${origin}/_platform/apps/${app.id}/access/visibility`, {
      method: "PUT",
      headers: { authorization: "Bearer owner-token", "content-type": "application/json" },
      body: JSON.stringify({ visibility: "restricted" }),
    });
    assert.equal(restricted.status, 200, await restricted.text());
    const policyCreate = async (name: string) => {
      const path = await linkedSource(name);
      return fetch(`${origin}/_platform/apps`, {
        method: "POST",
        headers: { authorization: "Bearer policy-token", "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
    };
    assert.equal((await policyCreate("open-policy-owned")).status, 401);
    const allowedPolicy = await fetch(`${origin}/_platform/access-policies`, {
      method: "POST",
      headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
      body: JSON.stringify({
        scope: "app_manager",
        kind: "email",
        value: "Policy@Example.com, second@example.com\npolicy@example.com",
        effect: "allow",
      }),
    });
    assert.equal(allowedPolicy.status, 201, await allowedPolicy.text());
    const allowedRules = (await platform.store.listPolicies("app_manager"))
      .filter(
        (rule) =>
          rule.effect === "allow" &&
          rule.kind === "email" &&
          ["policy@example.com", "second@example.com"].includes(rule.value),
      )
      .map((rule) => rule.value)
      .sort();
    assert.deepEqual(allowedRules, ["policy@example.com", "second@example.com"]);
    assert.equal(await canDeploy("policy-token"), true);
    assert.equal((await policyCreate("allowed-policy-owned")).status, 201);
    const deniedPolicy = await fetch(`${origin}/_platform/access-policies`, {
      method: "POST",
      headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
      body: JSON.stringify({
        scope: "app_manager",
        kind: "email",
        value: policyUser.email,
        effect: "deny",
      }),
    });
    assert.equal(deniedPolicy.status, 201, await deniedPolicy.text());
    assert.equal(await canDeploy("policy-token"), false);
    assert.equal((await policyCreate("denied-policy-owned")).status, 403);
    await platform.store.addPolicy("app_manager", "email", owner.email, "deny", "test");
    assert.equal(await canDeploy("owner-token"), false);
    assert.equal(await canDeployName("owner-token", app.name), true);
  } finally {
    await platform.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Platform stores encrypted App secrets and injects only names and values into that App", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-app-secret-test-"));
  const source = resolve(root, "secret-app");
  await mkdir(resolve(source, "src"), { recursive: true });
  await writeFile(resolve(source, "package.json"), '{"type":"module"}\n');
  await writeFile(
    resolve(source, "nosrv.yaml"),
    'name: secret-app\napp: ./src/app.ts\ntimezone: Asia/Tokyo\nschedules:\n  - name: dinner\n    cron: "10 12 * * *"\n',
  );
  await writeFile(
    resolve(source, "src/app.ts"),
    `import { defineApp } from "@nosrv/core";
export default defineApp({
  async fetch(_request, ctx) {
    return Response.json({
      secret: await ctx.secrets.get("DINNER_TOKEN"),
      sharedSecret: await ctx.secrets.get("SHARED_ONLY"),
      sharedEnvironment: ctx.env.SHARED_REGION,
      overriddenEnvironment: ctx.env.APP_OVERRIDE,
      leakedTransport: Object.hasOwn(ctx.env, "NOSRV_APP_SECRETS_JSON"),
      scheduledRuns: await ctx.kv.get("scheduled-runs"),
    });
  },
  async scheduled(event, ctx) {
    await ctx.kv.set("scheduled-runs", JSON.stringify(event));
  },
  requires: { kv: true },
});
`,
  );
  const platform = new PlatformServer({
    hostname: "127.0.0.1",
    port: 0,
    secretsMasterKey: Buffer.alloc(32, 9),
    appsRoot: root,
    databasePath: resolve(root, "platform.sqlite"),
    dataRoot: resolve(root, "apps"),
    artifactStorage: new FilesystemObjectStorage(resolve(root, "artifacts")),
    artifactCacheRoot: resolve(root, "artifact-cache"),
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const address = await platform.start();
    const origin = `http://127.0.0.1:${address.port}`;
    await platform.store.createAccessToken(
      createHash("sha256").update("admin-token").digest("base64url"),
      {
        id: "local-admin",
        issuer: "local",
        subject: "admin",
        email: "admin",
        name: "admin",
        thumbnail: null,
      },
      "test",
      new Date(Date.now() + 60_000),
    );
    const headers = {
      authorization: "Bearer admin-token",
      "content-type": "application/json",
    };
    await fetch(`${origin}/_platform/shared/environment/SHARED_REGION`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: "global-region" }),
    });
    await fetch(`${origin}/_platform/shared/environment/APP_OVERRIDE`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: "global-value" }),
    });
    await fetch(`${origin}/_platform/shared/secrets/DINNER_TOKEN`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: "global-dinner-value" }),
    });
    await fetch(`${origin}/_platform/shared/secrets/SHARED_ONLY`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: "global-only-value" }),
    });
    const linked = await fetch(`${origin}/_platform/apps`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path: "secret-app",
        env: { APP_OVERRIDE: "app-value" },
      }),
    });
    const linkedBody = await linked.text();
    assert.equal(linked.status, 201, linkedBody);
    const { app } = JSON.parse(linkedBody) as { app: { id: string } };

    const saved = await fetch(`${origin}/_platform/apps/${app.id}/secrets/DINNER_TOKEN`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: "sensitive-dinner-value" }),
    });
    const savedBody = await saved.text();
    assert.equal(saved.status, 200, savedBody);
    assert.doesNotMatch(savedBody, /sensitive-dinner-value/);
    assert.match(savedBody, /DINNER_TOKEN/);

    const shared = await fetch(`${origin}/_platform/shared`, { headers });
    const sharedBody = await shared.text();
    assert.equal(shared.status, 200, sharedBody);
    assert.doesNotMatch(sharedBody, /global-dinner-value|global-only-value/);
    assert.deepEqual(
      JSON.parse(sharedBody).secrets.map((secret: { name: string }) => secret.name),
      ["DINNER_TOKEN", "SHARED_ONLY"],
    );

    const info = await fetch(`${origin}/_platform/apps/${app.id}`, { headers });
    const infoBody = await info.text();
    assert.equal(info.status, 200, infoBody);
    assert.doesNotMatch(infoBody, /sensitive-dinner-value/);
    const details = JSON.parse(infoBody).app;
    assert.deepEqual(
      details.secrets.map((secret: { name: string }) => secret.name),
      ["DINNER_TOKEN"],
    );
    assert.deepEqual(details.configuration.schedules, [{ name: "dinner", cron: "10 12 * * *" }]);
    assert.equal(details.configuration.timezone, "Asia/Tokyo");
    assert.equal(details.configuration.permissions, undefined);
    assert.equal(details.versionCount, 0);
    assert.equal(details.status, "running");

    const manual = await fetch(`${origin}/_platform/apps/${app.id}/schedules/dinner/run`, {
      method: "POST",
      headers,
    });
    const manualBody = await manual.text();
    assert.equal(manual.status, 200, manualBody);
    const manualSchedule = JSON.parse(manualBody).schedule;
    assert.equal(manualSchedule.name, "dinner");
    assert.equal(manualSchedule.cron, "10 12 * * *");
    assert.equal(manualSchedule.trigger, "manual");
    assert.equal(manualSchedule.status, "completed");

    const scheduledResponse = await fetch(`${origin}/apps/secret-app/`, {
      headers: { authorization: "Bearer admin-token" },
    });
    assert.equal(scheduledResponse.status, 200);
    assert.deepEqual(JSON.parse((await scheduledResponse.json()).scheduledRuns), {
      name: "dinner",
      cron: "10 12 * * *",
      scheduledTime: manualSchedule.scheduledTime,
      trigger: "manual",
    });

    const missingSchedule = await fetch(
      `${origin}/_platform/apps/${app.id}/schedules/missing/run`,
      { method: "POST", headers },
    );
    assert.equal(missingSchedule.status, 404);

    const rows = await platform.store.listAppSecrets<{ name: string; encrypted_value: string }>(
      app.id,
    );
    assert.equal(rows.length, 1);
    assert.doesNotMatch(rows[0].encrypted_value, /sensitive-dinner-value/);
    const sharedRows = await platform.store.listSharedSecrets<{
      name: string;
      encrypted_value: string;
    }>();
    assert.equal(sharedRows.length, 2);
    assert.doesNotMatch(
      sharedRows.find((row) => row.name === "SHARED_ONLY")!.encrypted_value,
      /global-only-value/,
    );

    const appResponse = await fetch(`${origin}/apps/secret-app/`, {
      headers: { authorization: "Bearer admin-token" },
    });
    assert.deepEqual(await appResponse.json(), {
      secret: "sensitive-dinner-value",
      sharedSecret: "global-only-value",
      sharedEnvironment: "global-region",
      overriddenEnvironment: "app-value",
      leakedTransport: false,
      scheduledRuns: JSON.stringify({
        name: "dinner",
        cron: "10 12 * * *",
        scheduledTime: manualSchedule.scheduledTime,
        trigger: "manual",
      }),
    });

    const deleted = await fetch(`${origin}/_platform/apps/${app.id}/secrets/DINNER_TOKEN`, {
      method: "DELETE",
      headers: { authorization: "Bearer admin-token" },
    });
    assert.equal(deleted.status, 204);
    const afterDelete = await fetch(`${origin}/apps/secret-app/`, {
      headers: { authorization: "Bearer admin-token" },
    });
    assert.deepEqual(await afterDelete.json(), {
      secret: "global-dinner-value",
      sharedSecret: "global-only-value",
      sharedEnvironment: "global-region",
      overriddenEnvironment: "app-value",
      leakedTransport: false,
      scheduledRuns: JSON.stringify({
        name: "dinner",
        cron: "10 12 * * *",
        scheduledTime: manualSchedule.scheduledTime,
        trigger: "manual",
      }),
    });
  } finally {
    await platform.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Platform scales an App across Runtime Hosts and balances Gateway traffic", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "nosrv-platform-replicas-"));
  const source = resolve(root, "replica-app");
  await mkdir(source);
  await writeFile(resolve(source, "package.json"), '{"type":"module"}\n');
  await writeFile(
    resolve(source, "app.ts"),
    'import { defineApp } from "@nosrv/core"; const instance = crypto.randomUUID(); export default defineApp({ fetch() { return new Response(instance); } });\n',
  );
  await writeFile(resolve(source, "nosrv.yaml"), "name: replica\napp: ./app.ts\n");
  const databasePath = resolve(root, "platform.sqlite");
  const artifactStorage = new FilesystemObjectStorage(resolve(root, "artifacts"));
  const createReplica = (hostId: string, role: "gateway" | "runtime") =>
    new PlatformServer({
      hostname: "127.0.0.1",
      port: 0,
      hostId,
      role,
      leaseDurationMs: 3_000,
      internalSecret: "shared-test-internal-secret",
      appsRoot: root,
      databasePath,
      dataRoot: resolve(root, `apps-${hostId}`),
      artifactStorage,
      artifactCacheRoot: resolve(root, `cache-${hostId}`),
      logger: { info() {}, warn() {}, error() {} },
    });
  const first = createReplica("host-a", "runtime");
  const second = createReplica("host-b", "runtime");
  const gateway = createReplica("host-gateway", "gateway");
  try {
    const firstAddress = await first.start();
    assert.ok(firstAddress.port);
    const secondAddress = await second.start();
    assert.ok(secondAddress.port);
    const gatewayAddress = await gateway.start();
    const gatewayOrigin = `http://127.0.0.1:${gatewayAddress.port}`;
    await gateway.store.createAccessToken(
      createHash("sha256").update("admin-token").digest("base64url"),
      {
        id: "local-admin",
        issuer: "local",
        subject: "admin",
        email: "admin",
        name: "admin",
        thumbnail: null,
      },
      "test",
      new Date(Date.now() + 60_000),
    );
    const created = await fetch(`${gatewayOrigin}/_platform/apps`, {
      method: "POST",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "replica-app", replicas: 2 }),
    });
    assert.equal(created.status, 201, await created.text());
    let response = await fetch(`${gatewayOrigin}/apps/replica/`, {
      headers: { authorization: "Bearer admin-token" },
    });
    for (let attempt = 0; response.status === 503 && attempt < 20; attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
      response = await fetch(`${gatewayOrigin}/apps/replica/`, {
        headers: { authorization: "Bearer admin-token" },
      });
    }
    assert.equal(first.runtimeHost.instances.size, 1);
    assert.equal(second.runtimeHost.instances.size, 1);
    assert.equal(gateway.runtimeHost.instances.size, 0);
    assert.equal(response.status, 200);
    const responses = new Set([await response.text()]);
    for (let attempt = 0; responses.size < 2 && attempt < 20; attempt += 1) {
      const balanced = await fetch(`${gatewayOrigin}/apps/replica/`, {
        headers: { authorization: "Bearer admin-token" },
      });
      assert.equal(balanced.status, 200);
      responses.add(await balanced.text());
    }
    assert.equal(responses.size, 2);
    const appId = (
      JSON.parse(
        await (
          await fetch(`${gatewayOrigin}/_platform/apps`, {
            headers: { authorization: "Bearer admin-token" },
          })
        ).text(),
      ) as { apps: Array<{ id: string }> }
    ).apps[0].id;
    const scaledDown = await fetch(`${gatewayOrigin}/_platform/apps/${appId}/scale`, {
      method: "PUT",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ replicas: 1 }),
    });
    assert.equal(scaledDown.status, 200, await scaledDown.text());
    await waitUntil(
      () => first.runtimeHost.instances.size + second.runtimeHost.instances.size === 1,
    );
    const scaledUp = await fetch(`${gatewayOrigin}/_platform/apps/${appId}/scale`, {
      method: "PUT",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ replicas: 2 }),
    });
    assert.equal(scaledUp.status, 200, await scaledUp.text());
    await waitUntil(
      () => first.runtimeHost.instances.size + second.runtimeHost.instances.size === 2,
    );
    first.store.acquireRuntimeSlot = async () => {
      throw new Error("database unavailable");
    };
    await new Promise((done) => setTimeout(done, 2_200));
    assert.equal(first.runtimeHost.instances.size, 0);
    assert.equal(second.runtimeHost.instances.size, 1);
  } finally {
    await gateway.close();
    await second.close();
    await first.close();
    await rm(root, { recursive: true, force: true });
  }
});
