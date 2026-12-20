/**
 * MCP 客户端 — stdio + HTTP transport，工具发现与调用
 *
 * 协议: MCP (Model Context Protocol) JSON-RPC 2.0
 * 参考: https://spec.modelcontextprotocol.io/
 */
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createInterface } from 'node:readline';

// ---- Types ----

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolDef {
  name: string;
  description?: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema: {
    type: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

interface McpServerConfig {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

// ---- Transport abstraction ----

interface McpTransport {
  send(req: JsonRpcRequest, signal?: AbortSignal): Promise<JsonRpcResponse>;
  close(): void;
}

/** HTTP transport (streamable HTTP POST) */
class HttpTransport implements McpTransport {
  constructor(
    private url: string,
    private headers: Record<string, string>,
  ) {}

  async send(req: JsonRpcRequest, signal?: AbortSignal): Promise<JsonRpcResponse> {
    const timeoutSignal = AbortSignal.timeout(30000);
    const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const resp = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.headers,
      },
      body: JSON.stringify(req),
      signal: merged,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`MCP HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }

    return resp.json() as Promise<JsonRpcResponse>;
  }

  close() { /* no-op for HTTP */ }
}

/**
 * Windows stdio MCP server 的启动方式（DEP0190 修复）
 *
 * 旧实现是 `spawn(command, args, { shell: true })`：直接让 cmd.exe 解析参数。两个后果：
 *  1. Node 24 报 DEP0190 —— args 不做转义、只按空格拼接，参数里的空格/引号/`&|<>` 会被
 *     cmd 二次解析，既改变命令语义，也是注入面；
 *  2. 该 API 形态已弃用，未来大版本会移除。
 *
 * 但 Windows 又必须经 cmd.exe 才能解析 `npx` 这类 `.cmd`/`.bat` shim（无 shell 时
 * CreateProcess 只会补 `.exe`，直接 spawn 会 ENOENT），所以不能简单改成 `shell: false`。
 *
 * 因此改为：本模块按 cmd / CommandLineToArgvW 规则给每个参数加引号，拼成**一条**命令行，
 * 再以「单条命令字符串 + shell」启动。参数不再裸露拼接，也不再触发 DEP0190。
 */

/** 给单个 Windows 参数加引号（引号内 cmd 不解析空格与 `& | < > ^ ( )`） */
function quoteWindowsArgument(value: string): string {
  // 反斜杠只在紧跟双引号时才有转义含义：先把这些反斜杠加倍再补 `\"`；
  // 末尾的连续反斜杠同样加倍，否则会转义掉我们补上的收尾引号。
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/** Windows 下单条命令行文本（`cmd.exe /d /s /c` 之后的完整内容） */
export function buildWindowsStdioCommandLine(command: string, args: string[]): string {
  return [command, ...args].map(quoteWindowsArgument).join(' ');
}

/** stdio MCP server 的启动计划；导出以便在任意平台上单测 Windows 分支 */
export interface StdioSpawnPlan {
  file: string;
  args: string[];
  shell: boolean;
}

/**
 * 决定 stdio MCP server 怎么起：
 * Windows —— 转义后拼成单行 + 单条命令字符串走 shell（args 为空，不触发 DEP0190）；
 * 其它平台 —— 直连 spawn，shell: false，参数原样传递。
 */
export function stdioSpawnPlan(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): StdioSpawnPlan {
  if (platform === 'win32') {
    return { file: buildWindowsStdioCommandLine(command, args), args: [], shell: true };
  }
  return { file: command, args, shell: false };
}

/** stdio MCP server 的关闭目标最小接口，便于跨平台单测 */
export interface StdioCloseProcess {
  pid?: number;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

export interface TerminateStdioDeps {
  platform?: NodeJS.Platform;
  taskkill?: (pid: number) => boolean;
}

function runWindowsTaskkill(pid: number): boolean {
  try {
    const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    return result.status === 0 || (result.status !== null && !result.error && result.stdout.length > 0);
  } catch {
    return false;
  }
}

/**
 * 终止 stdio MCP 子进程：
 * Windows 下通过 shell (cmd.exe) 启动，直接 proc.kill() 仅结束 cmd.exe，真实 server 子进程可能残留；
 * 优先使用 taskkill /T /F 终止整棵进程树，失败或无 pid 时回退 proc.kill()。
 */
export function terminateStdioProcess(
  proc: StdioCloseProcess | undefined,
  deps: TerminateStdioDeps = {},
): boolean {
  if (!proc) return false;
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32' && typeof proc.pid === 'number') {
    if ((deps.taskkill ?? runWindowsTaskkill)(proc.pid)) return true;
  }
  try {
    return proc.kill();
  } catch {
    return false;
  }
}

/** stdio transport (subprocess JSON-RPC over stdin/stdout) */
class StdioTransport implements McpTransport {
  private proc: ChildProcess;
  private closed = false;
  private reqId = 0;
  private pending = new Map<number, {
    resolve: (r: JsonRpcResponse) => void;
    reject: (e: Error) => void;
  }>();

  constructor(command: string, args: string[], env?: Record<string, string>) {
    const plan = stdioSpawnPlan(command, args);
    const options: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      shell: plan.shell,
      windowsHide: true,    // 隐藏控制台窗口
    };
    this.proc = spawn(plan.file, plan.args, options);

    // Read newline-delimited JSON from stdout
    const rl = createInterface({ input: this.proc.stdout!, crlfDelay: Infinity });
    rl.on('line', (line: string) => {
      try {
        const resp: JsonRpcResponse = JSON.parse(line);
        const pending = this.pending.get(resp.id);
        if (pending) {
          this.pending.delete(resp.id);
          pending.resolve(resp);
        }
      } catch {
        // stderr or non-JSON output — ignore
      }
    });

    // Log stderr
    this.proc.stderr?.on('data', (data: Buffer) => {
      // MCP servers may log to stderr — silently ignore in production
      if (process.env.SHENLAN_DEBUG === '1') {
        process.stderr.write(`[mcp:stderr] ${data.byteLength} bytes received\n`);
      }
    });

    this.proc.on('error', (err) => {
      // 启动失败时 reject 所有 pending 请求
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();
    });

    this.proc.on('exit', (code) => {
      for (const [, p] of this.pending) {
        p.reject(new Error(`MCP process exited with code ${code}`));
      }
      this.pending.clear();
    });
  }

  async send(req: JsonRpcRequest, signal?: AbortSignal): Promise<JsonRpcResponse> {
    return new Promise((resolve, reject) => {
      const id = req.id;
      this.pending.set(id, { resolve, reject });
      this.proc.stdin!.write(JSON.stringify(req) + '\n');

      // Abort via signal — reject pending and kill process
      if (signal) {
        signal.addEventListener('abort', () => {
          const p = this.pending.get(id);
          if (p) {
            this.pending.delete(id);
            p.reject(new DOMException('Aborted', 'AbortError'));
          }
        }, { once: true });
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    terminateStdioProcess(this.proc);
  }
}

// ---- MCP Client ----

export class McpClient {
  private transport: McpTransport;
  private nextId = 1;
  private _tools: McpToolDef[] = [];
  private _capabilities: string[] = [];
  private _connected = false;

  constructor(private config: McpServerConfig) {
    if (config.transport === 'http') {
      if (!config.url) throw new Error(`MCP server "${config.name}": HTTP transport requires url`);
      // Resolve env:VAR references in headers
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(config.headers || {})) {
        headers[k] = v.startsWith('env:') ? (process.env[v.slice(4)] || '') : v;
      }
      this.transport = new HttpTransport(config.url, headers);
    } else {
      if (!config.command) throw new Error(`MCP server "${config.name}": stdio transport requires command`);
      // 与 HTTP headers 一致：env 值支持 env:VAR 引用，密钥不落配置文件
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(config.env || {})) {
        env[k] = v.startsWith('env:') ? (process.env[v.slice(4)] || '') : v;
      }
      this.transport = new StdioTransport(
        config.command,
        config.args || [],
        env,
      );
    }
  }

  get name() { return this.config.name; }
  get connected() { return this._connected; }
  get tools() { return this._tools; }
  /** initialize 响应里 server 声明的 capabilities（tools/resources/prompts 等） */
  get capabilities() { return this._capabilities; }

  /** 发送 JSON-RPC 请求 */
  private async request(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      params,
    };
    const resp = await this.transport.send(req, signal);
    if (resp.error) {
      throw new Error(`MCP error [${resp.error.code}]: ${resp.error.message}`);
    }
    return resp.result;
  }

  /** 连接到 MCP server 并初始化 */
  async connect(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'shenlan', version: '0.1.0' },
    }) as { serverInfo?: { name: string }; capabilities?: unknown };
    this._connected = true;
    this._capabilities = Object.keys((result.capabilities as Record<string, unknown>) || {});
    if (process.env.SHENLAN_DEBUG === '1') {
      process.stderr.write(`[mcp] Connected to "${this.config.name}" (${result.serverInfo?.name || 'unknown'})\n`);
    }
  }

  /** 列出服务器提供的工具 */
  async listTools(): Promise<McpToolDef[]> {
    const result = await this.request('tools/list') as { tools: McpToolDef[] };
    this._tools = result.tools || [];
    return this._tools;
  }

  /** 调用工具 */
  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
    const result = await this.request('tools/call', { name, arguments: args }, signal) as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    return result;
  }

  /** 断开连接 */
  close(): void {
    this.transport.close();
    this._connected = false;
  }
}

// ---- 导出类型 ----
export type { McpServerConfig, McpToolDef };
