import childProcess from 'node:child_process';
import path from 'node:path';

export type IdentityState = 'ALIVE' | 'EXITED' | 'UNKNOWN';
export const powershellPath = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const cache = new Map<number, { createdAt?: string; checkedAt: number; failure?: string }>();
let selfCreatedAt: string | undefined;
export function pidExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
export function rememberIdentity(pid: number, createdAt?: string, failure?: string): void {
  cache.delete(pid); cache.set(pid, { createdAt, checkedAt: Date.now(), failure });
  if (cache.size > 1024) cache.delete(cache.keys().next().value!);
  if (pid === process.pid && createdAt) selfCreatedAt = createdAt;
}
// 只描述刚刚判为 UNKNOWN 的那次核对，不额外探测，也不返回 PowerShell 命令或输出。
export function identityDiagnostic(pid: number, expected?: string): string {
  const reason = expected ? cache.get(pid)?.failure ?? 'PROBE_UNAVAILABLE' : 'MISSING_CREATION_TIME';
  return 'pid=' + pid + ' ' + reason;
}
function probeCreatedAt(pid: number, onDiagnostic?: (message: string) => void) {
  onDiagnostic?.('Windows identity read started: ' + pid);
  try {
    const output = childProcess.execFileSync(powershellPath, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop';$p=[Diagnostics.Process]::GetProcessById([int]$env:CODEX_FOR_AGY_IDENTITY_PID);try{$handle=$p.Handle;[Console]::Out.Write($p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString())}finally{$p.Dispose()}"],
    { windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 8192, stdio: ['ignore', 'pipe', onDiagnostic ? 'pipe' : 'ignore'],
      env: { ...process.env, CODEX_FOR_AGY_IDENTITY_PID: String(pid) } }).trim();
    if (/^[0-9]{1,30}$/.test(output)) return { createdAt: output };
    onDiagnostic?.('Windows identity read returned invalid output: ' + output.slice(-8192));
    return { failure: 'INVALID_OUTPUT' };
  } catch (error) {
    // 存活但无法取得创建标识时，必须保持 UNKNOWN；诊断不改变身份判定。
    const { code, status } = error as NodeJS.ErrnoException & { status?: number };
    const failure = code && /^[A-Z0-9_]{1,48}$/.test(code) ? code : Number.isInteger(status) ? 'EXIT_' + status : 'PROBE_FAILED';
    onDiagnostic?.('Windows identity read failed: ' + String(error));
    return { failure };
  }
}
export function captureCreatedAt(pid: number, onDiagnostic?: (message: string) => void): string | undefined {
  if (process.platform !== 'win32' || !pidExists(pid)) return undefined;
  if (pid === process.pid && selfCreatedAt) return selfCreatedAt;
  let result = probeCreatedAt(pid, onDiagnostic);
  // PowerShell 冷启动可能超时。服务和 worker 只在读取自身创建时间时重试一次。
  if (pid === process.pid && result.failure === 'ETIMEDOUT') {
    result = probeCreatedAt(pid, onDiagnostic);
    if (result.failure) result.failure = 'ETIMEDOUT -> ' + result.failure;
  }
  rememberIdentity(pid, result.createdAt, result.failure);
  return result.createdAt;
}
export function knownCreatedAt(pid: number): string | undefined {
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
export function identityState(pid: number, expected?: string, heartbeatAt?: number, force = false, onDiagnostic?: (message: string) => void): IdentityState {
  if (!pidExists(pid)) { cache.delete(pid); return 'EXITED'; }
  if (process.platform !== 'win32') return 'ALIVE';
  if (!expected) return 'UNKNOWN';
  if (pid === process.pid && selfCreatedAt) return selfCreatedAt === expected ? 'ALIVE' : 'EXITED';
  const entry = cache.get(pid);
  // 只有此前已经核对的实例，才可利用原 worker 的新心跳省去重复系统查询。
  const heartbeatAge = heartbeatAt === undefined ? Infinity : Date.now() - heartbeatAt;
  const freshHeartbeat = entry?.createdAt === expected && heartbeatAge >= 0 && heartbeatAge <= 3000;
  const cacheAge = entry ? Date.now() - entry.checkedAt : Infinity;
  const current = !force && entry && (freshHeartbeat || cacheAge >= 0 && cacheAge < 1000)
    ? entry.createdAt : captureCreatedAt(pid, onDiagnostic);
  if (!current) return pidExists(pid) ? 'UNKNOWN' : 'EXITED';
  return current === expected ? 'ALIVE' : 'EXITED';
}
