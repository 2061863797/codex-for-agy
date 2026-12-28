import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config, Mode, TaskInput, ToolResult, StatusInput } from '../types.js';
import { captureCreatedAt, identityState, pidExists } from './identity.js';
import { stopped } from './job.js';
import { absent, bindingFor, coordinate, directory, key, lookup, MAX_COMPLETED_TASKS, overlaps, readTask,
  TASK_ARTIFACTS, taskIdPattern, TaskError, workspace, write, type Launch, type Task } from './store.js';

function failure(e: unknown, taskId?: string): ToolResult {
  return e instanceof TaskError
    ? { status: 'FAILED', errorCode: e.code, error: e.message, taskId }
    : { status: 'FAILED', errorCode: 'STATE_UNAVAILABLE', error: '任务状态不可用，请检查本机目录权限与硬链接支持。', taskId };
}

function fileFor(dir: string, id: string): string {
  if (!taskIdPattern.test(id)) throw new TaskError('TASK_NOT_FOUND', '未找到该任务，请确认原 taskId。');
  return path.join(dir, id);
}

function* records(dir: string, cwd: string, listing = false) {
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.workspace') || !taskIdPattern.test(name.slice(0, -10))) continue;
    const file = path.join(dir, name.slice(0, -10));
    const binding = bindingFor(file);
    if (!binding || !overlaps(cwd, binding.workspaceDir)) continue;
    if (listing && (key(cwd) !== key(binding.workspaceDir) || fs.existsSync(file + '.collected'))) continue;
    if (!listing && process.platform === 'win32' && stopped(file, binding.token)) continue;
    const task = readTask(file);
    if (!task || task.token !== binding.token || task.workspaceDir !== binding.workspaceDir)
      throw new TaskError('TASK_RECORD_INVALID', '无法核对目录占用记录，请检查任务 ' + binding.taskId);
    yield { file, task };
  }
}

function posixGroupStopped(pid: number): boolean {
  try { process.kill(-pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
}

// worker 先持久化结果，再退出。Windows 只有独立观察到整个 Job 退出时才公开终态、允许重新提交。
function observe(file: string, task: Task): Task {
  const windows = process.platform === 'win32';
  const receipt = windows && task.armed && stopped(file, task.token);
  if (task.finishedAt && (receipt || !task.armed || !windows && posixGroupStopped(task.pid))) return task;
  if (!task.finishedAt && !receipt && pidExists(task.pid) && identityState(task.pid, task.createdAt) !== 'EXITED') return task;
  // 读取快照之后 worker 可能刚完成交接或启动 Job，不能据旧记录解除目录互斥。
  const fresh = readTask(file);
  if (!fresh || fresh.token !== task.token) throw new TaskError('TASK_RECORD_INVALID', '任务身份发生变化。');
  if (fresh.revision !== task.revision) return observe(file, fresh);
  if (task.armed && !(windows ? receipt : posixGroupStopped(task.pid))) {
    const overdue = !task.finishedAt || Date.now() - task.finishedAt > 10_000;
    return { ...task, status: 'RUNNING', phase: 'STOPPING', response: undefined,
      errorCode: overdue ? 'PROCESS_TERMINATION_UNCONFIRMED' : undefined,
      error: overdue ? '未能确认进程树已退出，继续保留目录占用。请按原任务 ID 复查。' : undefined };
  }
  if (task.finishedAt) return task;
  const cancelled = fs.existsSync(file + '.cancel');
  const timedOut = !cancelled && task.deadline !== undefined && Date.now() >= task.deadline;
  const status = cancelled ? 'CANCELLED' : timedOut ? 'TIMEOUT' : 'FAILED';
  return { ...task, status, phase: status, revision: task.revision + 1,
    errorCode: status === 'FAILED' ? 'WORKER_INTERRUPTED' : status,
    error: '任务进程已退出，没有收到完整结果。请检查保留的文件与阶段性输出。' };
}

function present(task: Task, summary = false): ToolResult {
  const { pid, token, createdAt, armed, deadline, ...result } = task;
  const elapsedSeconds = Math.max(0, Math.floor(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000));
  if (summary) { delete result.partialResponse; delete result.response; }
  return { ...result, elapsedSeconds };
}

function get(file: string): Task {
  const task = readTask(file);
  if (!task) throw new TaskError('TASK_NOT_FOUND', '未找到该任务，请确认原 taskId。');
  return observe(file, task);
}

function collect(file: string, task: Task, summary = false, signal?: AbortSignal): ToolResult {
  if (task.status !== 'RUNNING' && !summary && !signal?.aborted) {
    try { write(file + '.collected', true, true); } catch { /* 标记失败时仍允许找回原结果。 */ }
  }
  return present(task, summary);
}

function start(config: Config, mode: Mode, input: TaskInput): string {
  const dir = directory(config);
  const cwd = workspace(input.workspace_dir);
  return coordinate(dir, () => {
    for (const { file, task } of records(dir, cwd)) {
      const existing = observe(file, task);
      if (existing.status === 'RUNNING') {
        throw new TaskError(existing.errorCode ?? 'WORKSPACE_BUSY',
          '目录或其父子目录已被占用。请先查询任务 ' + task.taskId + ' 并等待它结束。');
      }
    }
    try { pruneTasks(dir); } catch { /* 清理失败不影响新任务提交。 */ }
    const session = input.conversation_id ? lookup(dir, input.conversation_id, cwd) : undefined;
    const taskId = 'task_' + randomUUID(), file = fileFor(dir, taskId), token = randomUUID();
    const options = { ...input, workspace_dir: cwd, read_only: mode === 'ask',
      auto_approve: mode === 'code' && (input.auto_approve ?? config.defaultAutoApprove),
      model: input.model ?? session?.model ?? config.defaultModel,
      effort: input.effort ?? session?.effort ?? config.defaultEffort };
    const startedAt = Date.now();
    const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url));
    if (!fs.existsSync(workerPath)) throw new TaskError('WORKER_START_FAILED', '缺少任务入口，请重新构建。');
    const args = workerPath.endsWith('.ts') ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : [];
    const launch: Launch = { token, mode, config, input: options };
    if (!write(file + '.launch', launch, true)) throw new TaskError('WORKER_START_FAILED', '任务标识重复。');
    try {
      const worker = spawn(process.execPath, [...args, workerPath, file], {
        detached: true, cwd: path.dirname(workerPath), stdio: 'ignore', windowsHide: true,
        env: { ...process.env, CFA_LAUNCH_TOKEN: token }
      });
      worker.once('error', () => { /* 无 PID 时下方返回启动失败，其他异常由状态查询处理。 */ });
      worker.unref();
      const pid = worker.pid;
      const createdAt = pid ? captureCreatedAt(pid) : undefined;
      if (!pid || process.platform === 'win32' && !createdAt) throw new TaskError('WORKER_START_FAILED', '无法确认任务进程身份。');
      const record: Task = {
        token, taskId, pid, createdAt, armed: false, startedAt, workspaceDir: cwd, mode, revision: 1,
        status: 'RUNNING', phase: 'PREPARING', progress: { files: 0, commands: 0 },
        deadline: input.execution_timeout_minutes ? startedAt + Math.ceil(input.execution_timeout_minutes * 60_000) : undefined,
        model: options.model, effort: options.effort, autoApprove: options.auto_approve,
        readOnly: options.read_only, conversationId: input.conversation_id
      };
      // 只有登记成功且身份匹配，worker 才能读取任务、启动模型。
      if (!write(file + '.json', record, true)) throw new TaskError('WORKER_START_FAILED', '任务记录重复。');
      if (!write(file + '.workspace', { taskId, token, workspaceDir: cwd }, true))
        throw new TaskError('WORKER_START_FAILED', '目录占用记录重复。');
      return file;
    } catch (e) {
      fs.rmSync(file + '.launch', { force: true });
      throw e;
    }
  });
}

