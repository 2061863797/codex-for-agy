import { z } from 'zod';
import { clean, MAX_DEBUG_LOG_BYTES, MAX_DEBUG_LOG_PATH_CHARS,
  MAX_LATEST_TEXT_CHARS, MAX_PARTIAL_RESPONSE_CHARS, MAX_QUOTA_GROUPS, MAX_QUOTA_WARNINGS,
  MAX_RECENT_TOOLS, redact } from '../shared/sanitize.js';
import type { ToolResult } from '../types.js';

export const RESULT_SCHEMA_VERSION = 3 as const;

const PublicStatusSchema = z.enum(['RUNNING', 'SUCCESS', 'ERROR', 'CANCELLED', 'TIMEOUT']);
const PhaseSchema = z.enum(['PREPARING', 'ANALYZING', 'CODING', 'STOPPING', 'IDLE']);
const ManagedProcessSchema = z.enum(['NOT_STARTED', 'ALIVE', 'EXITED', 'UNKNOWN']);
const FailureStageSchema = z.enum(['INPUT', 'PREPARING', 'CLI', 'RESULT', 'STOPPING', 'QUERY']);
type ErrorRule = {
  stage: z.infer<typeof FailureStageSchema>;
  preExecution?: boolean;
  noResume?: boolean;
  nextAction?: string;
};

const inputError: ErrorRule = { stage: 'INPUT', preExecution: true };
const preparingError: ErrorRule = { stage: 'PREPARING', preExecution: true };
const isolationError: ErrorRule = { ...preparingError, nextAction: '检查 Codex 版本和实际沙箱配置，不要绕过隔离后重试。' };
const approvalAction = '检查任务范围和本机审批策略，确认是否需要改用 codex_code。';
const ERROR_RULES = new Map<string, ErrorRule>([
  ['INVALID_ARGUMENT', inputError], ['INPUT_TOO_LARGE', inputError], ['INVALID_WORKSPACE', inputError],
  ['CONVERSATION_UNKNOWN', inputError], ['CONVERSATION_RECORD_INVALID', inputError],
  ['CONVERSATION_WORKSPACE_MISMATCH', inputError], ['MODEL_UNAVAILABLE', inputError], ['EFFORT_UNAVAILABLE', inputError],
  ['CONFIG_UNAVAILABLE', preparingError], ['CODEX_NOT_FOUND', preparingError],
  ['INVALID_CURSOR', preparingError], ['INVALID_CONFIG', preparingError], ['WORKER_BINDING_INVALID', preparingError],
  ['STATE_UNAVAILABLE', { ...preparingError, nextAction: '检查状态目录权限与硬链接支持；如已有 taskId 请按原 ID 复查，勿盲目重复提交。' }],
  ['STATE_HARDLINK_UNAVAILABLE', preparingError], ['STATE_DIR_UNAVAILABLE', preparingError],
  ['LEASE_COORDINATION_BUSY', { stage: 'PREPARING' }],
  ['WORKER_START_FAILED', preparingError], ['JOB_UNAVAILABLE', preparingError],
  ['SESSION_MISMATCH', preparingError], ['WORKSPACE_MISMATCH', preparingError], ['WORKSPACE_CHANGED', preparingError],
  ['MODEL_MISMATCH', preparingError], ['EFFORT_MISMATCH', preparingError],
  ['WORKSPACE_BUSY', { ...preparingError, nextAction: '先查询或取消占用该目录的任务，再重新提交。' }],
  ['APPROVAL_MISMATCH', { ...preparingError, nextAction: approvalAction }],
  ['SANDBOX_MISMATCH', isolationError], ['READONLY_GUARD_UNAVAILABLE', isolationError], ['TOOLS_NOT_ISOLATED', isolationError],
  ['TASK_NOT_FOUND', { stage: 'QUERY', preExecution: true, nextAction: '确认 taskId 或使用 view=tasks 按工作区找回任务。' }],
  ['TOOL_NOT_FOUND', { stage: 'QUERY', preExecution: true }],
  ['WORKSPACE_RECORD_INVALID', { stage: 'QUERY' }], ['TASK_RECORD_INVALID', { stage: 'QUERY' }],
  ['CONVERSATION_MISMATCH', { stage: 'RESULT', noResume: true }], ['WORKER_INTERRUPTED', { stage: 'RESULT' }],
  ['INVALID_PROTOCOL', { stage: 'RESULT' }], ['NO_RESULT', { stage: 'RESULT' }],
  ['APP_SERVER_RPC', { stage: 'RESULT' }], ['APP_SERVER_IO', { stage: 'RESULT' }],
  ['TURN_START_UNCONFIRMED', { stage: 'RESULT', nextAction: '无法确认本轮是否已执行。请核对原任务、会话和工作区，禁止重复提交。' }],
  ['PROCESS_TERMINATION_UNCONFIRMED', { stage: 'STOPPING', nextAction: '保留目录占用，用原 taskId 继续查询，等待进程退出凭据。' }],
  ['INTERRUPT_UNCONFIRMED', { stage: 'STOPPING', nextAction: '中断尚未确认，请按原 taskId 继续查询直到进程退出。' }],
  ['STOPPING', { stage: 'STOPPING' }], ['CANCELLED', { stage: 'STOPPING' }], ['TIMEOUT', { stage: 'STOPPING' }],
  ['PERMISSION_BLOCKED', { stage: 'CLI', noResume: true, nextAction: approvalAction }],
  ['CLI_QUOTA_EXHAUSTED', { stage: 'CLI', nextAction: '等待额度恢复，或由 agy 接手。保留 conversationId 后再决定是否续接。' }],
  ['RATE_LIMITED', { stage: 'CLI', nextAction: '等待临时限流恢复后再提交，避免重复创建任务。' }]
]);
const PRE_EXECUTION_CODES = new Set([...ERROR_RULES].filter(([, rule]) => rule.preExecution).map(([code]) => code));

