import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../types.js';

export type Obj = Record<string, unknown>;
export function obj(value: unknown): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
}
export const str = (v: unknown): string => typeof v === 'string' ? v : '';
export function clean(message: string): string {
  return message.replace(/(Bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[已隐藏]')
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, '[已隐藏]').slice(0, 1500);
}
export class CodexError extends Error {
  constructor(public code: string, message: string) { super(clean(message)); }
}

const win = process.platform === 'win32';
function executable(candidate: string): string | undefined {
  if (!path.isAbsolute(candidate)) return;
  if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
}

// 优先运行 npm 安装的原生二进制，避免 .cmd 转义和额外的进程层。
export function findCodex(config: Config): string {
  if (config.codexPath && !executable(config.codexPath))
    throw new CodexError('CODEX_NOT_FOUND', '配置的 codexPath 不存在，请指定 Codex 可执行文件的绝对路径。');
  const paths = (process.env.PATH ?? '').split(path.delimiter).map(p => p.replace(/^"|"$/g, ''));
  if (win && process.env.APPDATA) paths.push(path.join(process.env.APPDATA, 'npm'));
  if (config.codexPath && (!win || !/\.(cmd|ps1)$/i.test(config.codexPath))) return config.codexPath;
  for (const dir of (config.codexPath ? [path.dirname(config.codexPath)] : paths)) {
    if (!path.isAbsolute(dir)) continue;
    const direct = executable(path.join(dir, win ? 'codex.exe' : 'codex'));
    if (direct) return direct;
    if (!win) continue;
    const pkg = path.join(dir, 'node_modules', '@openai', 'codex');
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const native = executable(path.join(pkg, 'node_modules', '@openai', 'codex-win32-' + process.arch,
      'vendor', arch + '-pc-windows-msvc', 'bin', 'codex.exe'));
    if (native) return native;
    const entry = executable(path.join(pkg, 'bin', 'codex.js'));
    if (entry) return entry;
  }
  throw new CodexError('CODEX_NOT_FOUND', '未找到 Codex。请安装 Codex CLI，或将 codexPath 指向 codex.exe 或官方 Node.js 入口。');
}

interface Pending {
  resolve: (r: Obj) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const clientVersion: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export class Rpc {
  readonly bin: string;
  private child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private lastError = '';
  private closed: Promise<void>;
  private broken?: Error;
  onEvent?: (method: string, params: Obj) => void;
  onFailure?: (e: Error) => void;

  constructor(config: Config, cwd: string) {
    this.bin = findCodex(config);
    const js = /\.[cm]?js$/i.test(this.bin);
    const args = ['app-server', '--stdio'];
    for (const name of ['apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2', 'mcp_connection_sharing']) {
      args.push('-c', 'features.' + name + '=false');
    }
    const env = { ...process.env };
    for (const key of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_MCP_PARENT_PID', 'CODEX_MCP_PARENT_BINDING',
      'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[key];
    // 独立 CLI 没有桌面端的进程代理，使用它自带的原生沙箱启动器。
    if (win && !this.bin.toLowerCase().includes('\\windowsapps\\')) {
      delete env.CODEX_WINDOWS_REGISTERED_CORE;
      delete env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY;
      delete env.CODEX_APP_RUNTIME_CLI_PATH;
    }
    env.CODEX_FOR_AGY_CHILD = '1';
    this.child = spawn(js ? process.execPath : this.bin, js ? [this.bin, ...args] : args, {
      cwd, windowsHide: true, stdio: 'pipe', shell: false, env
    });
    const child = this.child;
    const failed = (err: Error) => this.fail(new CodexError('APP_SERVER_IO', err.message));
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stderr.on('error', failed);
    child.stderr.setEncoding('utf8').on('data', (s: string) => {
      this.lastError = (this.lastError + s).slice(-2048);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', failed);
    lines.on('line', line => {
      try { this.receive(obj(JSON.parse(line))); }
      catch (err) { this.fail(err instanceof CodexError ? err : new CodexError('INVALID_PROTOCOL', 'App Server 返回了无法解析的消息。')); }
    });
    this.closed = new Promise(resolve => {
      child.once('close', (code, signal) => {
        const detail = this.lastError.split(/\r?\n/).filter(s => /^error[: ]/i.test(s)).at(-1);
        this.fail(new CodexError('APP_SERVER_EXIT', 'App Server 提前退出 (' + (signal ?? code) + ')。' + (detail ?? '请检查登录状态、版本和工作目录。')));
        resolve();
      });
    });
  }

  private fail(error: Error): void {
    if (this.broken) return;
    this.broken = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.onFailure?.(error);
  }

  private send(payload: Obj): void {
    if (this.broken) throw this.broken;
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  private receive(msg: Obj): void {
    if (typeof msg.method === 'string') {
      const params = obj(msg.params);
      // 任何需要用户回答的请求都不能由桥代为放行。
      if (msg.id != null) {
        const method = msg.method;
        const result = method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' }
          : method === 'mcpServer/elicitation/request' ? { action: 'decline', content: null }
          : /^(item\/commandExecution|item\/fileChange)\/requestApproval$/.test(method) ? { decision: 'decline' }
          : undefined;
        this.send(result ? { id: msg.id, result } : { id: msg.id, error: { code: -32601, message: 'Interactive request unsupported' } });
        this.onEvent?.('bridge/blocked', { request: method });
      } else this.onEvent?.(msg.method, params);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const request = this.pending.get(msg.id);
    if (!request) return;
    this.pending.delete(msg.id);
    clearTimeout(request.timer);
    if (msg.error) request.reject(new CodexError('APP_SERVER_RPC', str(obj(msg.error).message) || '请求失败'));
    else request.resolve(obj(msg.result));
  }

  call(method: string, params: Obj, timeout = 30_000): Promise<Obj> {
    if (this.broken) return Promise.reject(this.broken);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexError('APP_SERVER_TIMEOUT', method + ' 等待响应超时。请检查原任务，不要重复提交。'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }

  async start(): Promise<string> {
    const init = await this.call('initialize', { clientInfo: { name: 'codex-for-agy', version: clientVersion, title: 'Codex for agy' } });
    this.send({ method: 'initialized', params: {} });
    return str(init.userAgent).split(' ').slice(0, 3).join(' ');
  }

  async *list(method: string, params: Obj): AsyncGenerator<Obj> {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.call(method, { ...params, cursor, limit: 100 });
      if (!Array.isArray(result.data)) throw new CodexError('INVALID_PROTOCOL', method + ' 未返回有效列表。');
      for (const entry of result.data) yield obj(entry);
      cursor = str(result.nextCursor);
      if (cursor && (seen.has(cursor) || seen.size >= 100))
        throw new CodexError('INVALID_CURSOR', method + ' 的分页游标重复或超出上限。');
      seen.add(cursor);
    } while (cursor);
  }

  async close(): Promise<void> {
    this.onFailure = undefined;
    this.onEvent = undefined;
    this.child.stdin.end();
    await Promise.race([this.closed, delay(1800, undefined, { ref: false })]);
    if (this.child.exitCode === null && this.child.signalCode === null && this.child.pid) {
      this.child.kill('SIGKILL');
      await Promise.race([this.closed, delay(1200, undefined, { ref: false })]);
    }
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.stdin.destroy();
  }
}
