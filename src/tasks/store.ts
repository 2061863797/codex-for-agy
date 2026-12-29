import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { absolutePath, effortName, modelName } from '../config.js';
import { identityState, requireSelfIdentity } from './identity.js';
import type { Config, Mode, TaskInput } from '../types.js';

const owner = z.object({
  token: z.string().uuid(),
  pid: z.number().int().positive().safe(),
  createdAt: z.string().regex(/^\d+$/).optional()
});
const settings = {
  model: modelName.optional(),
  effort: effortName.optional(),
  workspaceDir: absolutePath
};
export const taskIdPattern = /^task_[0-9a-f-]{36}$/;
export const MAX_COMPLETED_TASKS = 100;
// 进程保护标记先移除，退出凭据保留到正文删除后，清理凭据最后删除。
export const TASK_ARTIFACTS = [
  '.armed', '.launch', '.arming', '.stopping', '.workspace', '.json',
  '.cancel', '.collected', '.log', '.stopped', '.job-error', '.recovered', '.pruning'
] as const;
export const POSIX_SYSTEM_DIRECTORIES = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/var', '/System', '/Library', '/private'] as const;
const session = z.object({ ...settings, conversationId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/) });
const activity = z.object({
  tool: z.string().max(128).optional(), file: z.string().max(2048).optional(), command: z.string().max(512).optional()
}).strict();
const progress = z.object({
  files: z.number().int().nonnegative(), commands: z.number().int().nonnegative(),
  filesRead: z.number().int().nonnegative().optional(), filesChanged: z.number().int().nonnegative().optional(),
  commandsRun: z.number().int().nonnegative().optional(), toolCalls: z.number().int().nonnegative().optional(),
  responseChars: z.number().int().nonnegative().optional(), latestText: z.string().max(4000).optional(),
  progressRevision: z.number().int().nonnegative().optional(), lastOutputAt: z.number().int().optional(),
  lastProgressAt: z.number().int().optional(), lastActivity: activity.optional(),
  recentTools: z.array(z.object({ stepId: z.string().max(256), stepIndex: z.number().int().nonnegative().optional(),
    tool: z.string().max(128).optional(), file: z.string().max(2048).optional(), command: z.string().max(512).optional(),
    state: z.enum(['ACTIVE', 'DONE']), success: z.boolean().optional() }).strict()).max(5).optional()
}).strict();
const record = owner.extend({
  ...settings, taskId: z.string().regex(taskIdPattern), mode: z.enum(['ask', 'code']),
  armed: z.boolean(), startedAt: z.number().int(), deadline: z.number().int().optional(),
  finishedAt: z.number().int().optional(), revision: z.number().int().nonnegative(),
  phase: z.string(), progress,
  autoApprove: z.boolean(), readOnly: z.boolean(), executionStarted: z.boolean().optional(), conversationId: session.shape.conversationId.optional(),
  status: z.enum(['RUNNING','SUCCESS','FAILED','CANCELLED','TIMEOUT']),
  response: z.string().optional(), partialResponse: z.string().optional(),
  error: z.string().optional(), errorCode: z.string().optional(), debugLogPath: z.string().optional(),
  workspaceChanged: z.boolean().optional(), workspaceChangeSummary: z.array(z.string()).optional(),
  executionStatus: z.string().max(128).optional(), processExitCode: z.number().int().optional(),
  usage: z.record(z.unknown()).optional(), exitReason: z.string().max(1024).optional(),
  // 保留 1.0.x 记录中的 CODEX，输出 v3 协议时统一映射为 CLI。
  failureStage: z.enum(['INPUT', 'PREPARING', 'CLI', 'CODEX', 'RESULT', 'STOPPING', 'QUERY']).optional(),
  errorMessage: z.string().max(8192).optional(), nextAction: z.string().max(8192).optional(),
  resumeExample: z.string().max(40000).optional(), managedProcess: z.enum(['NOT_STARTED', 'ALIVE', 'EXITED', 'UNKNOWN']).optional(),
  identityDiagnostic: z.string().max(512).optional(), lastObservedAt: z.number().int().optional(),
  lastOutputAt: z.number().int().optional(), lastProgressAt: z.number().int().optional()
}).strict();
const binding = record.pick({ token: true, taskId: true, workspaceDir: true });
export type Task = z.infer<typeof record>;
export interface Launch { token: string; mode: Mode; config: Config; input: TaskInput }

