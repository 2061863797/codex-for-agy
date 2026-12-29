import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config, Mode, TaskInput, ToolResult, StatusInput, WaitInput } from '../types.js';
import { clean, DEBUG_LOG_SOFT_LIMIT, HEARTBEAT_INTERVAL_MS, MAX_DEBUG_LOG_BYTES,
  MAX_DEBUG_LOG_PATH_CHARS } from '../shared/sanitize.js';
import { captureCreatedAt, identityState, pidExists } from './identity.js';
import { confirmedJobPair, stopped } from './job.js';
import { absent, bindingFor, coordinate, directory, key, lookup, MAX_COMPLETED_TASKS, overlaps, readTask, recoverExit,
  TASK_ARTIFACTS, taskIdPattern, TaskError, workspace, write, writeTaskMarker, type Launch, type Task } from './store.js';

function failure(e: unknown, taskId?: string): ToolResult {
  return e instanceof TaskError
    ? { status: 'FAILED', errorCode: e.code, error: e.message, taskId }
    : { status: 'FAILED', errorCode: 'STATE_UNAVAILABLE', error: '任务状态不可用，请检查本机目录权限与硬链接支持。', taskId };
}

function fileFor(dir: string, id: string): string {
  if (!taskIdPattern.test(id)) throw new TaskError('TASK_NOT_FOUND', '未找到该任务，请确认原 taskId。');
  return path.join(dir, id);
}

const indexSuffixes = ['.workspace', '.json', '.armed', '.pruning'];
const handoffSuffixes = ['.launch', '.arming', '.stopping'];

function hasAny(file: string, suffixes: readonly string[]): boolean {
  return suffixes.some(suffix => fs.lstatSync(file + suffix, { throwIfNoEntry: false }));
}

function preparing(task: Task): boolean {
  return task.revision === 1 && !task.armed && task.status === 'RUNNING'
    && task.phase === 'PREPARING' && task.finishedAt === undefined;
}

function cleanupTicket(file: string, missingBinding: boolean): boolean {
  if (!missingBinding || hasAny(file, handoffSuffixes)) return false;
  const ticket = bindingFor(file, '.pruning');
  if (!ticket) return false;
  if (hasAny(file, ['.armed'])) throw new TaskError('WORKSPACE_RECORD_INVALID',
    '无法核验任务所属的工作区，请检查任务 ' + path.basename(file));
  if (!hasAny(file, ['.stopped']) || stopped(file, ticket.token)) return true;
  throw new TaskError('WORKSPACE_RECORD_INVALID', '无法核验任务所属的工作区，请检查任务 ' + path.basename(file));
}

// 仅扫描时允许从完整任务恢复目录信息，worker 启动仍必须核验原始登记。
function scanBinding(file: string, listing: boolean) {
  const id = path.basename(file);
  let missing = false;
  try {
    const binding = bindingFor(file);
    if (binding) return binding;
    missing = true;
  } catch (e) {
    if (!(e instanceof TaskError) || e.code !== 'WORKSPACE_RECORD_INVALID') throw e;
  }
  try {
    const task = readTask(file);
    // 登记发布前的初始记录尚未接单。提交侧仍然检查活着的 worker。
    if (task && listing && missing && preparing(task) && !hasAny(file, ['.armed', '.arming'])
      && (hasAny(file, ['.launch', '.pruning']) || !pidExists(task.pid))) return;
    if (task) return task;
    if (cleanupTicket(file, missing)) return;
    if (missing && !hasAny(file, handoffSuffixes) && confirmedJobPair(file)) return;
  } catch (e) {
    if (!(e instanceof TaskError) || e.code !== 'TASK_RECORD_INVALID') throw e;
    // 回收期间正文可能仍被独占。凭据只用于确定所属目录，重叠任务仍要核验正文。
    if (missing && !hasAny(file, ['.armed', ...handoffSuffixes])) {
      const ticket = bindingFor(file, '.pruning');
      if (ticket) return ticket;
    }
  }
  // 登记晚于启动参数和任务记录。只剩损坏的孤立登记时保留原件，不占用其他目录。
  if (fs.lstatSync(file + '.workspace', { throwIfNoEntry: false })?.isFile()
    && !TASK_ARTIFACTS.some(suffix => suffix !== '.workspace' && fs.lstatSync(file + suffix, { throwIfNoEntry: false }))) return;
  throw new TaskError('WORKSPACE_RECORD_INVALID', '无法核验任务所属的工作区，请检查任务 ' + id);
}

