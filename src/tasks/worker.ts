import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Execution, Progress } from '../types.js';
import { execute } from '../codex/index.js';
import { armJob } from './job.js';
import { requireSelfIdentity } from './identity.js';
import { reportChanges, snapshot } from './changes.js';
import { bindingFor, key, read, readTask, register, save, taskIdPattern, TaskError, workspace, type Launch, type Task } from './store.js';

function log(file: string, task: Task): void {
  if (!task.debugLogPath) return;
  const target = file + '.log';
  try {
    const size = fs.lstatSync(target, { throwIfNoEntry: false })?.size ?? 0;
    if (size > 5 * 1024 * 1024 - 1024) return;
    // 日志只写生命周期和计数，不收集原始提示、命令、正文、账号及令牌。
    const entry = { time: Date.now(), status: task.status, phase: task.phase, progress: task.progress, errorCode: task.errorCode };
    fs.appendFileSync(target, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { task.debugLogPath = undefined; }
}

function fail(task: Task, e: unknown): void {
  task.status = 'FAILED';
  task.errorCode = e instanceof TaskError ? e.code : 'WORKER_FAILED';
  task.error = e instanceof TaskError ? e.message : '任务执行异常，请核查状态目录与 Codex 环境。';
}

async function run(file: string, task: Task, launch: Launch): Promise<void> {
  const dir = path.dirname(file);
  const controller = new AbortController();
  if (launch.input.debug_log) task.debugLogPath = file + '.log';
  const poll = () => {
    if (controller.signal.aborted) return;
    if (fs.existsSync(file + '.cancel')) {
      try {
        const request = read(file + '.cancel') as { token: string; time: number };
        if (request.token === task.token) {
          controller.abort(task.deadline && request.time >= task.deadline ? 'TIMEOUT' : 'CANCELLED');
          return;
        }
      } catch { /* 等待下一次可读的取消标记。 */ }
    }
    if (task.deadline && Date.now() >= task.deadline) controller.abort('TIMEOUT');
  };
  const timer = setInterval(poll, 80);
  let before: ReturnType<typeof snapshot>;
  let timerError: unknown;
  const recordProgress = (p: Progress) => {
    if (timerError) return;
    try {
      if (p.conversationId && p.conversationId !== task.conversationId) register(dir, task, p.conversationId);
      task.phase = p.phase;
      task.progress = { commands: p.commands, files: p.files };
      if (p.partialResponse) task.partialResponse = p.partialResponse.slice(-8000);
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
    task.response = result.response;
    if (result.partialResponse) task.partialResponse = result.partialResponse.slice(-8000);
    if (result.conversationId || task.conversationId) register(dir, task, (result.conversationId ?? task.conversationId)!);
    task.status = result.status;
    task.error = result.error;
    task.errorCode = result.errorCode;
    // 中断请求和自然完成可能交错，已收到的有效完成结果优先。
    if (result.status === 'SUCCESS') task.partialResponse = undefined;
    if (result.status === 'CANCELLED') {
      task.status = controller.signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED';
      task.errorCode = task.status;
      task.error = task.status === 'TIMEOUT' ? '执行期限已到，保留已有文件改动。' : '任务已取消，保留已有文件改动。';
    }
  } catch (e) { fail(task, e); }
  finally {
    clearInterval(timer);
    reportChanges(task, before);
    task.phase = task.status;
    task.finishedAt = Date.now();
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
    fs.unlinkSync(file + '.launch');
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
