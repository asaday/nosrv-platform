import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createConnection } from "node:net";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readSourceConfiguration, validateArtifact } from "./artifact.ts";
import type {
  AppRecord,
  PlatformToolConfiguration,
  RunningInstance,
  RuntimeState,
  RuntimeStatus,
} from "./types.ts";

export function normalAppEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = [
    "HOME",
    "LANG",
    "LC_ALL",
    "NODE_ENV",
    "PATH",
    "TEMP",
    "TMP",
    "TMPDIR",
    "TZ",
    "NOSRV_PLATFORM_KV_BACKEND",
    "NOSRV_PLATFORM_DB_BACKEND",
    "NOSRV_PLATFORM_REDIS_URL",
    "NOSRV_PLATFORM_POSTGRES_URL",
    "NOSRV_PLATFORM_STORAGE_BACKEND",
    "NOSRV_PLATFORM_STORAGE_BUCKET",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_ENDPOINT_URL",
    "AWS_S3_FORCE_PATH_STYLE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GCLOUD_PROJECT",
  ];
  return Object.fromEntries(
    names.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]])),
  );
}

async function waitForPort(port: number, process: ChildProcess, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (process.exitCode !== null)
      throw new Error(`App process exited with code ${process.exitCode}`);
    const connected = await new Promise<boolean>((done) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => done(false));
    });
    if (connected) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`App did not listen on port ${port} within ${timeoutMs}ms`);
}

function runtimeDependencyRoot(cliPath: string): string {
  const root = resolve(dirname(cliPath), "../../..");
  if (dirname(root) === root) {
    throw new Error("nosrv runtime dependencies do not share a scoped filesystem root");
  }
  return root;
}

function allowPath(flag: "--allow-fs-read" | "--allow-fs-write", path: string): string[] {
  const resolved = resolve(path);
  const roots = [...new Set([resolved, existsSync(resolved) ? realpathSync(resolved) : resolved])];
  const grants: string[] = [];
  for (const root of roots) {
    grants.push(`${flag}=${root}`, `${flag}=${root}${sep}*`);
  }
  return [...new Set(grants)];
}

function latestStderr(logs: readonly string[]): string | undefined {
  return [...logs].reverse().find((line) => line.includes(" stderr "));
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  if (!port) throw new Error("Could not allocate an app port");
  return port;
}

export class RuntimeHost {
  readonly instances = new Map<string, RunningInstance>();
  private readonly states = new Map<string, RuntimeState>();
  private readonly resolvedCliPath: string;
  private readonly resolvedDataRoot: string;
  private readonly restartTimers = new Map<string, NodeJS.Timeout>();
  private readonly restartAttempts = new Map<string, number>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly watchTimers = new Map<string, NodeJS.Timeout>();
  private readonly startConfigurations = new Map<
    string,
    {
      slot: number;
      disableSchedules?: boolean;
      scheduleClaim?: { url: string; token: string };
      scheduleRunToken?: string;
    }
  >();
  private readonly allowUnrestrictedApps: boolean;
  private readonly unrestrictedEnvironment: NodeJS.ProcessEnv;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly identitySecret?: string;
  private readonly secretsForApp?: (appId: string) => Promise<Record<string, string>>;
  private readonly environmentForApp?: () => Promise<Record<string, string>>;
  private readonly autoRestart: boolean;
  private readonly tools: Record<string, PlatformToolConfiguration>;
  private readonly listPlatformTools?: () => Promise<
    Array<{ name: string; available: boolean; tools: Array<{ name: string }> }>
  >;
  private readonly callPlatformTool?: (
    group: string,
    tool: string,
    arguments_: Record<string, unknown>,
  ) => Promise<unknown>;
  private toolProxy?: { server: Server; port: number };
  private shuttingDown = false;

  private static readonly logMaxBytes = 5 * 1024 * 1024;
  private static readonly logFiles = 3;