function* records(dir: string, cwd: string, listing = false) {
  const ids = new Set<string>();
  for (const name of fs.readdirSync(dir)) {
    const suffix = path.extname(name);
    if (!indexSuffixes.includes(suffix)) continue;
    const id = name.slice(0, -suffix.length);
    if (taskIdPattern.test(id)) ids.add(id);
  }
  for (const id of ids) {
    const file = path.join(dir, id);
    try {
      const binding = scanBinding(file, listing);
      if (!binding || !overlaps(cwd, binding.workspaceDir)) continue;
      if (listing && (key(cwd) !== key(binding.workspaceDir) || fs.existsSync(file + '.collected'))) continue;
      if (!listing && process.platform === 'win32' && stopped(file, binding.token)) continue;
      const task = readTask(file);
      if (!task || task.token !== binding.token || task.workspaceDir !== binding.workspaceDir)
        throw new TaskError('TASK_RECORD_INVALID', '无法核对目录占用记录，请检查任务 ' + binding.taskId);
      yield observe(file, task);
    } catch (e) {
      // 无锁列举期间，清理可能发生在登记、任务或退出凭据的任一次读取前。
      // 只跳过已处于合法清理收尾或已从当前索引完全消失的任务。提交时持有登记锁，仍严格核验占用。
      if (listing && e instanceof TaskError && (e.code === 'WORKSPACE_RECORD_INVALID' || e.code === 'TASK_RECORD_INVALID')
        && ((!hasAny(file, ['.workspace', '.json']) && cleanupTicket(file, true)) || !hasAny(file, indexSuffixes))) continue;
      throw e;
    }
  }
}