export class TaskError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function stripExtendedPrefix(p: string): string {
  if (process.platform === 'win32') {
    if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
    return p.replace(/^\\\\\?\\/, '');
  }
  return p;
}

function realOrResolve(value: string): string {
  const full = path.resolve(value);
  try { return stripExtendedPrefix(fs.realpathSync.native(full)); }
  catch { return stripExtendedPrefix(full); }
}

export function validateWorkspaceSafety(dirPath: string): { safe: boolean; reason?: string } {
  const normalized = realOrResolve(dirPath);
  const parsed = path.parse(normalized);

  if (normalized === parsed.root || normalized === parsed.root.slice(0, -1)) {
    return { safe: false, reason: `禁止在磁盘或系统根目录（${normalized}）中执行任务。` };
  }

  const same = (left: string, right: string) =>
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  const home = realOrResolve(os.homedir());
  if (same(normalized, home)) {
    return { safe: false, reason: `禁止直接在用户主目录（${normalized}）中执行任务，请选择项目子目录。` };
  }

  if (process.platform !== 'win32') {
    const blocked = POSIX_SYSTEM_DIRECTORIES.find(dir => normalized === dir || normalized.startsWith(dir + '/'));
    if (blocked) {
      return { safe: false, reason: `目标目录（${normalized}）位于系统目录 ${blocked} 内，禁止执行任务。` };
    }
  } else {
    const lower = normalized.toLowerCase();
    const sysDirs = [
      process.env.WINDIR || process.env.SYSTEMROOT || 'C:\\Windows',
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    ];
    for (const sysDir of sysDirs) {
      const target = realOrResolve(sysDir).toLowerCase();
      if (lower === target || lower.startsWith(target + '\\') || lower.startsWith(target + '/')) {
        return { safe: false, reason: `目标目录（${normalized}）位于 Windows 系统目录或 Program Files 内，禁止执行任务。` };
      }
    }
  }

  return { safe: true };
}

export function workspace(dir: string): string {
  let resolved: string | undefined;
  try {
    if (absolutePath.safeParse(dir).success && fs.statSync(dir).isDirectory()) {
      resolved = stripExtendedPrefix(fs.realpathSync.native(dir));
    }
  } catch { /* 统一报告无效目录，不返回系统调用参数。 */ }
  if (!resolved) throw new TaskError('INVALID_ARGUMENT', 'workspace_dir 必须是已存在且可访问的绝对目录。');
  const safety = validateWorkspaceSafety(resolved);
  if (!safety.safe) throw new TaskError('INVALID_WORKSPACE', safety.reason ?? '禁止在该系统或根目录中执行任务。');
  return resolved;
}

export function key(dir: string): string {
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}
export function overlaps(a: string, b: string): boolean {
  const left = key(a), right = key(b);
  return left === right || left.startsWith(path.join(right, path.sep)) || right.startsWith(path.join(left, path.sep));
}

