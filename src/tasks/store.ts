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
export const TASK_ARTIFACTS = [
  '.workspace', '.json', '.launch', '.cancel', '.collected',
  '.log', '.arming', '.armed', '.stopping', '.stopped', '.job-error'
] as const;
export const POSIX_SYSTEM_DIRECTORIES = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/var', '/System', '/Library', '/private'] as const;
const session = z.object({ ...settings, conversationId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/) });
const record = owner.extend({
  ...settings, taskId: z.string().regex(taskIdPattern), mode: z.enum(['ask', 'code']),
  armed: z.boolean(), startedAt: z.number().int(), deadline: z.number().int().optional(),
  finishedAt: z.number().int().optional(), revision: z.number().int().nonnegative(),
  phase: z.string(), progress: z.object({ files: z.number(), commands: z.number() }),
  autoApprove: z.boolean(), readOnly: z.boolean(), conversationId: session.shape.conversationId.optional(),
  status: z.enum(['RUNNING','SUCCESS','FAILED','CANCELLED','TIMEOUT']),
  response: z.string().optional(), partialResponse: z.string().optional(),
  error: z.string().optional(), errorCode: z.string().optional(), debugLogPath: z.string().optional(),
  workspaceChanged: z.boolean().optional(), workspaceChangeSummary: z.array(z.string()).optional()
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

function retryIo<T>(action: () => T): T {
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
  } finally { fs.rmSync(temp, { force: true }); }
}

export function readTask(file: string): Task | undefined {
  try {
    const data = record.parse(read(file + '.json'));
    if (data.taskId === path.basename(file)) return data;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('TASK_RECORD_INVALID', '任务记录异常，保留现场，核查后再提交。');
}

// 单独登记目录，让无关工作区不用读取历史输出。此记录仅由提交方在启动时发布一次。
export function bindingFor(file: string) {
  try {
    const descriptor = binding.parse(read(file + '.workspace'));
    if (descriptor.taskId === path.basename(file)) return descriptor;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('WORKSPACE_RECORD_INVALID', '无法核验任务所属的工作区，请检查目录登记文件。');
}

export function save(file: string, task: Task): void {
  task.revision++;
  write(file + '.json', record.parse(task));
}

// 锁只覆盖创建记录和会话登记。崩溃恢复需先确认原进程已退出，不能按锁龄强行删除。
export function coordinate<T>(dir: string, action: () => T, depth = 0): T {
  const lock = path.join(dir, 'guard' + '.recovery'.repeat(depth));
  const self = { token: randomUUID(), pid: process.pid, createdAt: requireSelfIdentity() };
  for (let n = 0; n < 80; n++) {
    if (write(lock, self, true)) {
      try { return action(); }
      finally { if (owner.parse(read(lock)).token === self.token) fs.unlinkSync(lock); }
    }
    if (n % 10 === 5 && depth < 2) {
      try {
        const previous = owner.parse(read(lock));
        if (identityState(previous.pid, previous.createdAt, undefined, true) === 'EXITED') {
          coordinate(dir, () => {
            if (owner.parse(read(lock)).token === previous.token) fs.unlinkSync(lock);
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