function posixGroupStopped(pid: number): boolean {
  try { process.kill(-pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
}

// worker 先持久化结果，再退出。Windows 只有独立观察到整个 Job 退出时才公开终态、允许重新提交。
// 进程无完整结果即退出时，通过 recoverExit() 首次原子写 .recovered 固化恢复结论，后续重读保持幂等。
function observe(file: string, task: Task): Task {
  const windows = process.platform === 'win32';
  const receipt = windows && task.armed && stopped(file, task.token);
  // worker 停写后仍有两次可见变化。退出待确认和确认退出各占一个版本，不回写旧记录。
  const terminalRevision = task.revision + (task.armed ? 2 : 1);
  if (task.finishedAt !== undefined && (receipt || !task.armed || !windows && posixGroupStopped(task.pid))) {
    return task.armed ? { ...task, revision: terminalRevision } : task;
  }
  if (task.finishedAt === undefined && !receipt) {
    const identity = identityState(task.pid, task.createdAt);
    if (identity === 'ALIVE') return task;
    if (identity === 'UNKNOWN') return { ...task, managedProcess: 'UNKNOWN' };
  }
  // 读取快照之后 worker 可能刚完成交接或启动 Job，不能据旧记录解除目录互斥。
  const fresh = readTask(file);
  if (!fresh || fresh.token !== task.token) throw new TaskError('TASK_RECORD_INVALID', '任务身份发生变化。');
  if (fresh.revision !== task.revision) return observe(file, fresh);
  if (task.armed && !(windows ? receipt : posixGroupStopped(task.pid))) {
    const overdue = task.finishedAt === undefined || Date.now() - task.finishedAt > 10_000;
    return { ...task, status: 'RUNNING', phase: 'STOPPING', executionStatus: 'STOPPING', managedProcess: 'UNKNOWN',
      revision: task.revision + Number(overdue), response: undefined, finishedAt: undefined, errorMessage: undefined,
      failureStage: overdue ? 'STOPPING' : undefined,
      errorCode: overdue ? 'PROCESS_TERMINATION_UNCONFIRMED' : undefined,
      error: overdue ? '未能确认进程树已退出，继续保留目录占用。请按原任务 ID 复查。' : undefined };
  }
  if (task.finishedAt !== undefined) return { ...task, revision: terminalRevision };
  const { status, finishedAt } = recoverExit(file, task, receipt);
  const errorCode = status === 'FAILED' ? 'WORKER_INTERRUPTED' : status;
  return { ...task, status, phase: status, finishedAt, lastObservedAt: finishedAt, revision: terminalRevision, errorCode,
    executionStatus: errorCode, errorMessage: undefined, managedProcess: 'EXITED',
    error: '任务进程已退出，没有收到完整结果。请检查保留的文件与阶段性输出。' };
}

function present(task: Task, summary = false): ToolResult {
  const { pid, token, createdAt, armed, deadline, ...result } = task;
  const elapsedSeconds = Math.max(0, Math.floor(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000));
  if (result.error) result.error = clean(result.error);
  if (result.errorMessage) result.errorMessage = clean(result.errorMessage);
  let rawLog: ToolResult | undefined;
  if (typeof result.debugLogPath === 'string') {
    if (result.debugLogPath.length > MAX_DEBUG_LOG_PATH_CHARS) {
      throw new TaskError('TASK_RECORD_INVALID', '诊断日志路径超出长度上限。');
    }
    if (!summary) {
      let writtenBytes = 0;
      try {
        const stat = fs.lstatSync(result.debugLogPath, { throwIfNoEntry: false });
        if (stat?.isFile()) writtenBytes = stat.size;
      } catch { /* 日志文件可能已被清理。 */ }
      rawLog = {
        path: result.debugLogPath, maxBytes: MAX_DEBUG_LOG_BYTES, writtenBytes,
        truncated: writtenBytes >= DEBUG_LOG_SOFT_LIMIT
      };
    }
  }
  if (summary) { delete result.partialResponse; delete result.response; }
  return { ...result, ...(rawLog ? { rawLog } : {}), elapsedSeconds, deadlineAt: deadline, ...(summary ? { summary: true } : {}) };
}

function get(file: string): Task & { resumeAvailable?: false } {
  const task = readTask(file);
  if (!task) throw new TaskError('TASK_NOT_FOUND', '未找到该任务，请确认原 taskId。');
  const observed = observe(file, task);
  // 进度可能先于会话登记落盘。异常退出后保留线程 ID 供核查，只为能在原目录查到的会话生成续接示例。
  if (task.finishedAt === undefined && observed.finishedAt !== undefined
    && observed.status !== 'SUCCESS' && observed.conversationId) {
    try { lookup(path.dirname(file), observed.conversationId, observed.workspaceDir); }
    catch { return { ...observed, resumeAvailable: false }; }
  }
  return observed;
}

function collect(file: string, task: Task, summary = false, signal?: AbortSignal,
  validate?: (result: ToolResult) => void): ToolResult {
  const result = present(task, summary);
  if (task.status !== 'RUNNING' && !summary && !signal?.aborted) {
    validate?.(result);
    try { writeTaskMarker(file, '.collected', true); } catch { /* 标记失败时仍允许找回原结果。 */ }
  }
  return result;
}

function start(config: Config, mode: Mode, input: TaskInput): string {
  const dir = directory(config);
  const cwd = workspace(input.workspace_dir);
  return coordinate(dir, () => {
    for (const existing of records(dir, cwd)) {
      if (existing.status === 'RUNNING') {
        throw new TaskError(existing.errorCode ?? 'WORKSPACE_BUSY',
          '目录或其父子目录已被占用。请先查询任务 ' + existing.taskId + ' 并等待它结束。');
      }
    }
    try { pruneTasks(dir); } catch { /* 清理失败不影响新任务提交。 */ }
    const session = input.conversation_id ? lookup(dir, input.conversation_id, cwd) : undefined;
    const taskId = 'task_' + randomUUID(), file = fileFor(dir, taskId), token = randomUUID();
    const registration = { taskId, token, workspaceDir: cwd };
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
    let created = false;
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
        status: 'RUNNING', phase: 'PREPARING', progress: {
          files: 0, commands: 0, filesRead: 0, filesChanged: 0, commandsRun: 0, toolCalls: 0,
          responseChars: 0, progressRevision: 0, lastProgressAt: startedAt, recentTools: []
        }, executionStatus: 'PREPARING', managedProcess: 'NOT_STARTED', executionStarted: false, lastObservedAt: startedAt,
        deadline: input.execution_timeout_minutes ? startedAt + Math.ceil(input.execution_timeout_minutes * 60_000) : undefined,
        model: options.model, effort: options.effort, autoApprove: options.auto_approve,
        readOnly: options.read_only, conversationId: input.conversation_id
      };
      // 只有登记成功且身份匹配，worker 才能读取任务、启动模型。
      created = write(file + '.json', record, true);
      if (!created) throw new TaskError('WORKER_START_FAILED', '任务记录重复。');
      if (!write(file + '.workspace', registration, true))
        throw new TaskError('WORKER_START_FAILED', '目录占用记录重复。');
      return file;
    } catch (e) {
      // 发布硬链接之后清理临时文件也可能报错。已经提交给 worker 的任务仍按原 ID 返回。
      if (created) {
        try {
          const published = bindingFor(file);
          if (published?.token === token && published.workspaceDir === cwd) return file;
        } catch { /* 登记不明时保留任务记录。 */ }
      }
      try {
        fs.rmSync(file + '.launch', { force: true });
        if (!hasAny(file, ['.armed', '.arming', '.stopping'])) {
          const pending = readTask(file);
          if (pending?.token === token && pending.workspaceDir === cwd && preparing(pending)) {
            created = true;
            fs.unlinkSync(file + '.json');
          }
        }
      } catch (rollbackError) {
        if (!created && !hasAny(file, ['.json'])) throw rollbackError;
        // Windows 可能同时锁住正文。保留原始提交错误，下次核对本次身份和进程退出后再清理。
        if (!absent(rollbackError)) {
          try { write(file + '.pruning', registration, true); }
          catch { /* 保留原始提交错误。 */ }
        }
      }
      throw e;
    }
  });
}

