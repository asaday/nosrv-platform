import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = createRequire(import.meta.url).resolve("nosrv/bin/nosrv.js");

function execWithInput(args: string[], input: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) done({ stdout, stderr });
      else reject(new Error(`CLI exited ${code}: ${stderr}`));
    });
    child.stdin.end(input);
  });
}

test("login stores the Platform as the default destination", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-cli-login-"));
  const credentials = resolve(directory, "credentials.json");
  const server = createServer(async (request, response) => {
    assert.equal(request.headers["x-access-token"], "proxy-secret");
    assert.equal(request.headers["x-braced-token"], "braced-secret");
    assert.equal(request.headers["x-literal-token"], "prefix-$ACCESS_TOKEN");
    assert.equal(request.headers["x-escaped-token"], "$ACCESS_TOKEN");
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url === "/_platform/auth/cli/device") {
      response.statusCode = 201;
      response.end(
        JSON.stringify({
          deviceCode: "device-code",
          userCode: "ABCDEF1234",
          verificationUri: "http://platform.test/_platform/auth/cli?code=ABCDEF1234",
          expiresIn: 30,
          interval: 1,
        }),
      );
    } else if (request.url === "/_platform/auth/cli/token" && request.method === "POST") {
      assert.deepEqual(JSON.parse(body), { deviceCode: "device-code" });
      response.end(
        JSON.stringify({
          status: "complete",
          token: "personal-token",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      );
    } else if (request.url === "/_platform/auth/cli/token" && request.method === "DELETE") {
      assert.equal(request.headers.authorization, "Bearer personal-token");
      response.statusCode = 204;
      response.end();
    } else if (request.url === "/_platform/auth/session") {
      assert.equal(request.headers.authorization, "Bearer personal-token");
      response.end(
        JSON.stringify({
          authenticated: true,
          role: "app_manager",
          user: { email: "owner@example.com" },
        }),
      );
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const env = {
    ...process.env,
    ACCESS_TOKEN: "proxy-secret",
    BRACED_TOKEN: "braced-secret",
    NOSRV_NO_BROWSER: "true",
    NOSRV_CREDENTIALS_FILE: credentials,
  };
  const headerArgs = [
    "--header",
    "X-Access-Token: $ACCESS_TOKEN",
    "-H",
    "X-Braced-Token: ${BRACED_TOKEN}",
    "-H",
    "X-Literal-Token: prefix-$ACCESS_TOKEN",
    "-H",
    "X-Escaped-Token: $$ACCESS_TOKEN",
  ];
  try {
    const loggedIn = await exec(process.execPath, [cli, "login", "--url", url, ...headerArgs], {
      env,
    });
    assert.match(loggedIn.stdout, /Code: ABCDEF1234/);
    assert.match(loggedIn.stdout, /Logged in to http:\/\/127\.0\.0\.1:/);
    const stored = JSON.parse(await readFile(credentials, "utf8"));
    assert.deepEqual(stored, {
      platform: {
        url,
        token: "personal-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
        headers: [
          "X-Access-Token: $ACCESS_TOKEN",
          "X-Braced-Token: ${BRACED_TOKEN}",
          "X-Literal-Token: prefix-$ACCESS_TOKEN",
          "X-Escaped-Token: $$ACCESS_TOKEN",
        ],
      },
    });
    assert.equal(JSON.stringify(stored).includes("proxy-secret"), false);
    assert.equal(JSON.stringify(stored).includes("braced-secret"), false);
    const whoami = await exec(process.execPath, [cli, "whoami"], { env });
    assert.match(whoami.stdout, /owner@example\.com \(app_manager\)/);
    await exec(process.execPath, [cli, "logout"], { env });
    assert.deepEqual(JSON.parse(await readFile(credentials, "utf8")), {});
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Platform headers reject unsafe or unresolved values", async () => {
  const env = {
    ...process.env,
    NOSRV_NO_BROWSER: "true",
    UNSET_PLATFORM_HEADER: "",
  };
  for (const field of [
    "Authorization: other",
    "HOST: example.com",
    "content-length: 1",
    "$MISSING_SEPARATOR",
    ": missing-name",
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, "login", "--url", "http://127.0.0.1:1", "-H", field], {
        env,
      }),
      /Platform header|name:value/,
    );
  }
  await assert.rejects(
    exec(
      process.execPath,
      [cli, "login", "--url", "http://127.0.0.1:1", "--header", "X-Access: $UNSET_PLATFORM_HEADER"],
      { env },
    ),
    /Platform header environment variable is not set: UNSET_PLATFORM_HEADER/,
  );
  await assert.rejects(
    exec(process.execPath, [cli, "login", "--url", "http://127.0.0.1:1", "--header"], {
      env,
    }),
    /--header requires a header in name:value form/,
  );
});

test("deploy defaults to nosrv Platform and identifies the destination", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-default-deploy-"));
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Consume the Artifact upload before responding.
    }
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/_platform/deployments/upload");
    assert.equal(request.headers.authorization, "Bearer test-token");
    assert.equal(request.headers["x-nosrv-name"], undefined);
    assert.equal(request.headers["x-nosrv-route"], undefined);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        app: { name: "default-app", routePrefix: "/apps/default-app" },
        version: { digest: request.headers["x-nosrv-digest"] },
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    await mkdir(resolve(directory, "src"));
    await writeFile(
      resolve(directory, "src/app.ts"),
      'export default { fetch() { return new Response("OK"); } };\n',
    );
    await writeFile(
      resolve(directory, "nosrv.yaml"),
      "name: default-app\nroute: /custom-default\n",
    );
    const deployed = await exec(process.execPath, [cli, "deploy"], {
      cwd: directory,
      env: {
        ...process.env,
        NOSRV_PLATFORM_URL: `http://127.0.0.1:${address.port}`,
        NOSRV_TOKEN: "test-token",
      },
    });
    assert.match(deployed.stdout, /Target: nosrv Platform \(default\)/);
    assert.match(
      deployed.stdout,
      new RegExp(`Destination: http://127\\.0\\.0\\.1:${address.port}`),
    );
    assert.match(deployed.stdout, /Authentication: provided token\n/);
    assert.match(deployed.stdout, /App: default-app/);
    assert.match(deployed.stdout, /Deployed: default-app/);
    assert.match(deployed.stdout, /Route: http:\/\/127\.0\.0\.1:\d+\/apps\/default-app/);
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("deploy logs in automatically when no Platform token is available", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-deploy-token-"));
  const credentials = resolve(directory, "credentials.json");
  let uploaded = false;
  const server = createServer(async (request, response) => {
    assert.equal(request.headers["cf-access-token"], "zero-trust-token");
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url === "/_platform/auth/cli/device") {
      response.statusCode = 201;
      response.end(
        JSON.stringify({
          deviceCode: "deploy-device-code",
          userCode: "12345ABCDE",
          verificationUri: "http://platform.test/_platform/auth/cli?code=12345ABCDE",
          expiresIn: 30,
          interval: 1,
        }),
      );
    } else if (request.url === "/_platform/auth/cli/token") {
      assert.deepEqual(JSON.parse(body), { deviceCode: "deploy-device-code" });
      response.end(
        JSON.stringify({
          status: "complete",
          token: "automatic-login-token",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      );
    } else if (request.url === "/_platform/deployments/upload") {
      assert.equal(request.headers.authorization, "Bearer automatic-login-token");
      uploaded = true;
      response.end(
        JSON.stringify({
          app: { name: "protected-app", routePrefix: "/apps/protected-app" },
          version: { digest: request.headers["x-nosrv-digest"] },
        }),
      );
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  try {
    await mkdir(resolve(directory, "src"));
    await writeFile(
      resolve(directory, "src/app.ts"),
      'export default { fetch() { return new Response("OK"); } };\n',
    );
    await writeFile(resolve(directory, "nosrv.yaml"), "name: protected-app\n");
    const deployed = await exec(
      process.execPath,
      [cli, "deploy", "--url", url, "-H", "cf-access-token: $ACCESS_TOKEN"],
      {
        cwd: directory,
        env: {
          ...process.env,
          ACCESS_TOKEN: "zero-trust-token",
          NOSRV_NO_BROWSER: "true",
          NOSRV_CREDENTIALS_FILE: credentials,
        },
      },
    );
    assert.match(deployed.stdout, /No saved Platform login.*Starting login/);
    assert.match(deployed.stdout, /Code: 12345ABCDE/);
    assert.match(deployed.stdout, /Logged in to http:\/\/127\.0\.0\.1:/);
    assert.match(deployed.stdout, /Authentication: saved personal token/);
    assert.match(deployed.stdout, /Deployed: protected-app/);
    assert.equal(uploaded, true);
    const stored = JSON.parse(await readFile(credentials, "utf8"));
    assert.deepEqual(stored.platform, {
      url,
      token: "automatic-login-token",
      expiresAt: "2099-01-01T00:00:00.000Z",
      headers: ["cf-access-token: $ACCESS_TOKEN"],
    });
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("deploy refreshes a rejected saved Platform token and retries", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-deploy-refresh-token-"));
  const credentials = resolve(directory, "credentials.json");
  let uploads = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url === "/_platform/deployments/upload") {
      uploads += 1;
      if (uploads === 1) {
        assert.equal(request.headers.authorization, "Bearer expired-token");
        response.statusCode = 401;
        response.end('{"error":"Authentication required"}');
      } else {
        assert.equal(request.headers.authorization, "Bearer refreshed-token");
        response.end(
          JSON.stringify({
            app: { name: "refreshed-app", routePrefix: "/apps/refreshed-app" },
            version: { digest: request.headers["x-nosrv-digest"] },
          }),
        );
      }
    } else if (request.url === "/_platform/auth/cli/device") {
      response.statusCode = 201;
      response.end(
        JSON.stringify({
          deviceCode: "refresh-device-code",
          userCode: "ABCDE12345",
          verificationUri: "http://platform.test/_platform/auth/cli?code=ABCDE12345",
          expiresIn: 30,
          interval: 1,
        }),
      );
    } else if (request.url === "/_platform/auth/cli/token") {
      assert.deepEqual(JSON.parse(body), { deviceCode: "refresh-device-code" });
      response.end(
        JSON.stringify({
          status: "complete",
          token: "refreshed-token",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      );
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  try {
    await mkdir(resolve(directory, "src"));
    await writeFile(
      resolve(directory, "src/app.ts"),
      'export default { fetch() { return new Response("OK"); } };\n',
    );
    await writeFile(resolve(directory, "nosrv.yaml"), "name: refreshed-app\n");
    await writeFile(
      credentials,
      `${JSON.stringify({ platform: { url, token: "expired-token" } }, null, 2)}\n`,
    );
    const deployed = await exec(process.execPath, [cli, "deploy", "--url", url], {
      cwd: directory,
      env: {
        ...process.env,
        NOSRV_NO_BROWSER: "true",
        NOSRV_CREDENTIALS_FILE: credentials,
      },
    });
    assert.match(deployed.stdout, /Saved Platform login was rejected.*Starting login again/);
    assert.match(deployed.stdout, /Code: ABCDE12345/);
    assert.match(deployed.stdout, /Retrying Artifact upload/);
    assert.match(deployed.stdout, /Deployed: refreshed-app/);
    assert.equal(uploads, 2);
    const stored = JSON.parse(await readFile(credentials, "utf8"));
    assert.equal(stored.platform.token, "refreshed-token");
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("deploy explains how to fix a rejected Platform token", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "nosrv-rejected-token-"));
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Consume the Artifact upload before responding.
    }
    response.statusCode = 401;
    response.end('{"error":"Authentication required"}');
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    await mkdir(resolve(directory, "src"));
    await writeFile(
      resolve(directory, "src/app.ts"),
      'export default { fetch() { return new Response("OK"); } };\n',
    );
    await assert.rejects(
      exec(
        process.execPath,
        [cli, "deploy", "--url", `http://127.0.0.1:${address.port}`, "--token", "wrong"],
        { cwd: directory },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? error.message, /Platform authentication failed \(401\)/);
        assert.match(error.stderr ?? error.message, /provided token was rejected/i);
        assert.match(error.stderr ?? error.message, /nosrv login --url/);
        assert.match(error.stderr ?? error.message, /npx nosrv deploy/);
        assert.match(error.stderr ?? error.message, /For CI.*NOSRV_TOKEN/);
        return true;
      },
    );
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("links and restarts a Platform App from the CLI", async () => {
  const requests: Array<{ method?: string; path?: string; body: string }> = [];
  const app = {
    id: "123e4567-e89b-12d3-a456-426614174000",
    name: "hello",
    sourcePath: "/workspace/apps/hello",
    routePrefix: "/apps/hello",
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, path: request.url, body });
    assert.equal(request.headers.authorization, "Bearer test-token");
    response.setHeader("content-type", "application/json");
    if (request.method === "GET") response.end(JSON.stringify({ apps: [app] }));
    else response.end(JSON.stringify({ app }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const env = {
    ...process.env,
    NOSRV_PLATFORM_URL: `http://127.0.0.1:${address.port}`,
    NOSRV_TOKEN: "test-token",
  };

  try {
    const linked = await exec(process.execPath, [cli, "link", "hello"], { env });
    assert.match(linked.stdout, /Linked: hello/);
    const restarted = await exec(process.execPath, [cli, "restart", "hello"], { env });
    assert.match(restarted.stdout, /Restarted: hello/);
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  }

  assert.deepEqual(
    requests.map(({ method, path }) => [method, path]),
    [
      ["POST", "/_platform/apps"],
      ["GET", "/_platform/apps"],
      ["POST", `/_platform/apps/${app.id}/restart`],
    ],
  );
  assert.deepEqual(JSON.parse(requests[0].body), { path: "hello" });
});

test("manages the full Platform App lifecycle from the CLI", async () => {
  const requests: Array<{ method?: string; path?: string }> = [];
  const app = {
    id: "app-1",
    name: "todo",
    routePrefix: "/apps/todo",
    sourcePath: "/artifacts/todo",
    status: "running",
    activeVersionId: "version-1",
    activeDigest: "sha256:one",
    meta: { name: "Todo", description: "Tasks", icon: "✅" },
  };
  const versions = [
    {
      id: "version-1",
      digest: "sha256:one",
      createdAt: "2026-07-18T00:00:00.000Z",
    },
  ];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Consume request bodies before responding.
    }
    requests.push({ method: request.method, path: request.url });
    assert.equal(request.headers.authorization, "Bearer test-token");
    response.setHeader("content-type", "application/json");
    if (request.method === "DELETE") {
      response.statusCode = 204;
      response.end();
    } else if (request.url?.endsWith("/logs")) {
      response.end(JSON.stringify({ logs: ["ready", "request complete"] }));
    } else if (request.url?.endsWith("/versions")) {
      response.end(JSON.stringify({ versions }));
    } else if (request.url?.endsWith("/info")) {
      response.end(
        JSON.stringify({
          app: {
            ...app,
            configuration: {
              public: true,
              resources: false,
              timezone: "Asia/Tokyo",
              schedules: [{ name: "cleanup", cron: "0 3 * * *" }],
            },
            secrets: [{ name: "API_TOKEN" }],
            versionCount: 1,
            runtime: { startedAt: "2026-07-18T01:00:00.000Z", recentLogs: [] },
          },
        }),
      );
    } else if (request.url?.includes("/activate")) {
      response.end(JSON.stringify({ app }));
    } else if (request.method === "POST") {
      response.end(JSON.stringify({ app }));
    } else {
      response.end(JSON.stringify({ apps: [app] }));
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const env = {
    ...process.env,
    NOSRV_PLATFORM_URL: `http://127.0.0.1:${address.port}`,
    NOSRV_TOKEN: "test-token",
  };
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { env });

  try {
    const listedText = await run("list");
    assert.match(listedText.stdout, /NAME\tID\tSTATUS\tTYPE\tROUTE/);
    assert.match(listedText.stdout, /todo\tapp-1\trunning\tdeployed\t\/apps\/todo/);

    const listed = await run("list", "--json");
    assert.deepEqual(JSON.parse(listed.stdout), [app]);

    const info = await run("info", "todo");
    assert.match(info.stdout, /Name: todo/);
    assert.match(info.stdout, /Type: deployed/);
    assert.match(info.stdout, /Timezone: Asia\/Tokyo/);
    assert.match(info.stdout, /cleanup: 0 3 \* \* \*/);
    assert.match(info.stdout, /Secrets: API_TOKEN/);

    const stopped = await run("stop", "todo", "--json");
    assert.equal(JSON.parse(stopped.stdout).id, app.id);

    const logs = await run("logs", "todo", "--json");
    assert.deepEqual(JSON.parse(logs.stdout), { logs: ["ready", "request complete"] });

    const versionList = await run("versions", "todo", "--json");
    assert.deepEqual(JSON.parse(versionList.stdout), versions);

    const activated = await run("activate", "todo", "version-1", "--json");
    assert.equal(JSON.parse(activated.stdout).activeVersionId, "version-1");

    await assert.rejects(run("delete", "todo"), /Refusing to delete todo without --yes/);
    const deleted = await run("delete", "todo", "--yes", "--json");
    assert.deepEqual(JSON.parse(deleted.stdout), {
      deleted: true,
      app: { id: "app-1", name: "todo" },
    });
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  }

  assert(requests.some((request) => request.path === "/_platform/apps/app-1/stop"));
  assert(requests.some((request) => request.path === "/_platform/apps/app-1/logs"));
  assert(requests.some((request) => request.path === "/_platform/apps/app-1/versions"));
  assert(
    requests.some(
      (request) => request.path === "/_platform/apps/app-1/versions/version-1/activate",
    ),
  );
  assert(
    requests.some(
      (request) => request.method === "DELETE" && request.path === "/_platform/apps/app-1",
    ),
  );
});

test("lists the Platform-filtered tool catalog for coding agents", async () => {
  const catalog = {
    tools: [
      {
        name: "slack",
        available: true,
        tools: [
          {
            name: "search_messages",
            description: "Search Slack messages",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
        ],
      },
    ],
  };
  const server = createServer((request, response) => {
    assert.equal(request.url, "/_platform/tools");
    assert.equal(request.headers.authorization, "Bearer test-token");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(catalog));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const env = {
    ...process.env,
    NOSRV_PLATFORM_URL: `http://127.0.0.1:${address.port}`,
    NOSRV_TOKEN: "test-token",
  };

  try {
    const json = await exec(process.execPath, [cli, "tools", "list", "--json"], { env });
    assert.deepEqual(JSON.parse(json.stdout), catalog);

    const human = await exec(process.execPath, [cli, "tools", "list"], { env });
    assert.match(human.stdout, /slack/);
    assert.match(human.stdout, /search_messages - Search Slack messages/);
  } finally {
    server.close();
  }
});

test("manages Platform App secrets without exposing their values", async () => {
  const requests: Array<{ method?: string; path?: string; body: string }> = [];
  const app = { id: "app-1", name: "dinner" };
  const secrets = [{ name: "API_TOKEN", updatedAt: "2026-07-24T00:00:00.000Z" }];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, path: request.url, body });
    response.setHeader("content-type", "application/json");
    if (request.url === "/_platform/apps") response.end(JSON.stringify({ apps: [app] }));
    else if (request.method === "DELETE") {
      response.statusCode = 204;
      response.end();
    } else response.end(JSON.stringify({ secrets }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const env = {
    ...process.env,
    NOSRV_PLATFORM_URL: `http://127.0.0.1:${address.port}`,
    NOSRV_TOKEN: "test-token",
  };
  const secretValue = "never-print-this-value";

  try {
    const listed = await exec(process.execPath, [cli, "secrets", "list", "dinner", "--json"], {
      env,
    });
    assert.deepEqual(JSON.parse(listed.stdout), secrets);

    const set = await execWithInput(
      ["secrets", "set", "dinner", "API_TOKEN", "--stdin", "--json"],
      `${secretValue}\n`,
      env,
    );
    assert.equal(set.stderr, "");
    assert.equal(set.stdout.includes(secretValue), false);
    assert.deepEqual(JSON.parse(set.stdout), { app, secret: secrets[0] });

    await assert.rejects(
      exec(process.execPath, [cli, "secrets", "delete", "dinner", "API_TOKEN"], { env }),
      /without --yes/,
    );
    const deleted = await exec(
      process.execPath,
      [cli, "secrets", "delete", "dinner", "API_TOKEN", "--yes", "--json"],
      { env },
    );
    assert.deepEqual(JSON.parse(deleted.stdout), {
      deleted: true,
      app,
      secret: { name: "API_TOKEN" },
    });
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  }

  const put = requests.find((request) => request.method === "PUT");
  assert(put);
  assert.equal(put.path, "/_platform/apps/app-1/secrets/API_TOKEN");
  assert.deepEqual(JSON.parse(put.body), { value: secretValue });
  assert(
    requests.some(
      (request) =>
        request.method === "DELETE" && request.path === "/_platform/apps/app-1/secrets/API_TOKEN",
    ),
  );
});

test("manages shared environment and secrets without exposing secret values", async () => {
  const requests: Array<{ method?: string; path?: string; body: string }> = [];
  const configuration = {
    environment: [{ name: "TZ", value: "Asia/Tokyo", updatedAt: "2026-07-24T00:00:00.000Z" }],
    secrets: [{ name: "OPENAI_API_KEY", updatedAt: "2026-07-24T00:00:00.000Z" }],
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, path: request.url, body });
    response.setHeader("content-type", "application/json");
    if (request.method === "DELETE") {
      response.statusCode = 204;
      response.end();
    } else response.end(JSON.stringify(configuration));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  const env = {
    ...process.env,
    NOSRV_PLATFORM_URL: `http://127.0.0.1:${address.port}`,
    NOSRV_TOKEN: "test-token",
  };
  const secretValue = "shared-never-print-this-value";

  try {
    const listedEnvironment = await exec(
      process.execPath,
      [cli, "shared", "env", "list", "--json"],
      { env },
    );
    assert.deepEqual(JSON.parse(listedEnvironment.stdout), configuration.environment);

    const listedSecrets = await exec(
      process.execPath,
      [cli, "shared", "secrets", "list", "--json"],
      { env },
    );
    assert.deepEqual(JSON.parse(listedSecrets.stdout), configuration.secrets);

    const set = await execWithInput(
      ["shared", "secrets", "set", "OPENAI_API_KEY", "--stdin", "--json"],
      `${secretValue}\n`,
      env,
    );
    assert.equal(set.stderr, "");
    assert.equal(set.stdout.includes(secretValue), false);
    assert.deepEqual(JSON.parse(set.stdout), {
      set: true,
      kind: "secrets",
      name: "OPENAI_API_KEY",
    });

    await assert.rejects(
      exec(process.execPath, [cli, "shared", "env", "delete", "TZ"], { env }),
      /without --yes/,
    );
    await exec(process.execPath, [cli, "shared", "env", "delete", "TZ", "--yes"], { env });
  } finally {
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  }

  const secretPut = requests.find(
    (request) =>
      request.method === "PUT" && request.path === "/_platform/shared/secrets/OPENAI_API_KEY",
  );
  assert(secretPut);
  assert.deepEqual(JSON.parse(secretPut.body), { value: secretValue });
  assert(
    requests.some(
      (request) =>
        request.method === "DELETE" && request.path === "/_platform/shared/environment/TZ",
    ),
  );
});