const ActivitySchema = z.object({
  phase: PhaseSchema,
  tool: z.string().max(128).nullable(),
  file: z.string().max(2048).nullable(),
  command: z.string().max(512).nullable()
}).strict();

const RecentToolSchema = z.object({
  stepId: z.string().max(256),
  stepIndex: z.number().int().nonnegative().nullable(),
  tool: z.string().max(128).nullable(),
  file: z.string().max(2048).nullable(),
  command: z.string().max(512).nullable(),
  state: z.enum(['ACTIVE', 'DONE']),
  success: z.boolean().nullable()
}).strict();

const ProgressSchema = z.object({
  filesRead: z.number().int().nonnegative(),
  filesChanged: z.number().int().nonnegative(),
  commandsRun: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  responseChars: z.number().int().nonnegative()
}).strict();

const RawLogSchema = z.object({
  path: z.string().max(4096),
  maxBytes: z.number().int().nonnegative(),
  writtenBytes: z.number().int().nonnegative(),
  truncated: z.boolean()
}).strict();

export const TaskResultSchema = z.object({
  schemaVersion: z.literal(RESULT_SCHEMA_VERSION),
  status: PublicStatusSchema,
  executionStatus: z.string().min(1).max(128),
  taskId: z.string().nullable(),
  workspaceDir: z.string().nullable(),
  executionWorkspaceDir: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  cliMode: z.string().max(128).nullable(),
  autoApprove: z.boolean(),
  readOnly: z.boolean(),
  cliStatus: z.string().max(128).nullable(),
  cliPermissionMode: z.string().max(128).nullable(),
  stderrTail: z.string().max(8192),
  usageScope: z.enum(['session', 'unknown']),
  response: z.string(),
  partialResponse: z.string().nullable(),
  errorCode: z.string().nullable(),
  cliError: z.string().max(8192).nullable(),
  errorMessage: z.string().nullable(),
  failureStage: FailureStageSchema.nullable(),
  nextAction: z.string().nullable(),
  exitReason: z.string().nullable(),
  processExitCode: z.number().int().nullable(),
  conversationId: z.string().nullable(),
  executionStarted: z.boolean(),
  revision: z.number().int().nonnegative(),
  unchanged: z.boolean(),
  currentPhase: PhaseSchema,
  elapsedSeconds: z.number().nonnegative().nullable(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  lastObservedAt: z.string().datetime().nullable(),
  lastOutputAt: z.string().datetime().nullable(),
  lastProgressAt: z.string().datetime().nullable(),
  lastActivity: ActivitySchema.nullable(),
  activeTool: z.string().max(128).nullable(),
  activeFile: z.string().max(2048).nullable(),
  recentCommand: z.string().max(512).nullable(),
  recentTools: z.array(RecentToolSchema).max(5),
  latestText: z.string().max(4000),
  managedProcess: ManagedProcessSchema,
  identityDiagnostic: z.string().max(512).nullable(),
  deadlineAt: z.string().datetime().nullable(),
  usage: z.record(z.unknown()).nullable(),
  upstreamDurationSeconds: z.number().nonnegative().nullable(),
  rawLog: RawLogSchema.nullable(),
  workspaceChanged: z.boolean().optional(),
  workspaceChangeSummary: z.array(z.string().max(4096)).max(20).optional(),
  progress: ProgressSchema,
  progressRevision: z.number().int().nonnegative(),
  resumeExample: z.string().max(40000).nullable(),
  partialOutputPath: z.string().max(4096).nullable()
}).strict();

export type TaskResult = z.infer<typeof TaskResultSchema>;

export const TaskSummarySchema = z.object({
  summary: z.literal(true),
  schemaVersion: z.literal(RESULT_SCHEMA_VERSION),
  taskId: z.string().nullable(),
  status: PublicStatusSchema,
  executionStatus: z.string().max(128).optional(),
  revision: z.number().int().nonnegative(),
  unchanged: z.boolean(),
  currentPhase: PhaseSchema.optional(),
  elapsedSeconds: z.number().nonnegative().nullable().optional(),
  managedProcess: ManagedProcessSchema.optional(),
  identityDiagnostic: z.string().max(512).nullable().optional(),
  lastActivity: ActivitySchema.nullable().optional(),
  lastProgressAt: z.string().datetime().nullable().optional(),
  activeTool: z.string().max(128).nullable().optional(),
  activeFile: z.string().max(2048).nullable().optional(),
  recentCommand: z.string().max(512).nullable().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().max(512).nullable().optional(),
  failureStage: FailureStageSchema.nullable().optional(),
  nextAction: z.string().max(512).nullable().optional(),
  progressRevision: z.number().int().nonnegative().optional(),
  progress: ProgressSchema.omit({ responseChars: true }).extend({
    elapsedSeconds: z.number().nonnegative().nullable(),
    phase: PhaseSchema
  }).strict().optional(),
  exitReason: z.string().max(512).nullable().optional(),
  resumeExample: z.string().max(2048).nullable().optional()
}).strict();

export type TaskSummary = z.infer<typeof TaskSummarySchema>;

const QuotaBucketSchema = z.object({
  id: z.string().max(128),
  name: z.string().max(256),
  window: z.string().max(64),
  description: z.string().max(4096).optional(),
  remaining_fraction: z.number().min(0).max(1).nullable(),
  remaining_amount: z.number().int().safe().nonnegative().nullable().optional(),
  reset_time: z.string().datetime({ offset: true }).nullable()
}).strict();

const QuotaGroupSchema = z.object({
  name: z.string().max(256),
  description: z.string().max(4096).optional(),
  buckets: z.array(QuotaBucketSchema).max(16)
}).strict();

export const QuotaResultSchema = z.object({
  status: z.enum(['SUCCESS', 'ERROR']),
  checkedAt: z.string().datetime(),
  warnings: z.array(z.string().max(8192)).max(256),
  errorCode: z.string().nullable(),
  errorMessage: z.string().max(8192).nullable(),
  groups: z.array(QuotaGroupSchema).max(16)
}).strict();

export type QuotaResult = z.infer<typeof QuotaResultSchema>;

export const ModelsDataSchema = z.object({
  status: z.enum(['SUCCESS', 'ERROR']).default('SUCCESS'),
  models: z.array(z.record(z.unknown())).max(256),
  errorCode: z.string().nullable().default(null),
  errorMessage: z.string().max(8192).nullable().default(null)
}).strict();
export const TasksDataSchema = z.object({
  status: z.enum(['SUCCESS', 'ERROR']).default('SUCCESS'),
  workspaceDir: z.string(),
  tasks: z.array(z.record(z.unknown())).max(100),
  errorCode: z.string().nullable().default(null),
  errorMessage: z.string().max(8192).nullable().default(null)
}).strict();

export const StatusEnvelopeSchema = z.object({
  schemaVersion: z.literal(RESULT_SCHEMA_VERSION),
  kind: z.enum(['task', 'quota', 'models', 'tasks']),
  data: z.union([TaskResultSchema, TaskSummarySchema, QuotaResultSchema, ModelsDataSchema, TasksDataSchema])
}).strict();

export type StatusEnvelope = z.infer<typeof StatusEnvelopeSchema>;

const stringValue = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const numberValue = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const objectValue = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function iso(value: unknown): string | null {
  const raw = numberValue(value) ?? stringValue(value);
  if (raw === undefined) return null;
  const date = new Date(raw);
  // JS 可输出带符号的六位年份，但 v3 的 datetime 只接受四位年份。
  const year = date.getUTCFullYear();
  return year >= 0 && year <= 9999 ? date.toISOString() : null;
}

function capped(value: unknown, max: number): string | null {
  const text = stringValue(value);
  return text === undefined ? null : redact(text).slice(-max);
}

function publicStatus(value: unknown): z.infer<typeof PublicStatusSchema> {
  if (value === 'RUNNING' || value === 'SUCCESS' || value === 'CANCELLED' || value === 'TIMEOUT') return value;
  return 'ERROR';
}

function phase(value: unknown, mode: unknown, status: z.infer<typeof PublicStatusSchema>): z.infer<typeof PhaseSchema> {
  const raw = stringValue(value)?.toLowerCase();
  if (status === 'RUNNING' && (raw === 'cancelling' || raw === 'stopping')) return 'STOPPING';
  if (status !== 'RUNNING') return 'IDLE';
  if (raw === 'preparing' || raw === 'starting') return 'PREPARING';
  if (raw === 'analyzing' || raw === 'analysis') return 'ANALYZING';
  if (raw === 'coding' || raw === 'code') return 'CODING';
  return mode === 'ask' ? 'ANALYZING' : 'CODING';
}

function failureStage(code: string | null, phaseName: z.infer<typeof PhaseSchema>, raw: unknown): z.infer<typeof FailureStageSchema> | null {
  const stage = code ? ERROR_RULES.get(code)?.stage : undefined;
  if (stage === 'STOPPING' || (code && phaseName === 'STOPPING')) return 'STOPPING';
  const existing = stringValue(raw);
  if (existing === 'CODEX') return 'CLI';
  if (existing === 'INPUT' || existing === 'PREPARING' || existing === 'CLI'
    || existing === 'RESULT' || existing === 'STOPPING' || existing === 'QUERY') return existing;
  if (!code) return null;
  return stage ?? (code.startsWith('TASK_') ? 'QUERY' : 'CLI');
}

function nextAction(code: string | null, canResume: boolean): string | null {
  if (!code) return null;
  const action = ERROR_RULES.get(code)?.nextAction;
  if (action) return action;
  if (canResume) return '检查保留的文件和任务状态，确认进程已停止后可使用 conversationId 续接。';
  return '检查错误信息、工作区和 Codex 状态后再决定是否重新提交。';
}

function resumeExample(value: Record<string, unknown>, status: z.infer<typeof PublicStatusSchema>, code: string | null): string | null {
  const conversationId = stringValue(value.conversationId);
  const workspaceDir = stringValue(value.workspaceDir);
  if (!conversationId || !workspaceDir || status === 'RUNNING' || status === 'SUCCESS') return null;
  if (code && (PRE_EXECUTION_CODES.has(code) || ERROR_RULES.get(code)?.noResume)) return null;
  const readOnly = value.readOnly === true || value.mode === 'ask';
  const tool = readOnly ? 'codex_ask' : 'codex_code';
  const args = { workspace_dir: workspaceDir, conversation_id: conversationId,
    prompt: '上次执行中断了。请在已有进度基础上继续完成原任务，直接给出完整结论。' };
  return `用${tool}续接：${JSON.stringify(args)}`;
}

function progressOf(value: Record<string, unknown>): z.infer<typeof ProgressSchema> {
  const progress = objectValue(value.progress);
  const files = numberValue(progress.filesChanged) ?? numberValue(progress.files) ?? 0;
  const filesRead = numberValue(progress.filesRead) ?? 0;
  const commands = numberValue(progress.commandsRun) ?? numberValue(progress.commands) ?? 0;
  const toolCalls = numberValue(progress.toolCalls) ?? 0;
  const responseChars = (value.status === 'SUCCESS' ? stringValue(value.response)?.length : undefined) ?? numberValue(progress.responseChars)
    ?? stringValue(value.partialResponse)?.length ?? stringValue(value.response)?.length ?? 0;
  return { filesRead: Math.max(0, Math.floor(filesRead)), filesChanged: Math.max(0, Math.floor(files)),
    commandsRun: Math.max(0, Math.floor(commands)), toolCalls: Math.max(0, Math.floor(toolCalls)),
    responseChars: Math.max(0, Math.floor(responseChars)) };
}

function activityOf(value: Record<string, unknown>, currentPhase: z.infer<typeof PhaseSchema>): z.infer<typeof ActivitySchema> | null {
  const raw = objectValue(value.lastActivity ?? objectValue(value.progress).lastActivity);
  const tool = capped(raw.tool ?? value.activeTool, 128);
  const file = capped(raw.file ?? value.activeFile, 2048);
  const command = capped(raw.command ?? value.recentCommand, 512);
  return tool || file || command ? { phase: currentPhase, tool, file, command } : null;
}

function recentToolsOf(value: Record<string, unknown>): z.infer<typeof RecentToolSchema>[] {
  const progress = objectValue(value.progress);
  const raw = Array.isArray(value.recentTools) ? value.recentTools
    : Array.isArray(progress.recentTools) ? progress.recentTools : [];
  return raw.slice(-MAX_RECENT_TOOLS).map((entry, index) => {
    const item = objectValue(entry);
    return {
      stepId: capped(item.stepId, 256) ?? String(index),
      stepIndex: numberValue(item.stepIndex) === undefined ? null : Math.max(0, Math.floor(numberValue(item.stepIndex)!)),
      tool: capped(item.tool, 128), file: capped(item.file, 2048), command: capped(item.command, 512),
      state: item.state === 'DONE' || value.status !== 'RUNNING' ? 'DONE' : 'ACTIVE',
      success: typeof item.success === 'boolean' ? item.success : null
    };
  });
}

function rawLogOf(value: Record<string, unknown>): z.infer<typeof RawLogSchema> | null {
  const provided = RawLogSchema.safeParse(value.rawLog);
  if (provided.success) return provided.data;
  const file = stringValue(value.debugLogPath);
  if (!file) return null;
  if (file.length > MAX_DEBUG_LOG_PATH_CHARS) throw new Error('debugLogPath exceeds max length');
  return { path: file, maxBytes: MAX_DEBUG_LOG_BYTES, writtenBytes: 0, truncated: false };
}

function resolveExecutionState(
  value: Record<string, unknown>,
  status: z.infer<typeof PublicStatusSchema>,
  currentPhase: z.infer<typeof PhaseSchema>,
  errorCode: string | null,
  conversationId: string | null,
  activity: z.infer<typeof ActivitySchema> | null,
  recentTools: z.infer<typeof RecentToolSchema>[],
  counts: z.infer<typeof ProgressSchema>
) {
  // 旧记录的 armed 只证明进程保护已启动，续接时也可能在预检前就持有原会话 ID。
  const executionStarted = typeof value.executionStarted === 'boolean' ? value.executionStarted
    : currentPhase !== 'PREPARING' && value.failureStage !== 'PREPARING' && !PRE_EXECUTION_CODES.has(errorCode ?? '')
      && (!!conversationId || status === 'SUCCESS' || !!activity || recentTools.length > 0
        || Object.values(counts).some(count => count > 0));
  const stopping = errorCode === 'PROCESS_TERMINATION_UNCONFIRMED' || currentPhase === 'STOPPING';
  const managedProcess = stopping || errorCode === 'TURN_START_UNCONFIRMED' || value.managedProcess === 'UNKNOWN' ? 'UNKNOWN'
    : !executionStarted ? 'NOT_STARTED' : status === 'RUNNING' ? 'ALIVE' : 'EXITED';
  const executionStatus = stopping ? 'STOPPING' : status === 'TIMEOUT' || status === 'CANCELLED' ? status
    : stringValue(value.executionStatus) ?? stringValue(value.status) ?? 'FAILED';
  const example = managedProcess === 'EXITED' && value.resumeAvailable !== false ? resumeExample(value, status, errorCode) : null;
  return { executionStarted, managedProcess, executionStatus, example } as const;
}

export function normalizeTaskResult(input: ToolResult, unchanged = false): TaskResult {
  const value = objectValue(input);
  const status = publicStatus(value.status);
  const currentPhase = phase(value.phase, value.mode, status);
  const errorCode = stringValue(value.errorCode) ?? null;
  const conversationId = stringValue(value.conversationId) ?? null;
  const response = stringValue(value.response) ?? '';
  const partialResponse = capped(value.partialResponse, MAX_PARTIAL_RESPONSE_CHARS);
  const startedAt = iso(value.startedAt);
  const finishedAt = iso(value.finishedAt);
  const elapsed = numberValue(value.elapsedSeconds) ?? (startedAt ? Math.max(0, ((finishedAt ? Date.parse(finishedAt) : Date.now()) - Date.parse(startedAt)) / 1000) : null);
  const progress = objectValue(value.progress);
  const activity = activityOf(value, currentPhase);
  const recentTools = recentToolsOf(value);
  const newest = [...recentTools].reverse();
  const hasToolHistory = Array.isArray(value.recentTools) || Array.isArray(progress.recentTools);
  const active = status === 'RUNNING' && currentPhase !== 'STOPPING'
    ? (hasToolHistory ? newest.find(item => item.state === 'ACTIVE') : activity) : null;
  const counts = progressOf(value);
  const cliError = capped(value.cliError ?? value.error, 8192);
  const mode = stringValue(value.mode);
  const { executionStarted, managedProcess, executionStatus, example } = resolveExecutionState(
    value, status, currentPhase, errorCode, conversationId, activity, recentTools, counts);
  const result: TaskResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    status, executionStatus,
    taskId: stringValue(value.taskId) ?? null,
    workspaceDir: stringValue(value.workspaceDir) ?? null,
    executionWorkspaceDir: stringValue(value.executionWorkspaceDir) ?? stringValue(value.workspaceDir) ?? null,
    model: stringValue(value.model) ?? null,
    effort: stringValue(value.effort) ?? null,
    cliMode: stringValue(value.cliMode) ?? (mode === 'ask' || mode === 'code' ? mode : null),
    autoApprove: value.autoApprove === true,
    readOnly: value.readOnly === true || value.mode === 'ask',
    cliStatus: stringValue(value.cliStatus) ?? stringValue(value.status) ?? null,
    cliPermissionMode: stringValue(value.cliPermissionMode)
      ?? (value.readOnly === true || value.mode === 'ask' ? 'read-only' : value.autoApprove === true ? 'auto' : 'on-request'),
    stderrTail: capped(value.stderrTail ?? value.stderr, 8192) ?? '',
    usageScope: value.usageScope === 'session' ? 'session' : 'unknown',
    response,
    partialResponse: status === 'SUCCESS' ? null : partialResponse,
    errorCode,
    cliError,
    errorMessage: capped(value.errorMessage ?? cliError, 8192),
    failureStage: failureStage(errorCode, currentPhase, value.failureStage),
    nextAction: value.resumeAvailable === false
      ? '无法核验该会话的登记。请核对原任务、已保存的进度和工作区，避免重复执行。'
      : nextAction(errorCode, example !== null),
    exitReason: capped(value.exitReason, 1024),
    processExitCode: numberValue(value.processExitCode) === undefined ? null : Math.trunc(numberValue(value.processExitCode)!),
    conversationId,
    executionStarted,
    revision: Math.max(0, Math.floor(numberValue(value.revision) ?? 0)),
    unchanged,
    currentPhase,
    elapsedSeconds: elapsed === null ? null : Math.max(0, elapsed),
    startedAt, finishedAt,
    lastObservedAt: iso(value.lastObservedAt) ?? finishedAt ?? startedAt,
    lastOutputAt: iso(value.lastOutputAt) ?? iso(progress.lastOutputAt),
    lastProgressAt: iso(value.lastProgressAt) ?? iso(progress.lastProgressAt),
    lastActivity: activity,
    activeTool: active?.tool ?? null,
    activeFile: active?.file ?? null,
    recentCommand: activity?.command ?? capped(value.recentCommand, 512) ?? newest.find(item => item.command)?.command ?? null,
    recentTools,
    latestText: capped(value.latestText ?? progress.latestText ?? value.partialResponse ?? value.response, MAX_LATEST_TEXT_CHARS) ?? '',
    managedProcess,
    identityDiagnostic: capped(value.identityDiagnostic, 512),
    deadlineAt: iso(value.deadlineAt ?? value.deadline),
    usage: value.usage && typeof value.usage === 'object' && !Array.isArray(value.usage) ? value.usage as Record<string, unknown> : null,
    upstreamDurationSeconds: numberValue(value.upstreamDurationSeconds) === undefined ? null : Math.max(0, numberValue(value.upstreamDurationSeconds)!),
    rawLog: rawLogOf(value),
    workspaceChanged: typeof value.workspaceChanged === 'boolean' ? value.workspaceChanged : undefined,
    workspaceChangeSummary: Array.isArray(value.workspaceChangeSummary)
      ? value.workspaceChangeSummary.filter((item): item is string => typeof item === 'string').slice(0, 20).map(item => clean(item).slice(0, 4096)) : undefined,
    progress: counts,
    progressRevision: Math.max(0, Math.floor(numberValue(value.progressRevision)
      ?? numberValue(progress.progressRevision) ?? numberValue(value.revision) ?? 0)),
    resumeExample: example,
    partialOutputPath: stringValue(value.partialOutputPath) ?? null
  };
  return TaskResultSchema.parse(result);
}