export function pruneTasks(dir: string, keep = MAX_COMPLETED_TASKS): number {
  if (!fs.existsSync(dir)) return 0;
  const ids = new Set<string>(), pending = new Set<string>();
  for (const name of fs.readdirSync(dir)) {
    const suffix = path.extname(name);
    if (suffix !== '.json' && suffix !== '.pruning') continue;
    const id = name.slice(0, -suffix.length);
    if (!taskIdPattern.test(id)) continue;
    ids.add(id);
    if (suffix === '.pruning') pending.add(id);
  }
  if (!pending.size && ids.size <= keep) return 0;
  const completed: { file: string; finished: number; token: string; workspaceDir: string }[] = [];
  const resume: string[] = [];
  let firstError: unknown;
  for (const id of ids) {
    const file = path.join(dir, id);
    try {
      const ticket = pending.has(id) ? bindingFor(file, '.pruning') : undefined;
      const task = readTask(file);
      const binding = bindingFor(file);
      if (!task) {
        // 正文已删除，只有本服务预先登记的清理任务才可继续删除附属文件。
        if (ticket && !binding && !hasAny(file, ['.armed', ...handoffSuffixes])
          && (!hasAny(file, ['.stopped']) || stopped(file, ticket.token))) resume.push(file);
        continue;
      }
      if (binding && (task.token !== binding.token || task.workspaceDir !== binding.workspaceDir)) continue;
      if (ticket && (task.token !== ticket.token || task.workspaceDir !== ticket.workspaceDir)) continue;
      if (process.platform === 'win32' && hasAny(file, ['.armed']) && !confirmedJobPair(file, task.token)) continue;
      // 兼容旧版在删除登记后中断的清理。缺少登记和清理凭据时必须有可核验的退出凭据。
      if (!binding && !ticket && !(process.platform === 'win32' && task.armed && stopped(file, task.token)
        && !hasAny(file, ['.armed', ...handoffSuffixes]))) continue;
      const observed = observe(file, task);
      if (observed.status === 'RUNNING') continue;
      if (ticket) resume.push(file);
      else completed.push({ file, finished: observed.finishedAt ?? observed.startedAt,
        token: task.token, workspaceDir: task.workspaceDir });
    } catch (e) {
      // 损坏或正在消失的记录保留现场，不当作普通历史缓存清理。
      if (!(e instanceof TaskError || absent(e))) firstError ??= e;
    }
  }
  completed.sort((a, b) => b.finished - a.finished);
  let removed = 0;
  // 先独占写入清理凭据，锁住一个文件也不妨碍其他过期任务的清理。
  for (const { file, token, workspaceDir } of completed.slice(keep)) {
    try {
      if (write(file + '.pruning', { taskId: path.basename(file), token, workspaceDir }, true)) resume.push(file);
    } catch (e) { firstError ??= e; }
  }
  for (const file of resume) {
    try {
      for (const suffix of TASK_ARTIFACTS) {
        try { fs.unlinkSync(file + suffix); }
        catch (e) { if (!absent(e)) throw e; }
      }
      removed++;
    } catch (e) { firstError ??= e; }
  }
  if (firstError) throw firstError;
  return removed;
}

export type TaskProgressListener = (task: ToolResult, heartbeat?: boolean) => void;

