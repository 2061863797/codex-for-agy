import type { Execution, Progress } from '../types.js';
import { clean, CodexError, obj, str, type Obj, type Rpc } from './rpc.js';

function failedTurn(error: Obj): Execution {
  const info = str(error.codexErrorInfo);
  const exhausted = ['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded',
    'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded'].includes(info);
  return { status: 'FAILED',
    errorCode: exhausted ? 'CLI_QUOTA_EXHAUSTED' : info === 'rateLimitExceeded' ? 'RATE_LIMITED' : 'TURN_FAILED',
    error: clean(str(error.message) || 'Codex 本轮执行失败。') };
}

export async function runTurn(rpc: Rpc, params: Obj, signal: AbortSignal, progress: Progress,
  onProgress: (p: Progress) => void, ask: boolean): Promise<Execution> {
  let answer = '', partial = '', turnId = '';
  let blocked: string | undefined;
  let abortTimer: NodeJS.Timeout | undefined;
  let active = false, interrupted = false;
  let settled = false;
  const early: [string, Obj][] = [];
  const { threadId } = params;
  let finish!: (result: Execution) => void;
  let fail!: (err: Error) => void;
  const terminal = new Promise<Execution>((resolve, reject) => {
    finish = data => {
      if (settled) return;
      settled = true;
      if (data.status !== 'SUCCESS' && partial) data.partialResponse = partial;
      resolve(data);
    };
    fail = err => { settled = true; reject(err); };
  });
  // 断线和 turn/start 应答可能在同一个事件循环中到达。
  void terminal.catch(() => {});
  const update = (phase: string) => {
    progress.phase = phase;
    progress.partialResponse = partial || undefined;
    onProgress({ ...progress });
  };
  function interrupt(): void {
    if (settled || !turnId || interrupted) return;
    if (!abortTimer) {
      update('cancelling');
      abortTimer = setTimeout(() => fail(new CodexError('INTERRUPT_UNCONFIRMED', '中断后尚未获得可信终态，正在清理专用进程。')), 8000);
    }
    // turn/start 可以先于执行器就绪返回 ID。过早中断会收到 no active turn。
    if (!active) return;
    interrupted = true;
    // 请求回执并非中断成功，正常完成也可能先到。
    void rpc.call('turn/interrupt', { threadId, turnId }, 6000).catch(() => {});
  }
  let lastWrite = 0;
  const record = (item: Obj) => {
    if (item.type !== 'agentMessage') return;
    if (item.phase === 'final_answer' || item.phase == null) answer = str(item.text);
    partial = (str(item.text) || partial).slice(-12000);
  };
  function event(method: string, data: Obj): void {
    if (settled) return;
    if (method === 'bridge/blocked') {
      blocked = '本次任务需要人工交互，未自动放行。' + str(data.request);
      interrupt();
      return;
    }
    if (data.threadId !== threadId) return;
    if (!turnId) {
      if (early.length >= 1024) throw new CodexError('INVALID_PROTOCOL', '轮次建立前收到过多事件。');
      early.push([method, data]);
      return;
    }
    const turn = obj(data.turn);
    if ((data.turnId ?? turn.id) !== turnId) return;
    if (!active && (method === 'turn/started' || method === 'item/started')) {
      active = true;
      if (signal.aborted || blocked) interrupt();
    }
    const item = obj(data.item);
    if (method === 'item/started') {
      if (item.type === 'commandExecution') progress.commands++;
      if (item.type === 'fileChange') progress.files += Array.isArray(item.changes) ? item.changes.length : 1;
      if (item.type === 'mcpToolCall' || (ask && item.type === 'fileChange')) {
        blocked = '检测到本轮未授权的工具调用，请检查工作区。';
        interrupt();
      } else update(str(item.type) || 'running');
    } else if (method === 'item/agentMessage/delta') {
      partial = (partial + str(data.delta)).slice(-12000);
      if (Date.now() - lastWrite > 500) { lastWrite = Date.now(); update('responding'); }
    } else if (method === 'item/completed') {
      record(item);
      if (item.type === 'agentMessage') update('responding');
    } else if (method === 'item/autoApprovalReview/completed') {
      const review = obj(data.review);
      if (['denied', 'timedOut', 'aborted'].includes(str(review.status)))
        blocked = clean('原生自动审批未通过。' + str(review.rationale));
    } else if (method === 'turn/completed') {
      if (Array.isArray(turn.items)) for (const it of turn.items) record(obj(it));
      if (blocked) finish({ status: 'FAILED', errorCode: 'PERMISSION_BLOCKED', error: blocked });
      else if (turn.status === 'interrupted') finish({ status: 'CANCELLED' });
      else if (turn.status !== 'completed' || turn.error) finish(failedTurn(obj(turn.error)));
      else if (!answer.trim()) finish({ status: 'FAILED', errorCode: 'NO_RESULT', error: '本轮未返回最终答复。' });
      else finish({ status: 'SUCCESS', response: answer });
    }
  }

  rpc.onEvent = event;
  rpc.onFailure = fail;
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    update('starting');
    if (signal.aborted) return { status: 'CANCELLED' };
    const started = await rpc.call('turn/start', params);
    turnId = str(obj(started.turn).id);
    if (!turnId) throw new CodexError('INVALID_PROTOCOL', '缺少 Codex 轮次 ID。');
    update('running');
    for (const [method, data] of early) event(method, data);
    early.length = 0;
    if (signal.aborted || blocked) interrupt();
    return await terminal;
  } finally {
    signal.removeEventListener('abort', interrupt);
    clearTimeout(abortTimer);
    rpc.onFailure = undefined;
    rpc.onEvent = undefined;
  }
}
