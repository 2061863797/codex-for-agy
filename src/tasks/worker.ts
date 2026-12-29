import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Execution, Progress } from '../types.js';
import { execute } from '../codex/index.js';
import { DEBUG_LOG_SOFT_LIMIT, MAX_PARTIAL_RESPONSE_CHARS } from '../shared/sanitize.js';
import { armJob } from './job.js';
import { requireSelfIdentity } from './identity.js';
import { reportChanges, snapshot } from './changes.js';
import { bindingFor, key, read, readTask, register, retryIo, save, stopReason, taskIdPattern, TaskError, workspace, type Launch, type Task } from './store.js';

function log(file: string, task: Task): void {
  if (!task.debugLogPath) return;
  const target = file + '.log';
  try {
    const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    const limit = BigInt(DEBUG_LOG_SOFT_LIMIT);
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) {
      task.debugLogPath = undefined;
      return;
    }
    if (stat && stat.size > limit) return;
    // 日志只写生命周期和计数，不收集原始提示、命令、正文、账号及令牌。
    const entry = { time: Date.now(), status: task.status, phase: task.phase,
      progress: { files: task.progress.files, commands: task.progress.commands,
        filesRead: task.progress.filesRead ?? 0, filesChanged: task.progress.filesChanged ?? 0,
        commandsRun: task.progress.commandsRun ?? task.progress.commands, toolCalls: task.progress.toolCalls ?? 0 },
      errorCode: task.errorCode };
    const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(target, O_WRONLY | (stat ? O_APPEND : O_CREAT | O_EXCL) | (O_NOFOLLOW ?? 0), 0o600);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || stat && (opened.dev !== stat.dev || opened.ino !== stat.ino)) {
        task.debugLogPath = undefined;
        return;
      }
      if (opened.size > limit) return;
      const line = Buffer.from(JSON.stringify(entry) + '\n');
      if (fs.writeSync(fd, line) !== line.length) task.debugLogPath = undefined;
    } finally { fs.closeSync(fd); }
  } catch { task.debugLogPath = undefined; }
}

function fail(task: Task, e: unknown): void {
  task.status = 'FAILED';
  task.errorCode = e instanceof TaskError ? e.code : 'WORKER_FAILED';
  task.error = e instanceof TaskError ? e.message : '任务执行异常，请核查状态目录与 Codex 环境。';
  task.executionStatus = task.errorCode;
  task.errorMessage = task.error;
  task.failureStage = task.phase === 'PREPARING' || task.phase === 'STARTING' ? 'PREPARING' : 'CLI';
}