export async function submitTask(config: Config, mode: Mode, input: TaskInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener): Promise<ToolResult> {
  let file: string | undefined;
  const end = Date.now() + (input.timeout_minutes ?? 0.75) * 60_000;
  try {
    if (signal?.aborted) return { status: 'CANCELLED', errorCode: 'CANCELLED', error: '请求已撤销，任务未提交。' };
    file = start(config, mode, input);
    if (input.async_mode) {
      const result = present(get(file));
      onProgress?.(result, false);
      return result;
    }
    return await wait(file, end, undefined, signal, onProgress);
  } catch (e) { return failure(e, file && path.basename(file)); }
}

export const DEFAULT_WAIT_MINUTES = 60;

async function waitSlice(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  try { await sleep(ms, undefined, { signal }); }
  catch { /* 取消信号到达时立即结束等待，无需暴露为状态异常。 */ }
}

function pollInterval(idleTicks: number): number {
  if (idleTicks < 10) return 100;
  if (idleTicks < 20) return 250;
  if (idleTicks < 30) return 500;
  return 1000;
}

async function wait(file: string, end: number, input?: StatusInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: (result: ToolResult) => void): Promise<ToolResult> {
  const initial = get(file);
  let task = initial;
  let revision = Number(task.revision) || 0;
  let notifiedAt = Date.now();
  let idleTicks = 0;
  onProgress?.(present(task), false);
  while (task.status === 'RUNNING' && !task.errorCode && Date.now() < end && !signal?.aborted) {
    if (input?.wait_for === 'progress' && (initial.phase !== task.phase
      || task.progress.files >= initial.progress.files + 10 || task.progress.commands >= initial.progress.commands + 5)) break;
    if (input?.after_revision !== undefined && task.revision !== input.after_revision) break;
    const remaining = end - Date.now();
    await waitSlice(Math.max(1, Math.min(pollInterval(idleTicks), remaining)), signal);
    if (signal?.aborted) break;
    task = get(file);
    const currentRevision = Number(task.revision) || 0;
    const changed = currentRevision !== revision;
    idleTicks = changed ? 0 : idleTicks + 1;
    const heartbeat = !changed && Date.now() - notifiedAt >= HEARTBEAT_INTERVAL_MS;
    if (changed || heartbeat) {
      revision = currentRevision;
      notifiedAt = Date.now();
      onProgress?.(present(task), heartbeat);
    }
  }
  // 首次提交的回包可能在发送时丢失。只有调用方已经持有 ID 时才标记领取。
  return input?.task_id ? collect(file, task, input.view === 'summary', signal, validate) : present(task);
}

export async function waitTask(config: Config, input: WaitInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: (result: ToolResult) => void): Promise<ToolResult> {
  try {
    const dir = directory(config);
    const waitMs = Math.round((input.timeout_minutes ?? DEFAULT_WAIT_MINUTES) * 60_000);
    const view = input.view ?? 'summary';
    return await wait(
      fileFor(dir, input.task_id),
      Date.now() + waitMs,
      { task_id: input.task_id, wait_for: 'terminal', view },
      signal,
      onProgress,
      validate
    );
  } catch (e) { return failure(e, input.task_id); }
}

export async function taskStatus(config: Config, input: StatusInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: (result: ToolResult) => void): Promise<ToolResult> {
  try {
    const dir = directory(config);
    if (input.view === 'tasks') {
      const cwd = workspace(input.workspace_dir!);
      const tasks = [...records(dir, cwd, true)];
      return { status: 'SUCCESS', workspaceDir: cwd,
        tasks: tasks.sort((a, b) => b.startedAt - a.startedAt).map(
          ({ taskId, mode, workspaceDir, startedAt, finishedAt, status, phase, revision, errorCode }) =>
            ({ taskId, mode, workspaceDir, startedAt, finishedAt, status, phase, revision, errorCode })) };
    }
    return await wait(fileFor(dir, input.task_id!), Date.now() + (input.wait_ms ?? 0), input, signal, onProgress, validate);
  } catch (e) { return failure(e, input.task_id); }
}

export async function cancelTask(config: Config, taskId: string, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: (result: ToolResult) => void): Promise<ToolResult> {
  try {
    const file = fileFor(directory(config), taskId);
    const task = get(file);
    if (task.status !== 'RUNNING') return collect(file, task, false, signal, validate);
    write(file + '.cancel', { token: task.token, time: Date.now() }, true);
    return await wait(file, Date.now() + 18_000, { task_id: taskId }, signal, onProgress, validate);
  } catch (e) { return failure(e, taskId); }
}
