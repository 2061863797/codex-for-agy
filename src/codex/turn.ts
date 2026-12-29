import { randomUUID } from 'node:crypto';
import type { Execution, Progress } from '../types.js';
import { clean, obj, str, type Obj } from '../shared/sanitize.js';
import { CodexError, type Rpc } from './rpc.js';
import { createMessageCollector } from './message-collector.js';
import { createToolTracker } from './tool-tracker.js';

function failedTurn(error: Obj): Execution {
  const info = str(error.codexErrorInfo);
  const exhausted = ['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded',
    'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded'].includes(info);
  return { status: 'FAILED',
    errorCode: exhausted ? 'CLI_QUOTA_EXHAUSTED' : info === 'rateLimitExceeded' ? 'RATE_LIMITED' : 'TURN_FAILED',
    error: clean(str(error.message) || 'Codex 本轮执行失败。'), executionStatus: 'FAILED' };
}

export async function runTurn(rpc: Rpc, params: Obj, signal: AbortSignal, progress: Progress,
  onProgress: (p: Progress) => void, ask: boolean): Promise<Execution> {
  const messages = createMessageCollector();
  const tools = createToolTracker(progress, ask);
  let turnId = '';
  let connectionError: Error | undefined;
  let blocked: string | undefined;
  let abortTimer: NodeJS.Timeout | undefined;
  let active = false, interrupted = false;
  let settled = false;
  const early: [string, Obj][] = [];
  const starts = new Set<string>();
  const clientUserMessageId = randomUUID();
  let acknowledged = false, ownMessage = false;
  let checkStart: NodeJS.Immediate | undefined;
  let wakeStart!: () => void;
  const startEvidence = new Promise<void>(resolve => { wakeStart = resolve; });
  const { threadId } = params;
  let finish!: (result: Execution) => void;
  let fail!: (err: Error) => void;
  const terminal = new Promise<Execution>((resolve, reject) => {
    finish = data => {
      if (settled) return;
      settled = true;
      progress.executionStatus = data.executionStatus ?? data.status;
      progress.lastOutputAt = Date.now();
      const partial = messages.redactedPartial();
      if (data.status !== 'SUCCESS' && partial) data.partialResponse = partial;
      resolve(data);
    };
    fail = err => {
      // 即使候选终态已到，冲突回执仍会撤销消息回显提供的归属证据。
      if (err instanceof CodexError && err.code === 'TURN_START_UNCONFIRMED') {
        ownMessage = false;
        messages.resetPending();
      }
      if (settled) return;
      settled = true;
      reject(err);
    };
  });
  // 断线和 turn/start 应答可能在同一个事件循环中到达。
  void terminal.catch(() => {});
  const update = (phase: string) => {
    messages.syncProgress(progress);
    progress.phase = abortTimer ? 'cancelling' : phase;
    progress.progressRevision = (progress.progressRevision ?? 0) + 1;
    progress.lastProgressAt = Date.now();
    onProgress({ ...progress, startPending: !!turnId && !acknowledged });
  };
  const unconfirmed = () => new CodexError('TURN_START_UNCONFIRMED',
    '启动请求未收到可核对的回执，无法唯一确认本轮是否执行。');
  function replay(): void {
    if (!acknowledged && starts.size > 1) fail(unconfirmed());
    for (const [method, data] of early) event(method, data);
    early.length = 0;
    if (connectionError) fail(connectionError);
  }
  // 一次管道读取可同时包含回执和终态。先让 RPC 完成回执校验，再处理这批事件。
  function checkEvidence(): void {
    if (checkStart) return;
    checkStart = setImmediate(() => {
      checkStart = undefined;
      if (!turnId) {
        if (starts.size === 1 || signal.aborted || blocked) wakeStart();
        return;
      }
      try { replay(); }
      catch (e) { fail(e instanceof Error ? e : new CodexError('INVALID_PROTOCOL', '轮次事件无效。')); }
    });
  }
  function interrupt(): void {
    if (settled || interrupted) return;
    if (!turnId) { checkEvidence(); return; }
    if (!abortTimer) {
      progress.executionStatus = 'STOPPING';
      update('cancelling');
      abortTimer = setTimeout(() => fail(acknowledged || ownMessage
        ? new CodexError('INTERRUPT_UNCONFIRMED', '中断后尚未获得可信终态，正在清理专用进程。') : unconfirmed()), 8000);
    }
    // turn/start 可以先于执行器就绪返回 ID。过早中断会收到 no active turn。
    if (!active || (!acknowledged && !ownMessage)) return;
    interrupted = true;
    // 请求回执并非中断成功，正常完成也可能先到。
    void rpc.call('turn/interrupt', { threadId, turnId }, 6000).catch(() => {});
  }
  function applyTool(item: Obj, state: 'ACTIVE' | 'DONE', snapshot = false): boolean {
    const { changed, unauthorized } = tools.observe(item, state, snapshot);
    if (unauthorized) {
      blocked = '检测到本轮未授权的工具调用，请检查工作区。';
      if (!snapshot) interrupt();
    }
    return changed;
  }
  function settleTurn(turn: Obj): void {
    const usage = obj(turn.usage);
    const meta = Object.keys(usage).length ? { usage } : {};
    const answer = messages.finalAnswer();
    if (blocked) finish({ status: 'FAILED', executionStatus: 'BLOCKED', errorCode: 'PERMISSION_BLOCKED', error: blocked, ...meta });
    else if (turn.status === 'interrupted') finish({ status: 'CANCELLED', executionStatus: 'INTERRUPTED', ...meta });
    else if (turn.status !== 'completed' || turn.error) finish({ ...failedTurn(obj(turn.error)),
      executionStatus: str(turn.status) || 'FAILED', ...meta });
    else if (!answer.trim()) finish({ status: 'FAILED', executionStatus: 'NO_RESULT', errorCode: 'NO_RESULT', error: '本轮未返回最终答复。', ...meta });
    else finish({ status: 'SUCCESS', executionStatus: 'COMPLETED', response: answer, ...meta });
  }
  rpc.onEvent = (method, data) => {
    if (settled) return;
    if (method === 'bridge/blocked') {
      blocked = '本次任务需要人工交互，未自动放行。' + str(data.request);
      interrupt();
      return;
    }
    if (data.threadId !== threadId) return;
    if (!turnId || !acknowledged || early.length) {
      if (early.length >= 1024) throw new CodexError('INVALID_PROTOCOL', '轮次建立前收到过多事件。');
      early.push([method, data]);
      if (method === 'turn/started' && str(obj(data.turn).id)) starts.add(str(obj(data.turn).id));
      if (turnId || starts.size) checkEvidence();
      return;
    }
    event(method, data);
  };
  function event(method: string, data: Obj): void {
    if (settled) return;
    const turn = obj(data.turn);
    if ((data.turnId ?? turn.id) !== turnId) return;
    const item = obj(data.item);
    if (method === 'turn/started' || method === 'item/started') active = true;
    if ((method === 'item/started' || method === 'item/completed') &&
      item.type === 'userMessage' && item.clientId === clientUserMessageId) ownMessage = true;
    if (active && (signal.aborted || blocked)) interrupt();
    if (method === 'item/started') {
      applyTool(item, 'ACTIVE');
      update(str(item.type) || 'running');
    } else if (method === 'item/agentMessage/delta') {
      if (messages.onDelta(str(data.itemId), str(data.delta), progress)) update('responding');
    } else if (method === 'item/completed') {
      messages.onCompleted(item, progress);
      applyTool(item, 'DONE');
      update(item.type === 'agentMessage' ? 'responding' : 'running');
    } else if (method === 'item/autoApprovalReview/completed') {
      const review = obj(data.review);
      if (['denied', 'timedOut', 'aborted'].includes(str(review.status)))
        blocked = clean('原生自动审批未通过。' + str(review.rationale));
    } else if (method === 'turn/completed') {
      let toolsChanged = false;
      if (Array.isArray(turn.items)) {
        const items = turn.items.map(obj);
        for (const it of items) if (applyTool(it, 'DONE', true)) toolsChanged = true;
        messages.onTurnItems(items, turn.status === 'completed' && !turn.error, progress);
      }
      if (messages.hasPending() || toolsChanged) update(messages.hasPending() ? 'responding' : 'running');
      settleTurn(turn);
    }
  }

  rpc.onFailure = err => {
    // 启动回执和管道断开可以在同一事件循环到达。先处理已经收到的本轮事件。
    connectionError = err;
    if (turnId && !early.length) fail(err);
  };
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    update('starting');
    if (signal.aborted) return { status: 'CANCELLED', executionStatus: 'CANCELLED' };
    // 等回执时也要消费可信进度与中断，不能等到 RPC 超时才把事件交给 worker。
    const receipt = rpc.call('turn/start', { ...params, clientUserMessageId }).then(started => {
      const id = str(obj(started.turn).id);
      if (turnId && turnId !== id) return fail(unconfirmed());
      if (!id) throw new CodexError('INVALID_PROTOCOL', '缺少 Codex 轮次 ID。');
      acknowledged = true;
      if (turnId && !settled) {
        update(progress.phase);
        if (signal.aborted || blocked) interrupt();
      }
      return id;
    }, err => {
      if (turnId && err instanceof CodexError && err.code === 'APP_SERVER_RPC') fail(unconfirmed());
      throw err;
    });
    try {
      turnId = await Promise.race([receipt, startEvidence]) || '';
    } catch (err) {
      if (err instanceof CodexError && ['APP_SERVER_RPC', 'INVALID_PROTOCOL'].includes(err.code))
        throw starts.size ? unconfirmed() : err;
      connectionError = err instanceof Error ? err : new CodexError('APP_SERVER_IO', '启动回执丢失。');
    }
    if (!turnId) {
      if (starts.size !== 1) throw unconfirmed();
      turnId = [...starts][0];
    }
    progress.conversationId = str(threadId) || undefined;
    progress.executionStatus = 'RUNNING';
    update('running');
    replay();
    if (signal.aborted || blocked) interrupt();
    const result = await terminal;
    // 候选终态先到时，读完专用进程关闭期间的回执，再允许 worker 发布结果。
    if (!acknowledged) {
      await rpc.close();
      if (!acknowledged && !ownMessage) throw unconfirmed();
    }
    return result;
  } finally {
    signal.removeEventListener('abort', interrupt);
    clearImmediate(checkStart);
    clearTimeout(abortTimer);
    rpc.onFailure = undefined;
    rpc.onEvent = undefined;
    if (messages.hasPending()) update('responding');
  }
}