async function run(file: string, task: Task, launch: Launch): Promise<void> {
  const dir = path.dirname(file);
  const controller = new AbortController();
  if (launch.input.debug_log) task.debugLogPath = file + '.log';
  const poll = () => {
    if (controller.signal.aborted) return;
    const reason = stopReason(file, task);
    if (reason) controller.abort(reason);
  };
  const timer = setInterval(poll, 80);
  let before: ReturnType<typeof snapshot>;
  let timerError: unknown;
  const initialProgress = task.progress;
  let registered = !!launch.input.conversation_id;
  const recordProgress = (p: Progress) => {
    if (timerError) return;
    try {
      if (p.conversationId) {
        task.executionStarted = true;
        task.managedProcess = 'ALIVE';
        // 唯一候选的进度立即落盘。收到回执或确认本轮结束后才发布可续接的新会话。
        if (!registered && !p.startPending) {
          register(dir, task, p.conversationId);
          registered = true;
        } else task.conversationId = p.conversationId;
      }
      task.phase = p.phase;
      task.progress = {
        ...task.progress,
        commands: p.commands,
        files: p.files,
        filesRead: p.filesRead,
        filesChanged: p.filesChanged,
        commandsRun: p.commandsRun,
        toolCalls: p.toolCalls,
        responseChars: p.responseChars,
        latestText: p.latestText,
        progressRevision: p.progressRevision,
        lastOutputAt: p.lastOutputAt,
        lastProgressAt: p.lastProgressAt,
        lastActivity: p.lastActivity,
        recentTools: p.recentTools
      };
      if (p.partialResponse) task.partialResponse = p.partialResponse.slice(-MAX_PARTIAL_RESPONSE_CHARS);
      if (p.executionStatus) task.executionStatus = p.executionStatus;
      task.lastProgressAt = p.lastProgressAt ?? Date.now();
      task.lastOutputAt = p.lastOutputAt ?? task.lastOutputAt;
      task.lastObservedAt = Date.now();
      save(file, task);
      log(file, task);
    } catch (e) {
      timerError = e;
      controller.abort('STATE_WRITE_FAILED');
    }
  };
  try {
    poll();
    if (!controller.signal.aborted) {
      try { await armJob(file, task.token, task.deadline); }
      catch (e) {
        throw new TaskError('JOB_UNAVAILABLE', e instanceof Error ? e.message : '无法建立 Windows 任务进程保护。');
      }
      task.armed = true;
      task.phase = 'STARTING';
      save(file, task);
      log(file, task);
      if (key(workspace(task.workspaceDir)) !== key(task.workspaceDir)) throw new TaskError('WORKSPACE_CHANGED', '原任务目录已更改。');
      if (task.readOnly) before = snapshot(task.workspaceDir);
      poll();
    }
    let result: Execution;
    if (controller.signal.aborted) result = { status: 'CANCELLED' };
    else result = await execute(launch.config, launch.mode, launch.input, controller.signal, recordProgress);
    if (timerError) throw timerError;
    if (result.model) task.model = result.model;
    if (result.effort) task.effort = result.effort;
    if (result.executionStatus) task.executionStatus = result.executionStatus;
    if (result.processExitCode !== undefined) task.processExitCode = result.processExitCode;
    if (result.usage) task.usage = result.usage;
    if (result.exitReason) task.exitReason = result.exitReason;
    task.response = result.response;
    if (result.partialResponse) task.partialResponse = result.partialResponse.slice(-MAX_PARTIAL_RESPONSE_CHARS);
    if (result.errorCode === 'TURN_START_UNCONFIRMED') {
      // 迟到的回执或第二个候选使先前进度失去归属，不暴露其内容或新会话。
      task.executionStarted = false;
      task.conversationId = launch.input.conversation_id;
      task.partialResponse = undefined;
      task.progress = { ...initialProgress, progressRevision: (task.progress.progressRevision ?? 0) + 1 };
    }
    // 续接失败时保留上次生效的模型和强度，避免将未获接受的请求参数写回会话。
    if (result.conversationId) {
      task.executionStarted = true;
      if (!launch.input.conversation_id || result.status === 'SUCCESS') register(dir, task, result.conversationId);
    }
    task.status = result.status;
    task.error = result.error;
    task.errorCode = result.errorCode;
    task.lastObservedAt = Date.now();
    task.lastOutputAt = task.lastOutputAt ?? Date.now();
    // 中断请求和自然完成可能交错，已收到的有效完成结果优先。
    if (result.status === 'SUCCESS') task.partialResponse = undefined;
    if (result.status === 'CANCELLED') {
      task.status = controller.signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED';
      task.executionStatus = task.status;
      task.errorCode = task.status;
      task.error = task.status === 'TIMEOUT' ? '执行期限已到，保留已有文件改动。' : '任务已取消，保留已有文件改动。';
    }
    task.errorMessage = task.error;
  } catch (e) { fail(task, e); }
  finally {
    clearInterval(timer);
    reportChanges(task, before);
    task.phase = task.status;
    task.finishedAt = Date.now();
    task.lastObservedAt = Date.now();
    if (task.status !== 'RUNNING') {
      task.managedProcess = task.errorCode === 'TURN_START_UNCONFIRMED' ? 'UNKNOWN'
        : task.executionStarted ? 'EXITED' : 'NOT_STARTED';
    }
    log(file, task);
    save(file, task);
  }
}

async function main(): Promise<void> {
  const file = process.argv[2], token = process.env.CFA_LAUNCH_TOKEN;
  delete process.env.CFA_LAUNCH_TOKEN;
  if (!token || !file || !path.isAbsolute(file) || !taskIdPattern.test(path.basename(file))) throw new Error('INVALID_LAUNCH');
  const until = Date.now() + 30_000;
  let binding;
  while (!(binding = bindingFor(file))) {
    if (!fs.existsSync(file + '.launch') || Date.now() > until) throw new Error('WORKER_NOT_REGISTERED');
    await sleep(25);
  }
  const task = readTask(file);
  if (!task || task.pid !== process.pid || task.createdAt !== requireSelfIdentity() || task.token !== token || task.revision !== 1
    || binding.token !== token || binding.workspaceDir !== task.workspaceDir) {
    throw new Error('WORKER_BINDING_INVALID');
  }
  let launch: Launch;
  try {
    launch = read(file + '.launch') as Launch;
    if (launch.token !== token || launch.mode !== task.mode || launch.input.workspace_dir !== task.workspaceDir) {
      throw new TaskError('WORKER_BINDING_INVALID', '任务与启动参数不匹配。');
    }
    retryIo(() => fs.unlinkSync(file + '.launch'));
  } catch (e) {
    fail(task, e);
    task.finishedAt = Date.now();
    task.phase = 'FAILED';
    save(file, task);
    return;
  }
  await run(file, task, launch);
}

main().then(() => process.exit(0), () => process.exit(1));