export function directory(config: Config): string {
  if (!absolutePath.safeParse(config.stateDir).success) throw new TaskError('INVALID_CONFIG', '状态目录必须为绝对路径。');
  const cleanStateDir = stripExtendedPrefix(path.resolve(config.stateDir));
  if (process.platform === 'win32' && cleanStateDir.startsWith('\\\\')) {
    throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC）。');
  }
  const parentStat = fs.lstatSync(config.stateDir, { throwIfNoEntry: false });
  if (parentStat && !parentStat.isDirectory()) {
    throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录不能是符号链接或非目录。');
  }
  const dir = path.join(config.stateDir, 'jobs-v1');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new TaskError('STATE_DIR_UNAVAILABLE', '任务目录不能是链接。');
  const resolved = stripExtendedPrefix(fs.realpathSync.native(dir));
  if (process.platform === 'win32' && resolved.startsWith('\\\\')) {
    throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC）。');
  }
  return resolved;
}

const TRANSIENT_FS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const HARDLINK_ERROR_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EMLINK']);

export function retryIo<T>(action: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return action(); }
    catch (e) {
      if (attempt >= 4 || !TRANSIENT_FS.has((e as NodeJS.ErrnoException)?.code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

export function read(file: string): unknown {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new TaskError('TASK_RECORD_INVALID', '记录必须是普通文件。');
  return JSON.parse(retryIo(() => fs.readFileSync(file, 'utf8')));
}

export const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

// 独占发布用于首条记录和互斥标记，后续更新只由该任务的 worker 原子替换。
export function write(file: string, value: unknown, exclusive = false): boolean {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (exclusive) {
      try { fs.linkSync(temp, file); }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (code === 'EEXIST') return false;
        if (HARDLINK_ERROR_CODES.has(code) || (code !== 'EACCES' && code !== 'ENOENT')) {
          throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持原子硬链接：' + path.dirname(file));
        }
        throw e;
      }
    } else retryIo(() => fs.renameSync(temp, file));
    return true;
  } finally {
    // 非递归 rmSync 不保证应用重试参数，单文件清理仍用 retryIo。
    retryIo(() => fs.rmSync(temp, { force: true, maxRetries: 4, retryDelay: 10 }));
  }
}

export function readTask(file: string): Task | undefined {
  try {
    const data = record.parse(read(file + '.json'));
    if (data.taskId === path.basename(file)) return data;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('TASK_RECORD_INVALID', '任务记录异常，保留现场，核查后再提交。');
}

// 单独登记目录，让无关工作区不用读取历史输出。此记录仅由提交方在启动时发布一次。
export function bindingFor(file: string, suffix: '.workspace' | '.pruning' = '.workspace') {
  try {
    const descriptor = binding.parse(read(file + suffix));
    if (descriptor.taskId === path.basename(file)) return descriptor;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('WORKSPACE_RECORD_INVALID', '无法核验任务所属的工作区，请检查目录登记文件。');
}

export function save(file: string, task: Task): void {
  task.revision++;
  write(file + '.json', record.parse(task));
}

// 正常执行与进程异常退出后的恢复共用同一判定，只有期限前的有效取消优先。
export function stopReason(file: string, task: Task, at = Date.now()): 'CANCELLED' | 'TIMEOUT' | undefined {
  if (fs.existsSync(file + '.cancel')) {
    try {
      const request = read(file + '.cancel') as { token: string; time: number };
      if (request.token === task.token && Number.isSafeInteger(request.time)
        && request.time >= task.startedAt && request.time <= at) {
        return task.deadline !== undefined && request.time >= task.deadline ? 'TIMEOUT' : 'CANCELLED';
      }
    } catch { /* 标记不可读时仍需检查执行期限。 */ }
  }
  if (task.deadline !== undefined && at >= task.deadline) return 'TIMEOUT';
}

const recovery = z.object({
  token: owner.shape.token, revision: record.shape.revision, finishedAt: record.shape.startedAt,
  status: z.enum(['CANCELLED', 'TIMEOUT', 'FAILED'])
}).strict();

// 查询可能晚于历史清理完成。只撤回本次独占创建、且已无正文的标记。
export function writeTaskMarker(file: string, suffix: '.collected' | '.recovered', value: unknown): void {
  const marker = file + suffix;
  if (write(marker, value, true) && !fs.lstatSync(file + '.json', { throwIfNoEntry: false })) {
    retryIo(() => fs.rmSync(marker, { force: true, maxRetries: 4, retryDelay: 10 }));
    throw new TaskError('TASK_RECORD_INVALID', '写入标记时任务正文已移除。');
  }
}

// 仅在确认退出且重新核对过任务版本后调用。并发观察者采用首个原子发布的结论，保留原始正文。
export function recoverExit(file: string, task: Task, receipt: boolean) {
  const marker = file + '.recovered';
  if (!fs.existsSync(marker)) {
    let finishedAt = Date.now();
    if (receipt) {
      const stamp = fs.lstatSync(file + '.stopped', { throwIfNoEntry: false });
      if (!stamp?.isFile()) throw new TaskError('TASK_RECORD_INVALID', '恢复时退出凭据已失效。');
      finishedAt = Math.trunc(stamp.mtimeMs);
    }
    writeTaskMarker(file, '.recovered', { token: task.token, revision: task.revision, finishedAt,
      status: stopReason(file, task, finishedAt) ?? 'FAILED' });
  }
  try {
    const saved = recovery.parse(read(marker));
    if (saved.token === task.token && saved.revision === task.revision) return saved;
  } catch { /* 原件保留供核对。 */ }
  throw new TaskError('TASK_RECORD_INVALID', '异常退出记录与任务不匹配，无法确认恢复结果。');
}

// 锁只覆盖创建记录和会话登记。崩溃恢复需先确认原进程已退出，不能按锁龄强行删除。
export function coordinate<T>(dir: string, action: () => T, depth = 0): T {
  const lock = path.join(dir, 'guard' + '.recovery'.repeat(depth));
  const self = { token: randomUUID(), pid: process.pid, createdAt: requireSelfIdentity() };
  for (let n = 0; n < 80; n++) {
    if (write(lock, self, true)) {
      try { return action(); }
      finally { if (owner.parse(read(lock)).token === self.token) retryIo(() => fs.unlinkSync(lock)); }
    }
    if (n % 10 === 5 && depth < 2) {
      try {
        const previous = owner.parse(read(lock));
        if (identityState(previous.pid, previous.createdAt, undefined, true) === 'EXITED') {
          coordinate(dir, () => {
            if (owner.parse(read(lock)).token === previous.token) retryIo(() => fs.unlinkSync(lock));
          }, depth + 1);
        }
      } catch (e) { if (!absent(e)) throw e; }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new TaskError('LEASE_COORDINATION_BUSY', '其他进程正在登记任务，请稍后再试。');
}

const sessionFile = (dir: string, id: string) => path.join(dir, 'session-' + createHash('sha256').update(id).digest('hex') + '.json');

export function lookup(dir: string, id: string, cwd: string) {
  try {
    const data = session.parse(read(sessionFile(dir, id)));
    if (data.conversationId !== id || key(data.workspaceDir) !== key(cwd)) {
      throw new TaskError('CONVERSATION_WORKSPACE_MISMATCH', '请在会话原目录续接。');
    }
    return data;
  } catch (e) {
    if (e instanceof TaskError) throw e;
    if (absent(e)) throw new TaskError('CONVERSATION_UNKNOWN', '未找到本服务登记的会话。');
    throw new TaskError('CONVERSATION_RECORD_INVALID', '无法核验原会话记录。');
  }
}

export function register(dir: string, task: Task, id: string): void {
  if (task.conversationId && task.conversationId !== id) {
    throw new TaskError('CONVERSATION_MISMATCH', 'Codex 返回的会话与本次任务不匹配。');
  }
  const data = session.parse({ ...task, conversationId: id });
  coordinate(dir, () => {
    const file = sessionFile(dir, id);
    if (fs.existsSync(file)) lookup(dir, id, task.workspaceDir);
    write(file, data);
  });
  task.conversationId = id;
}
