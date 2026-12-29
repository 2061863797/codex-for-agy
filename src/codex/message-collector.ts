import { MAX_DELTA_BUFFER_CHARS, MAX_LATEST_TEXT_CHARS, redact, str, type Obj } from '../shared/sanitize.js';
import type { Progress } from '../types.js';

export interface MessageCollector {
  onDelta(itemId: string, delta: string, progress: Progress): boolean;
  onCompleted(item: Obj, progress: Progress): void;
  onTurnItems(items: Obj[], completedOk: boolean, progress: Progress): void;
  syncProgress(progress: Progress): void;
  resetPending(): void;
  hasPending(): boolean;
  finalAnswer(): string;
  redactedPartial(): string | undefined;
}

const isFinal = (item: Obj) => item.phase === 'final_answer' || item.phase == null;

export function createMessageCollector(): MessageCollector {
  let answer = '';
  let partial = '';
  let pendingText = false;
  let lastWrite = 0;
  let latestId = '';
  let messageChars = 0;
  let finalId: string | undefined;
  const seenMessages = new Set<string>();

  const selectMessage = (id: string) => {
    if (!id || id === latestId) return true;
    if (seenMessages.has(id)) return false;
    seenMessages.add(id);
    latestId = id;
    messageChars = 0;
    return true;
  };

  const record = (item: Obj, progress: Progress, failedSnapshot = false) => {
    if (item.type !== 'agentMessage') return;
    const text = str(item.text), id = str(item.id);
    if (!text.trim() || finalId === id || !selectMessage(id)) return;
    // 同一消息的正式答复可短于草稿。普通说明、失败快照不能截短已收到的片段。
    if (!failedSnapshot && isFinal(item)) {
      answer = text;
      if (item.phase === 'final_answer') finalId = id;
    } else if (text.length < messageChars) return;
    messageChars = text.length;
    progress.responseChars = text.length;
    partial = redact(text).slice(-MAX_DELTA_BUFFER_CHARS);
    progress.lastOutputAt = Date.now();
    pendingText = partial !== progress.partialResponse;
  };

  return {
    onDelta(itemId, delta, progress) {
      if (finalId === itemId || !selectMessage(itemId)) return false;
      partial = (partial + delta).slice(-MAX_DELTA_BUFFER_CHARS);
      messageChars += delta.length;
      pendingText = true;
      progress.responseChars = (progress.responseChars ?? 0) + delta.length;
      progress.lastOutputAt = Date.now();
      if (Date.now() - lastWrite > 500) {
        lastWrite = Date.now();
        return true;
      }
      return false;
    },
    onCompleted(item, progress) {
      record(item, progress);
    },
    onTurnItems(items, completedOk, progress) {
      const messages = items.filter(it => it.type === 'agentMessage' && str(it.text).trim());
      const final = completedOk
        ? messages.filter(it => it.phase === 'final_answer').at(-1) ?? messages.filter(isFinal).at(-1)
        : undefined;
      const latest = messages.at(-1);
      if (final) {
        if (finalId === undefined || (final.phase === 'final_answer' &&
          (final.id === latestId || messages.some(it => it.id === finalId)))) {
          record(final, progress);
        }
      } else if (latest) {
        // 跨消息只在快照包含已知位置时前进。
        if (!latestId || latest.id === latestId || (str(latest.id) && messages.some(it => it.id === latestId))) {
          record(latest, progress, true);
        }
      }
    },
    syncProgress(progress) {
      pendingText = false;
      progress.partialResponse = partial ? redact(partial) : undefined;
      progress.latestText = progress.partialResponse?.slice(-MAX_LATEST_TEXT_CHARS);
    },
    resetPending() { pendingText = false; },
    hasPending() { return pendingText; },
    finalAnswer() { return answer; },
    redactedPartial() { return partial ? redact(partial) : undefined; }
  };
}