  constructor(
    cliPath: string,
    dataRoot: string,
    allowUnrestrictedApps = false,
    unrestrictedEnvironment: NodeJS.ProcessEnv = {},
    logger: Pick<Console, "info" | "warn" | "error"> = console,
    identitySecret?: string,
    secretsForApp?: (appId: string) => Promise<Record<string, string>>,
    environmentForApp?: () => Promise<Record<string, string>>,
    autoRestart = true,
    tools: Record<string, PlatformToolConfiguration> = {},
    listPlatformTools?: () => Promise<
      Array<{ name: string; available: boolean; tools: Array<{ name: string }> }>
    >,
    callPlatformTool?: (
      group: string,
      tool: string,
      arguments_: Record<string, unknown>,
    ) => Promise<unknown>,
  ) {
    this.resolvedCliPath = resolve(cliPath);
    this.resolvedDataRoot = resolve(dataRoot);
    this.allowUnrestrictedApps = allowUnrestrictedApps;
    this.unrestrictedEnvironment = unrestrictedEnvironment;
    this.logger = logger;
    this.identitySecret = identitySecret;
    this.secretsForApp = secretsForApp;
    this.environmentForApp = environmentForApp;
    this.autoRestart = autoRestart;
    this.tools = tools;
    this.listPlatformTools = listPlatformTools;
    this.callPlatformTool = callPlatformTool;
  }