export function pruneTasks(dir: string, keep = MAX_COMPLETED_TASKS): number {
  if (!fs.existsSync(dir)) return 0;
  const names = fs.readdirSync(dir).filter(name => name.endsWith('.json') && taskIdPattern.test(name.slice(0, -5)));
  if (names.length <= keep) return 0;
  const completed: { file: string; finished: number }[] = [];
  for (const name of names) {
    const file = path.join(dir, name.slice(0, -5));
    try {
      const task = readTask(file);
      if (!task) continue;
      const observed = observe(file, task);
      if (observed.status === 'RUNNING') continue;
      completed.push({ file, finished: observed.finishedAt ?? observed.startedAt });
    } catch {
      // 损坏的记录保留现场，不当作普通历史缓存清理。
    }
  }
  completed.sort((a, b) => b.finished - a.finished);
  let removed = 0;
  for (const { file } of completed.slice(keep)) {
    for (const suffix of TASK_ARTIFACTS) {
      try { fs.unlinkSync(file + suffix); }
      catch (e) { if (!absent(e)) throw e; }
    }
    removed++;
  }
  return removed;
}

export async function submitTask(config: Config, mode: Mode, input: TaskInput, signal?: AbortSignal): Promise<ToolResult> {
  let file: string | undefined;
  const end = Date.now() + (input.timeout_minutes ?? 0.75) * 60_000;
  try {
    if (signal?.aborted) return { status: 'CANCELLED', errorCode: 'CANCELLED', error: '请求已撤销，任务未提交。' };
    file = start(config, mode, input);
    if (input.async_mode) return present(get(file));
    return await wait(file, end, undefined, signal);
  } catch (e) { return failure(e, file && path.basename(file)); }
}

async function wait(file: string, end: number, input?: StatusInput, signal?: AbortSignal): Promise<ToolResult> {
  const initial = get(file);
  let task = initial;
  while (task.status === 'RUNNING' && !task.errorCode && Date.now() < end && !signal?.aborted) {
    if (input?.wait_for === 'progress' && (initial.phase !== task.phase
      || task.progress.files >= initial.progress.files + 10 || task.progress.commands >= initial.progress.commands + 5)) break;
    if (input?.after_revision !== undefined && task.revision !== input.after_revision) break;
    await sleep(Math.max(1, Math.min(100, end - Date.now())));
    task = get(file);
  }
  return collect(file, task, input?.view === 'summary', signal);
}

export async function taskStatus(config: Config, input: StatusInput, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const dir = directory(config);
    if (input.view === 'tasks') {
      const cwd = workspace(input.workspace_dir!);
      const tasks = [];
      for (const { file, task } of records(dir, cwd, true)) {
        tasks.push(observe(file, task));
      }
      return { status: 'SUCCESS', workspaceDir: cwd,
        tasks: tasks.sort((a, b) => b.startedAt - a.startedAt).map(
          ({ taskId, mode, startedAt, finishedAt, status, phase }) => ({ taskId, mode, startedAt, finishedAt, status, phase })) };
    }
    return await wait(fileFor(dir, input.task_id!), Date.now() + (input.wait_ms ?? 0), input, signal);
  } catch (e) { return failure(e, input.task_id); }
}

export async function cancelTask(config: Config, taskId: string, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const file = fileFor(directory(config), taskId);
    const task = get(file);
    if (task.status !== 'RUNNING') return collect(file, task, false, signal);
    write(file + '.cancel', { token: task.token, time: Date.now() }, true);
    return await wait(file, Date.now() + 18_000, undefined, signal);
  } catch (e) { return failure(e, taskId); }
}
