import { MAX_RECENT_TOOLS, obj, redact, str, type Obj } from '../shared/sanitize.js';
import type { Progress } from '../types.js';

function itemFile(item: Obj): string | undefined {
  for (const key of ['filePath', 'path', 'file', 'target']) {
    const value = str(item[key]);
    if (value) return value;
  }
  const changes = Array.isArray(item.changes) ? item.changes : [];
  for (const change of changes) {
    const value = str(obj(change).path) || str(obj(change).filePath);
    if (value) return value;
  }
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  for (const action of actions) {
    const value = str(obj(action).path) || str(obj(action).filePath);
    if (value) return value;
  }
  return undefined;
}

function itemCommand(item: Obj): string | undefined {
  const value = str(item.command) || str(obj(item.command).command);
  return value || undefined;
}

type ToolEntry = NonNullable<Progress['recentTools']>[number];

export interface ToolTracker {
  observe(item: Obj, state: 'ACTIVE' | 'DONE', snapshot?: boolean): { changed: boolean; unauthorized: boolean };
}

export function createToolTracker(progress: Progress, ask: boolean): ToolTracker {
  const itemCounts = new Map<string, { filesChanged: number; filesRead: number; done: boolean }>();
  const activeTools = new Map<string, ToolEntry>();
  const anonymousIds = new Map<string, string[]>();
  const anonymousDone = new Map<string, string | null>();
  let fallbackToolId = 0;

  const evictRecent = (recent: ToolEntry[]) => {
    while (recent.length > MAX_RECENT_TOOLS) {
      const doneIndex = recent.findIndex(entry => entry.state === 'DONE');
      recent.splice(doneIndex >= 0 ? doneIndex : 0, 1);
    }
  };

  return {
    observe(item, state, snapshot = false) {
      const type = str(item.type);
      if (!type || ['agentMessage', 'userMessage', 'reasoning', 'plan', 'contextCompaction'].includes(type)) {
        return { changed: false, unauthorized: false };
      }
      const status = str(item.status).toLowerCase();
      const rejected = ['failed', 'error', 'declined', 'cancelled', 'interrupted'].includes(status);
      // 轮次快照可能重放已结算的工具，仅按明确身份和终态补齐缺失记录。
      if (snapshot && (!str(item.id) || !(rejected || status === 'completed' || (!status && typeof item.success === 'boolean')))) {
        return { changed: false, unauthorized: false };
      }
      const unauthorized = type === 'mcpToolCall' || (ask && type === 'fileChange');
      // 先脱敏并按任务记录的字段限制截取，避免长命令导致进度和终态都无法保存。
      const file = redact(itemFile(item) ?? '').slice(0, 2048) || undefined;
      const command = redact(itemCommand(item) ?? '').slice(0, 512) || undefined;
      const tool = redact(type).slice(0, 128);
      const rawId = redact(str(item.id)).slice(0, 256);
      const queue = anonymousIds.get(tool) ?? [];
      let stepId = rawId;
      if (!stepId) {
        if (state === 'ACTIVE') {
          stepId = `${tool}-${++fallbackToolId}`;
          queue.push(stepId);
          anonymousIds.set(tool, queue);
        } else {
          stepId = queue.shift() ?? `${tool}-${++fallbackToolId}`;
          if (!queue.length) anonymousIds.delete(tool);
        }
      }
      const recent = progress.recentTools ?? (progress.recentTools = []);
      const prev = itemCounts.get(stepId);
      if (prev?.done) return { changed: false, unauthorized };
      const failed = state === 'DONE' && (rejected || item.success === false);
      // 仅兼容实时事件缺 ID、快照补发 ID 的情形。多个相同候选时不猜测。
      if (state === 'DONE' && (!rawId || (snapshot && !prev && anonymousDone.size)) && (file || command)) {
        const key = JSON.stringify([type, item.stepIndex, item.changes ?? itemFile(item),
          itemCommand(item), item.commandActions, failed]);
        const old = anonymousDone.get(key);
        if (!rawId) anonymousDone.set(key, old === undefined ? stepId : null);
        else if (old) {
          anonymousDone.delete(key);
          itemCounts.set(stepId, itemCounts.get(old)!);
          const entry = recent.find(it => it.stepId === old);
          if (entry) entry.stepId = stepId;
          return { changed: true, unauthorized };
        }
      }
      if (!prev) progress.toolCalls = (progress.toolCalls ?? 0) + 1;
      // 开始事件只记录尝试和候选数量。完成事件可能省略明细，也可能给出最终文件列表。
      let filesChanged = prev?.filesChanged ?? 0;
      let filesRead = prev?.filesRead ?? 0;
      if (type === 'fileChange') {
        if (Array.isArray(item.changes)) filesChanged = item.changes.length;
        else if (file) filesChanged = 1;
      } else if (type === 'commandExecution' && Array.isArray(item.commandActions)) {
        filesRead = item.commandActions.filter(a => obj(a).type === 'read').length;
      } else if (type === 'fileRead' || type === 'readFile') {
        filesRead = Array.isArray(item.paths) ? item.paths.length : prev?.filesRead ?? 1;
      }
      itemCounts.set(stepId, { filesChanged, filesRead, done: state === 'DONE' });
      if (state === 'DONE') {
        if (!failed) {
          progress.files += filesChanged;
          progress.filesChanged = progress.files;
          progress.filesRead = (progress.filesRead ?? 0) + filesRead;
        }
        if (type === 'commandExecution' && status !== 'declined' && (!failed || Number.isInteger(item.exitCode))) {
          progress.commands++;
          progress.commandsRun = progress.commands;
        }
      }
      const previous = activeTools.get(stepId);
      const stepIndex = typeof item.stepIndex === 'number' && Number.isSafeInteger(item.stepIndex) && item.stepIndex >= 0
        ? item.stepIndex : previous?.stepIndex;
      const entry: ToolEntry = {
        stepId, stepIndex, tool,
        file: file ?? previous?.file, command: command ?? previous?.command,
        state, success: state === 'DONE' ? !failed : undefined
      };
      if (state === 'ACTIVE') activeTools.set(stepId, entry);
      else activeTools.delete(stepId);
      const index = recent.findIndex(existing => existing.stepId === stepId);
      if (index >= 0) recent[index] = entry;
      else recent.push(entry);
      evictRecent(recent);
      if (activeTools.size && !recent.some(e => e.state === 'ACTIVE')) {
        recent.push([...activeTools.values()].at(-1)!);
        evictRecent(recent);
      }
      progress.lastActivity = { tool, file: entry.file, command: entry.command };
      return { changed: true, unauthorized };
    }
  };
}