  private state(id: string): RuntimeState {
    let state = this.states.get(id);
    if (!state) {
      const logPath = resolve(this.resolvedDataRoot, id, "runtime.log");
      let logs: string[] = [];
      try {
        if (existsSync(logPath))
          logs = readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean).slice(-300);
      } catch (error) {
        this.logger.warn(`[app:${id}] could not restore runtime log`, error);
      }
      state = { status: "stopped", logs };
      this.states.set(id, state);
    }
    return state;
  }

  private async runtimeTools(): Promise<
    Record<
      string,
      { url: string; headers?: Record<string, string>; timeoutMs?: number; tools: string[] }
    >
  > {
    if (!this.listPlatformTools || !this.callPlatformTool) return {};
    const catalog = await this.listPlatformTools();
    if (!this.toolProxy) this.toolProxy = await this.startToolProxy();
    return Object.fromEntries(
      catalog
        .filter((group) => group.available)
        .map((group) => [
          group.name,
          {
            url: `http://127.0.0.1:${this.toolProxy!.port}/${encodeURIComponent(group.name)}`,
            tools: group.tools.map((tool) => tool.name),
          },
        ]),
    );
  }

  private async startToolProxy(): Promise<{ server: Server; port: number }> {
    const server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      let id: unknown = null;
      try {
        if (request.method !== "POST") throw new Error("Method Not Allowed");
        const group = decodeURIComponent(
          new URL(request.url ?? "/", "http://localhost").pathname.slice(1),
        );
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          const value = Buffer.from(chunk);
          size += value.length;
          if (size > 64 * 1024) throw new Error("MCP request exceeds 64 KiB");
          chunks.push(value);
        }
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
          method?: unknown;
          params?: { name?: unknown; arguments?: unknown };
        };
        id = message.id;
        if (message.method === "notifications/initialized") {
          response.writeHead(202).end();
          return;
        }
        const catalog = await this.listPlatformTools!();
        const configured = catalog.find(
          (candidate) => candidate.name === group && candidate.available,
        );
        if (!configured) throw new Error("Tool group is unavailable");
        let result: unknown;
        if (message.method === "initialize")
          result = {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "nosrv-platform", version: "1" },
          };
        else if (message.method === "tools/list") result = { tools: configured.tools };
        else if (message.method === "tools/call") {
          const tool = message.params?.name;
          const arguments_ = message.params?.arguments ?? {};
          if (
            typeof tool !== "string" ||
            !configured.tools.some((candidate) => candidate.name === tool)
          )
            throw new Error("Tool is not available");
          if (!arguments_ || typeof arguments_ !== "object" || Array.isArray(arguments_))
            throw new Error("Tool arguments must be an object");
          result = await this.callPlatformTool!(group, tool, arguments_ as Record<string, unknown>);
        } else throw new Error("Unsupported MCP method");
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      } catch (error) {
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    });
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", done);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Could not start Platform tool proxy");
    return { server, port: address.port };
  }

  private appendLog(app: AppRecord, stream: "stdout" | "stderr" | "platform", value: string): void {
    const state = this.state(app.id);
    const timestamp = new Date().toISOString();
    const lines = value
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => `${timestamp} ${stream.padEnd(8)} ${line}`);
    state.logs.push(...lines);
    if (state.logs.length > 300) state.logs.splice(0, state.logs.length - 300);
    if (!lines.length) return;
    const directory = resolve(this.resolvedDataRoot, app.id);
    const logPath = resolve(directory, "runtime.log");
    try {
      mkdirSync(directory, { recursive: true });
      const addition = `${lines.join("\n")}\n`;
      if (
        existsSync(logPath) &&
        statSync(logPath).size + Buffer.byteLength(addition) > RuntimeHost.logMaxBytes
      ) {
        for (let index = RuntimeHost.logFiles - 1; index >= 1; index -= 1) {
          const source = index === 1 ? logPath : `${logPath}.${index - 1}`;
          if (existsSync(source)) renameSync(source, `${logPath}.${index}`);
        }
      }
      appendFileSync(logPath, addition, "utf8");
    } catch (error) {
      this.logger.warn(`[app:${app.name}] could not persist runtime log`, error);
    }
  }

  private clearRestart(id: string): void {
    const timer = this.restartTimers.get(id);
    if (timer) clearTimeout(timer);
    this.restartTimers.delete(id);
  }

  private scheduleRestart(app: AppRecord): void {
    if (!this.autoRestart) return;
    if (this.shuttingDown || app.desiredState !== "running" || this.restartTimers.has(app.id))
      return;
    const attempt = this.restartAttempts.get(app.id) ?? 0;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
    this.restartAttempts.set(app.id, attempt + 1);
    this.state(app.id).status = "failed";
    this.appendLog(app, "platform", `Restarting after failure in ${delay}ms`);
    const timer = setTimeout(() => {
      this.restartTimers.delete(app.id);
      void this.start(app).catch((error) => {
        this.appendLog(
          app,
          "platform",
          `Restart failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.scheduleRestart(app);
      });
    }, delay);
    timer.unref();
    this.restartTimers.set(app.id, timer);
  }

  private closeWatcher(id: string): void {
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    const timer = this.watchTimers.get(id);
    if (timer) clearTimeout(timer);
    this.watchTimers.delete(id);
  }

  private watchLinkedApp(app: AppRecord): void {
    if (app.activeVersionId || this.watchers.has(app.id) || this.shuttingDown) return;
    try {
      const watcher = watch(app.sourcePath, { recursive: true }, (_event, filename) => {
        const path = String(filename ?? "");
        if (path.split(/[\\/]/).some((part) => [".git", ".nosrv", "node_modules"].includes(part)))
          return;
        const previous = this.watchTimers.get(app.id);
        if (previous) clearTimeout(previous);
        const timer = setTimeout(() => {
          this.watchTimers.delete(app.id);
          if (app.desiredState !== "running" || this.shuttingDown) return;
          this.appendLog(app, "platform", `Source changed${path ? `: ${path}` : ""}; restarting`);
          void this.start(app).catch((error) => {
            this.appendLog(
              app,
              "platform",
              `Watch restart failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            this.scheduleRestart(app);
          });
        }, 300);
        timer.unref();
        this.watchTimers.set(app.id, timer);
      });
      watcher.on("error", (error) =>
        this.logger.warn(`[app:${app.name}] source watch failed`, error),
      );
      this.watchers.set(app.id, watcher);
      this.appendLog(app, "platform", "Watching linked source for changes");
    } catch (error) {
      this.logger.warn(`[app:${app.name}] source watch could not start`, error);
    }
  }

  getStatus(id: string): RuntimeStatus {
    return this.state(id).status;
  }

  getLogs(id: string): readonly string[] {
    return this.state(id).logs;
  }

  getStartedAt(id: string): string | undefined {
    const startedAt = this.instances.get(id)?.startedAt;
    return startedAt === undefined ? undefined : new Date(startedAt).toISOString();
  }

  forget(id: string): void {
    this.clearRestart(id);
    this.closeWatcher(id);
    this.restartAttempts.delete(id);
    this.startConfigurations.delete(id);
    this.states.delete(id);
  }

  private async buildLinkedArtifact(
    app: AppRecord,
    output: string,
    tempDirectory: string,
  ): Promise<void> {
    this.appendLog(app, "platform", "Building linked App as a portable Artifact");
    const dependencyRoot = runtimeDependencyRoot(this.resolvedCliPath);
    const nodeModules = existsSync(resolve(dependencyRoot, "node_modules"))
      ? resolve(dependencyRoot, "node_modules")
      : dependencyRoot;
    const child = spawn(process.execPath, [this.resolvedCliPath, "build", "--output", output], {
      cwd: app.sourcePath,
      env: {
        ...normalAppEnvironment(process.env),
        NODE_PATH: nodeModules,
        TMPDIR: tempDirectory,
        TEMP: tempDirectory,
        TMP: tempDirectory,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk) => this.appendLog(app, "platform", String(chunk).trimEnd()));
    child.stderr?.on("data", (chunk) => this.appendLog(app, "stderr", String(chunk).trimEnd()));
    const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
    if (code !== 0) {
      const stderr = latestStderr(this.state(app.id).logs);
      throw new Error(
        `Linked App build failed (${code ?? signal ?? "unknown"})${stderr ? `: ${stderr}` : ""}`,
      );
    }
  }

  async start(
    app: AppRecord,
    slot?: number,
    scheduleOptions?: {
      claim?: { url: string; token: string };
      disable?: boolean;
      runToken?: string;
    },
  ): Promise<void> {
    const previous = this.startConfigurations.get(app.id);
    const effectiveSlot = slot ?? previous?.slot ?? 0;
    const effectiveScheduleClaim = scheduleOptions?.claim ?? previous?.scheduleClaim;
    const disableSchedules = scheduleOptions?.disable ?? previous?.disableSchedules ?? false;
    const scheduleRunToken = scheduleOptions?.runToken ?? previous?.scheduleRunToken;
    this.startConfigurations.set(app.id, {
      slot: effectiveSlot,
      ...(disableSchedules ? { disableSchedules: true } : {}),
      ...(effectiveScheduleClaim ? { scheduleClaim: effectiveScheduleClaim } : {}),
      ...(scheduleRunToken ? { scheduleRunToken } : {}),
    });
    const unrestricted = app.permissions === "*";
    if (unrestricted && !this.allowUnrestrictedApps) {
      throw new Error(
        "Unrestricted App execution is disabled; set allowUnrestrictedApps: true in the Platform configuration",
      );
    }
    this.clearRestart(app.id);
    await this.stop(app.id);
    this.state(app.id).status = "starting";
    this.appendLog(app, "platform", "Starting app instance");
    const port = await availablePort();
    const appDataDirectory = resolve(this.resolvedDataRoot, app.id);
    const appTempDirectory = resolve(appDataDirectory, "tmp");
    mkdirSync(appTempDirectory, { recursive: true });
    const runtimeSourcePath =
      !unrestricted && !app.activeVersionId
        ? resolve(appDataDirectory, "generated", "linked-artifact")
        : app.sourcePath;
    if (runtimeSourcePath !== app.sourcePath) {
      await this.buildLinkedArtifact(app, runtimeSourcePath, appTempDirectory);
    }
    const runtimeReadRoot = runtimeDependencyRoot(this.resolvedCliPath);
    const permissionArgs = unrestricted
      ? []
      : [
          "--permission",
          ...allowPath("--allow-fs-read", runtimeReadRoot),
          ...allowPath("--allow-fs-read", runtimeSourcePath),
          ...allowPath("--allow-fs-read", appDataDirectory),
          ...allowPath("--allow-fs-write", appDataDirectory),
          ...(app.permissions && app.permissions !== "*"
            ? (app.permissions.filesystem?.read ?? []).flatMap((path) =>
                allowPath("--allow-fs-read", path),
              )
            : []),
          ...(app.permissions && app.permissions !== "*"
            ? (app.permissions.filesystem?.write ?? []).flatMap((path) =>
                allowPath("--allow-fs-write", path),
              )
            : []),
          ...(app.permissions && app.permissions !== "*" && app.permissions.childProcess
            ? ["--allow-child-process"]
            : []),
        ];
    const runtimeTools = await this.runtimeTools();
    const child = spawn(
      process.execPath,
      [
        ...permissionArgs,
        this.resolvedCliPath,
        "dev",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        ...(disableSchedules ? ["--disable-schedules"] : []),
      ],
      {
        cwd: runtimeSourcePath,
        env: {
          ...(app.configuredEnvironment ?? {}),
          ...(unrestricted
            ? { ...process.env, ...this.unrestrictedEnvironment }
            : normalAppEnvironment({ ...process.env, ...this.unrestrictedEnvironment })),
          ...(this.environmentForApp ? await this.environmentForApp() : {}),
          ...app.env,
          ...(this.identitySecret ? { NOSRV_IDENTITY_SECRET: this.identitySecret } : {}),
          ...(this.secretsForApp
            ? { NOSRV_APP_SECRETS_JSON: JSON.stringify(await this.secretsForApp(app.id)) }
            : {}),
          ...(Object.keys(runtimeTools).length
            ? {
                NOSRV_PLATFORM_TOOLS_JSON: JSON.stringify(runtimeTools),
              }
            : {}),
          NOSRV_PLATFORM_APP_ID: app.id,
          NOSRV_PLATFORM_INSTANCE_ID: `${app.id}:${effectiveSlot}:${crypto.randomUUID()}`,
          ...(effectiveScheduleClaim
            ? {
                NOSRV_SCHEDULE_CLAIM_URL: effectiveScheduleClaim.url,
                NOSRV_SCHEDULE_CLAIM_TOKEN: effectiveScheduleClaim.token,
              }
            : {}),
          ...(scheduleRunToken ? { NOSRV_SCHEDULE_RUN_TOKEN: scheduleRunToken } : {}),
          ...(!unrestricted ? { NOSRV_BUNDLED_APP: "true" } : {}),
          NOSRV_DATA_DIR: appDataDirectory,
          NOSRV_GENERATED_DIR: resolve(appDataDirectory, "generated"),
          TMPDIR: appTempDirectory,
          TEMP: appTempDirectory,
          TMP: appTempDirectory,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.on("data", (chunk) => {
      const value = String(chunk).trimEnd();
      this.appendLog(app, "stdout", value);
      this.logger.info(`[app:${app.name}] ${value}`);
    });
    child.stderr?.on("data", (chunk) => {
      const value = String(chunk).trimEnd();
      this.appendLog(app, "stderr", value);
      this.logger.error(`[app:${app.name}] ${value}`);
    });
    child.once("exit", (code, signal) => {
      const current = this.instances.get(app.id);
      if (current?.process === child) {
        this.instances.delete(app.id);
        this.state(app.id).status = "failed";
        if (Date.now() - current.startedAt >= 30_000) this.restartAttempts.delete(app.id);
        this.scheduleRestart(app);
      }
      this.appendLog(app, "platform", `Process exited (${code ?? signal ?? "unknown"})`);
      if (code !== 0 && signal !== "SIGTERM")
        this.logger.warn(`[app:${app.name}] exited (${code ?? signal})`);
    });
    const spawnError = new Promise<never>((_resolve, reject) => child.once("error", reject));
    const ready = Promise.race([waitForPort(port, child), spawnError]);
    this.instances.set(app.id, {
      app,
      port,
      process: child,
      ready,
      startedAt: Date.now(),
      slot: effectiveSlot,
    });
    try {
      await ready;
      this.state(app.id).status = "running";
      this.appendLog(app, "platform", `App instance ready on internal port ${port}`);
      this.logger.info(`[app:${app.name}] ready on internal port ${port}`);
      this.watchLinkedApp(app);
    } catch (error) {
      this.instances.delete(app.id);
      this.state(app.id).status = "failed";
      this.appendLog(app, "platform", error instanceof Error ? error.message : String(error));
      child.kill("SIGTERM");
      const stderr = latestStderr(this.state(app.id).logs);
      if (stderr && error instanceof Error) throw new Error(`${error.message}: ${stderr}`);
      throw error;
    }
  }

  async runSchedule(id: string, name: string, token: string): Promise<unknown> {
    const instance = this.instances.get(id);
    if (!instance) throw new Error("App instance is unavailable");
    await instance.ready;
    const response = await fetch(
      `http://127.0.0.1:${instance.port}/_nosrv/runtime/schedules/${encodeURIComponent(name)}/run`,
      { method: "POST", headers: { authorization: `Bearer ${token}` } },
    );
    const result = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      const error = new Error(
        typeof result.error === "string"
          ? result.error
          : `Schedule run failed (${response.status})`,
      );
      Object.assign(error, { status: response.status });
      throw error;
    }
    return result;
  }

  async stop(id: string): Promise<void> {
    this.clearRestart(id);
    this.closeWatcher(id);
    const instance = this.instances.get(id);
    if (!instance) {
      this.state(id).status = "stopped";
      return;
    }
    this.instances.delete(id);
    if (instance.process.exitCode !== null) return;
    instance.process.kill("SIGTERM");
    await new Promise<void>((done) => {
      const timeout = setTimeout(() => {
        instance.process.kill("SIGKILL");
        done();
      }, 3_000);
      instance.process.once("exit", () => {
        clearTimeout(timeout);
        done();
      });
    });
    this.state(id).status = "stopped";
    this.appendLog(instance.app, "platform", "App instance stopped");
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    for (const id of this.restartTimers.keys()) this.clearRestart(id);
    for (const id of this.watchers.keys()) this.closeWatcher(id);
    await Promise.all([...this.instances.keys()].map((id) => this.stop(id)));
    if (this.toolProxy) {
      const { server } = this.toolProxy;
      this.toolProxy = undefined;
      await new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done())),
      );
    }
  }
}
