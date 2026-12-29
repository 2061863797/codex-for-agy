import childProcess from 'node:child_process';
import { windowsBaseEnv, windowsPowerShellPath } from '../shared/env.js';

export type IdentityState = 'ALIVE' | 'EXITED' | 'UNKNOWN';
export const powershellPath = windowsPowerShellPath(process.env);
type ProbeResult = { createdAt?: string; failure?: string };
type Probe = { seq: number; expected?: string; pending?: Promise<string | undefined> };
const cache = new Map<number, ProbeResult & { checkedAt: number }>();
const probes = new Map<number, Probe>();
let probeSeq = 0;
let selfCreatedAt: string | undefined;
export function pidExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
function beginProbe(pid: number, expected?: string): Probe {
  const probe = { seq: ++probeSeq, expected };
  probes.set(pid, probe);
  return probe;
}
function rememberIdentity(pid: number, seq: number, result: ProbeResult): string | undefined {
  // 同步重测、PID 消失或新探测都会使旧序号失效，缓存被淘汰后也不能重新写入。
  if (probes.get(pid)?.seq !== seq) return undefined;
  probes.delete(pid);
  cache.delete(pid); cache.set(pid, { ...result, checkedAt: Date.now() });
  if (cache.size > 1024) cache.delete(cache.keys().next().value!);
  if (pid === process.pid && result.createdAt) selfCreatedAt = result.createdAt;
  return result.createdAt;
}
const probeArgs = ['-NoProfile', '-NonInteractive', '-Command',
  "$ErrorActionPreference='Stop';$PSModuleAutoLoadingPreference='None';$p=[Diagnostics.Process]::GetProcessById([int]$env:CODEX_FOR_AGY_IDENTITY_PID);try{$handle=$p.Handle;[Console]::Out.Write($p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString())}finally{$p.Dispose()}"];