export function summarizeTask(result: TaskResult): TaskSummary {
  const summary: TaskSummary = {
    summary: true, schemaVersion: RESULT_SCHEMA_VERSION, taskId: result.taskId, status: result.status,
    executionStatus: result.executionStatus, revision: result.revision, unchanged: result.unchanged,
    currentPhase: result.currentPhase, elapsedSeconds: result.elapsedSeconds, managedProcess: result.managedProcess,
    identityDiagnostic: result.identityDiagnostic, lastActivity: result.lastActivity,
    lastProgressAt: result.lastProgressAt, activeTool: result.activeTool, activeFile: result.activeFile,
    recentCommand: result.recentCommand, errorCode: result.errorCode, failureStage: result.failureStage,
    errorMessage: result.errorMessage?.slice(0, 512) ?? null, nextAction: result.nextAction?.slice(0, 512) ?? null,
    progressRevision: result.progressRevision,
    progress: { filesRead: result.progress.filesRead, filesChanged: result.progress.filesChanged,
      commandsRun: result.progress.commandsRun, toolCalls: result.progress.toolCalls,
      elapsedSeconds: result.elapsedSeconds, phase: result.currentPhase },
    exitReason: result.exitReason?.slice(0, 512) ?? null,
    resumeExample: result.resumeExample?.slice(0, 2048) ?? null
  };
  return TaskSummarySchema.parse(summary);
}

