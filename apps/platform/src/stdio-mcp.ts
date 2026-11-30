import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { McpToolDefinition } from "nosrv/runtime/mcp";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class StdioMcpBinding {
  private process?: ChildProcessWithoutNullStreams;
  private initialized?: Promise<void>;
  private requestId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly command: string;
  private readonly args: string[];
  private readonly environment: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly logger: Pick<Console, "warn">;

  constructor(
    command: string,
    args: string[] = [],
    environment: Record<string, string> = {},
    timeoutMs = 15_000,
    logger: Pick<Console, "warn"> = console,
  ) {
    this.command = command;
    this.args = args;
    this.environment = environment;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
  }

  private start(): ChildProcessWithoutNullStreams {
    if (this.process && this.process.exitCode === null) return this.process;
    const child = spawn(this.command, this.args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.environment },
    });
    this.process = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.logger.warn(`stdio MCP returned non-JSON output: ${line.slice(0, 200)}`);
        return;
      }
      if (typeof message.id !== "number") return;
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        const error = message.error as Record<string, unknown>;
        request.reject(
          new Error(`MCP request failed: ${String(error.message ?? "Unknown error")}`),
        );
      } else request.resolve(message.result);
    });
    createInterface({ input: child.stderr }).on("line", (line) =>
      this.logger.warn(`[stdio MCP ${this.command}] ${line}`),
    );
    child.once("error", (error) => this.rejectAll(error));
    child.once("exit", (code, signal) => {
      this.rejectAll(new Error(`stdio MCP exited (${code ?? signal ?? "unknown"})`));
      this.process = undefined;
      this.initialized = undefined;
    });
    return child;
  }

  private rejectAll(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  private rpc(method: string, params: unknown, notification = false): Promise<unknown> {
    const child = this.start();
    if (notification) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
      return Promise.resolve(undefined);
    }
    const id = ++this.requestId;
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return result;
  }

  private async initialize(): Promise<void> {
    this.initialized ??= (async () => {
      await this.rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "nosrv-platform", version: "1" },
      });
      await this.rpc("notifications/initialized", {}, true);
    })();
    return this.initialized;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    await this.initialize();
    const result = (await this.rpc("tools/list", {})) as { tools?: unknown } | undefined;
    if (!result || !Array.isArray(result.tools)) throw new Error("Invalid MCP tools/list result");
    return result.tools as McpToolDefinition[];
  }

  async call(tool: string, arguments_: Record<string, unknown>): Promise<unknown> {
    await this.initialize();
    const result = (await this.rpc("tools/call", { name: tool, arguments: arguments_ })) as
      { content?: unknown } | undefined;
    if (!result || !Array.isArray(result.content)) throw new Error("Invalid MCP tools/call result");
    return result;
  }

  async close(): Promise<void> {
    const child = this.process;
    this.process = undefined;
    this.initialized = undefined;
    if (!child || child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done();
      }, 2_000);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  }
}
