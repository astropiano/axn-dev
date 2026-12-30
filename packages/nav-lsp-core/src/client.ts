/**
 * Minimal LSP client over stdio — JSON-RPC 2.0 framed with Content-Length
 * headers. One client owns one server child process; for the current
 * spawn-per-call model it is created per navigation and shut down after.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface LspClientOptions {
  /** argv — e.g. ["node", "/path/to/cli.mjs", "--stdio"]. */
  command: string[];
  /** Workspace root as a file:// URI. */
  rootUri: string;
  /** Working directory for the server process (usually the root path). */
  cwd: string;
  /** Milliseconds before a single request is abandoned. Default 30s. */
  requestTimeoutMs?: number;
  /** Milliseconds before initialize is abandoned. Default 60s. */
  initTimeoutMs?: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspClient {
  private proc: ChildProcess;
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, Pending>();
  private stderrTail: string[] = [];

  private constructor(proc: ChildProcess) {
    this.proc = proc;
    proc.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
    proc.stderr!.on("data", (chunk: Buffer) => {
      this.stderrTail.push(chunk.toString());
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
  }

  /** Spawn the server and run the initialize handshake. */
  static async start(opts: LspClientOptions): Promise<LspClient> {
    const [cmd, ...args] = opts.command;
    const proc = spawn(cmd, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const client = new LspClient(proc);

    const spawnErr = new Promise<never>((_, reject) => proc.once("error", reject));
    const init = client.request<unknown>(
      "initialize",
      {
        processId: process.pid,
        rootUri: opts.rootUri,
        capabilities: {
          textDocument: {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            references: {},
            implementation: {},
            callHierarchy: {},
          },
          workspace: { symbol: {} },
        },
        workspaceFolders: [{ uri: opts.rootUri, name: opts.cwd }],
      },
      opts.initTimeoutMs ?? 60_000,
    );
    try {
      await Promise.race([init, spawnErr]);
      client.notify("initialized", {});
      return client;
    } catch (err) {
      proc.kill("SIGKILL");
      const tail = client.stderrTail.join("").trim();
      throw new Error(
        `LSP server '${opts.command.join(" ")}' failed to initialize: ${err instanceof Error ? err.message : err}${tail ? `\nstderr: ${tail.slice(-2000)}` : ""}`,
      );
    }
  }

  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no response within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send(message);
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** didOpen a document so position-based requests resolve on most servers. */
  async openDocument(path: string, languageId: string, text: string): Promise<void> {
    this.notify("textDocument/didOpen", {
      textDocument: { uri: pathToUri(path), languageId, version: 1, text },
    });
  }

  /** Orderly shutdown; SIGKILL as fallback. */
  async shutdown(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.killed) return;
    try {
      await this.request("shutdown", null, 5_000).catch(() => undefined);
      this.notify("exit", null);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2_000);
        this.proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    } finally {
      if (this.proc.exitCode === null && !this.proc.killed) this.proc.kill("SIGKILL");
    }
  }

  private send(message: unknown): void {
    if (process.env.LSP_NAV_DEBUG) {
      const m = message as { method?: string; params?: unknown };
      if (m.method) console.error(`[lsp] -> ${m.method} ${JSON.stringify(m.params).slice(0, 200)}`);
    }
    const body = Buffer.from(JSON.stringify(message), "utf-8");
    this.proc.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin!.write(body);
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString("utf-8");
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length)) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf-8");
      this.buffer = this.buffer.subarray(bodyStart + length);
      let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: unknown };
      try {
        message = JSON.parse(body);
      } catch {
        continue;
      }
      if (message.method && message.id !== undefined && message.result === undefined && message.error === undefined) {
        // Server → client request (e.g. workspace/configuration): reply null.
        this.send({ jsonrpc: "2.0", id: message.id, result: null });
        continue;
      }
      if (message.id === undefined) continue; // notification — ignore
      const p = this.pending.get(message.id);
      if (!p) continue;
      this.pending.delete(message.id);
      clearTimeout(p.timer);
      if (process.env.LSP_NAV_DEBUG) console.error(`[lsp] <- id=${message.id} ${JSON.stringify(message.result ?? message.error).slice(0, 300)}`);
      if (message.error) {
        p.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      } else {
        p.resolve(message.result);
      }
    }
  }
}

export function pathToUri(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function uriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  return decodeURIComponent(uri.slice("file://".length));
}