function resetTime(value: unknown): string | null {
  const number = numberValue(value);
  if (number === undefined) return null;
  const milliseconds = number < 10_000_000_000 ? number * 1000 : number;
  return iso(milliseconds);
}

function quotaBucket(id: string, value: unknown) {
  const raw = objectValue(value);
  const used = numberValue(raw.usedPercent);
  const windowMinutes = numberValue(raw.windowDurationMins);
  return {
    id, name: id === 'primary' ? 'Primary' : 'Secondary',
    window: windowMinutes === undefined ? 'unknown' : `${Math.max(0, Math.floor(windowMinutes))}m`,
    remaining_fraction: used === undefined ? null : Math.max(0, Math.min(1, (100 - used) / 100)),
    remaining_amount: null,
    reset_time: resetTime(raw.resetsAt)
  };
}

export function normalizeQuota(input: ToolResult): QuotaResult {
  const status = input.status === 'SUCCESS' ? 'SUCCESS' : 'ERROR';
  const data = objectValue(input.data);
  const groups: z.infer<typeof QuotaGroupSchema>[] = [];
  const rateLimits = objectValue(data.rateLimits);
  const byId = objectValue(data.rateLimitsByLimitId);
  // 多组视图可能只含附加额度。同一 limitId 的非空字段互补，保留默认额度的告警。
  const all = new Map<string, Record<string, unknown>>();
  if (Object.keys(rateLimits).length) all.set(stringValue(rateLimits.limitId) ?? 'codex', rateLimits);
  for (const [key, raw] of Object.entries(byId)) {
    const entry = objectValue(raw);
    const id = stringValue(entry.limitId) ?? key;
    const previous = all.get(id);
    all.set(id, previous ? { ...previous, ...Object.fromEntries(Object.entries(entry).filter(([, v]) => v != null)) } : entry);
  }
  const reachedWarnings: string[] = [];
  if (data.ordinaryUsageAllowed === false) reachedWarnings.push('当前账户普通用量不可用，请核对账户额度。');
  for (const [id, source] of all) {
    const name = (stringValue(source.limitName) ?? id).slice(0, 256);
    const buckets = ['primary', 'secondary'].filter(key => source[key] !== null && source[key] !== undefined)
      .map(key => quotaBucket(key, source[key]));
    const reached = stringValue(source.rateLimitReachedType);
    if (reached) reachedWarnings.push(`${name} 已触发限额（${reached.slice(0, 128)}）`);
    if ((buckets.length || reached) && groups.length < MAX_QUOTA_GROUPS) {
      groups.push({ name, ...(reached ? { description: (`已触发限额：${reached}`).slice(0, 4096) } : {}), buckets });
    }
  }
  const bucketWarnings = groups.flatMap(group => group.buckets.flatMap(bucket =>
    bucket.remaining_fraction !== null && bucket.remaining_fraction <= 0.1
      ? [`${group.name} ${bucket.name} 额度剩余不足 10%`] : []));
  const warnings = [...reachedWarnings, ...bucketWarnings].map(warning => clean(warning)).slice(0, MAX_QUOTA_WARNINGS);
  const errorCode = stringValue(input.errorCode) ?? null;
  return QuotaResultSchema.parse({ status, checkedAt: new Date().toISOString(), warnings,
    errorCode, errorMessage: capped(input.error ?? input.errorMessage, 8192), groups });
}