function probeOptions(pid: number) {
  return { windowsHide: true, encoding: 'utf8' as const, timeout: 5000, maxBuffer: 8192,
    env: { ...windowsBaseEnv(process.env), CODEX_FOR_AGY_IDENTITY_PID: String(pid) } };
}
function parseProbe(output: string, onDiagnostic?: (message: string) => void): ProbeResult {
  const createdAt = output.trim();
  if (/^[0-9]{1,30}$/.test(createdAt)) return { createdAt };
  onDiagnostic?.('Windows identity read returned invalid output: ' + createdAt.slice(-8192));
  return { failure: 'INVALID_OUTPUT' };
}
function probeFailure(error: unknown, onDiagnostic?: (message: string) => void): ProbeResult {
  // 存活但无法取得创建标识时，必须保持 UNKNOWN；诊断不改变身份判定。
  const { code, status } = (error ?? {}) as NodeJS.ErrnoException & { status?: number };
  const failure = typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code) ? code : Number.isInteger(status) ? 'EXIT_' + status : 'PROBE_FAILED';
  onDiagnostic?.('Windows identity read failed: ' + String(error));
  return { failure };
}
function probeCreatedAt(pid: number, onDiagnostic?: (message: string) => void): ProbeResult {
  onDiagnostic?.('Windows identity read started: ' + pid);
  try {
    const output = childProcess.execFileSync(powershellPath, probeArgs,
      { ...probeOptions(pid), stdio: ['ignore', 'pipe', onDiagnostic ? 'pipe' : 'ignore'] });
    return parseProbe(output, onDiagnostic);
  } catch (error) { return probeFailure(error, onDiagnostic); }
}
export function captureCreatedAt(pid: number, onDiagnostic?: (message: string) => void, force = false): string | undefined {
  if (process.platform !== 'win32' || !pidExists(pid)) return undefined;
  if (!force && pid === process.pid && selfCreatedAt) return selfCreatedAt;
  const { seq } = beginProbe(pid);
  let result = probeCreatedAt(pid, onDiagnostic);
  // PowerShell 冷启动可能超时。服务和 worker 只在读取自身创建时间时重试一次。
  if (pid === process.pid && result.failure === 'ETIMEDOUT') {
    result = probeCreatedAt(pid, onDiagnostic);
    if (result.failure) result.failure = 'ETIMEDOUT -> ' + result.failure;
  }
  return rememberIdentity(pid, seq, result);
}
export async function captureCreatedAtAsync(pid: number, onDiagnostic?: (message: string) => void, force = false,
  expected?: string): Promise<string | undefined> {
  if (process.platform !== 'win32' || !pidExists(pid)) return undefined;
  if (!force && pid === process.pid && selfCreatedAt) return selfCreatedAt;
  const current = probes.get(pid);
  if (!force && current?.pending && current.expected === expected) {
    onDiagnostic?.('Windows identity read shared: ' + pid);
    return current.pending;
  }
  const probe = beginProbe(pid, expected);
  probe.pending = new Promise<string>((resolve, reject) => {
    onDiagnostic?.('Windows identity read started: ' + pid);
    childProcess.execFile(powershellPath, probeArgs, probeOptions(pid),
      (error, stdout) => error ? reject(error) : resolve(stdout));
  }).then(output => parseProbe(output, onDiagnostic))
    .catch(error => probeFailure(error, onDiagnostic))
    .then(result => rememberIdentity(pid, probe.seq, result));
  return probe.pending;
}
function knownCreatedAt(pid: number): string | undefined {
  return cache.get(pid)?.createdAt ?? captureCreatedAt(pid);
}
export function requireSelfIdentity(): string | undefined {
  const createdAt = knownCreatedAt(process.pid);
  if (process.platform === 'win32' && !createdAt) {
    const reason = cache.get(process.pid)?.failure ?? 'PROBE_UNAVAILABLE';
    throw new Error('PROCESS_IDENTITY_UNAVAILABLE: cannot read this process creation time (' + reason + ')');
  }
  return createdAt;
}
function cachedState(pid: number, expected: string | undefined, heartbeatAt: number | undefined, force: boolean): IdentityState | undefined {
  if (!pidExists(pid)) { cache.delete(pid); probes.delete(pid); return 'EXITED'; }
  if (process.platform !== 'win32') return 'ALIVE';
  if (!expected) return 'UNKNOWN';
  if (force) return;
  if (pid === process.pid && selfCreatedAt) return selfCreatedAt === expected ? 'ALIVE' : 'EXITED';
  const entry = cache.get(pid);
  // 只有此前已经核对的实例，才可利用原 worker 的新心跳省去重复系统查询。
  const matchesExpected = entry?.createdAt === expected;
  const now = Date.now();
  const heartbeatAge = heartbeatAt === undefined ? Infinity : now - heartbeatAt;
  const freshHeartbeat = heartbeatAge >= 0 && heartbeatAge <= 3000;
  const cacheAge = entry ? now - entry.checkedAt : Infinity;
  if (matchesExpected && (freshHeartbeat || cacheAge >= 0 && cacheAge < 5000)) return 'ALIVE';
}
function compareIdentity(pid: number, expected?: string, current?: string): IdentityState {
  if (!current) return pidExists(pid) ? 'UNKNOWN' : 'EXITED';
  return current === expected ? 'ALIVE' : 'EXITED';
}
export function identityState(pid: number, expected?: string, heartbeatAt?: number, force = false, onDiagnostic?: (message: string) => void): IdentityState {
  return cachedState(pid, expected, heartbeatAt, force)
    ?? compareIdentity(pid, expected, captureCreatedAt(pid, onDiagnostic, force));
}
export async function identityStateAsync(pid: number, expected?: string, heartbeatAt?: number, force = false,
  onDiagnostic?: (message: string) => void, signal?: AbortSignal): Promise<IdentityState> {
  const cached = cachedState(pid, expected, heartbeatAt, force);
  if (cached) return cached;
  if (signal?.aborted) return 'UNKNOWN';
  const probe = captureCreatedAtAsync(pid, onDiagnostic, force, expected);
  if (!signal) return compareIdentity(pid, expected, await probe);
  // 单个请求撤销只结束自己的等待，不打断同一 PID 上的其他观察者。
  let abort: () => void;
  const cancelled = new Promise<undefined>(resolve => {
    abort = () => resolve(undefined);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return compareIdentity(pid, expected, await Promise.race([probe, cancelled])); }
  finally { signal.removeEventListener('abort', abort!); }
}