export function normalizeModels(input: ToolResult): Record<string, unknown> {
  const data = objectValue(input.data);
  return ModelsDataSchema.parse({ status: input.status === 'SUCCESS' ? 'SUCCESS' : 'ERROR',
    models: Array.isArray(data.models) ? data.models.slice(0, 256) : [],
    errorCode: stringValue(input.errorCode) ?? null, errorMessage: capped(input.error ?? input.errorMessage, 8192) });
}

export function normalizeTasks(input: ToolResult): Record<string, unknown> {
  const workspaceDir = stringValue(input.workspaceDir) ?? '';
  const tasks = Array.isArray(input.tasks) ? input.tasks.slice(0, 100).map(item => {
    const value = objectValue(item);
    return {
      taskId: stringValue(value.taskId) ?? '', mode: stringValue(value.mode) ?? 'ask',
      workspaceDir: stringValue(value.workspaceDir) ?? workspaceDir,
      status: publicStatus(value.status), phase: phase(value.phase, value.mode, publicStatus(value.status)),
      startedAt: iso(value.startedAt), finishedAt: iso(value.finishedAt),
      revision: Math.max(0, Math.floor(numberValue(value.revision) ?? 0)),
      errorCode: stringValue(value.errorCode) ?? null
    };
  }) : [];
  return TasksDataSchema.parse({ status: input.status === 'SUCCESS' ? 'SUCCESS' : 'ERROR', workspaceDir, tasks,
    errorCode: stringValue(input.errorCode) ?? null, errorMessage: capped(input.error ?? input.errorMessage, 8192) });
}

export function errorTask(code: string, message: string, taskId?: string): TaskResult {
  return normalizeTaskResult({ status: 'FAILED', executionStatus: code, taskId, errorCode: code, error: message });
}

export function isPublicError(value: TaskResult | QuotaResult): boolean {
  return value.status !== 'RUNNING' && value.status !== 'SUCCESS' || !!value.errorCode;
}
