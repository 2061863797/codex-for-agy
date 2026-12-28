import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { queryCodex } from '../codex/index.js';
import { absolutePath, effortName, modelName } from '../config.js';
import { cancelTask, submitTask, taskStatus } from '../tasks/index.js';
import type { Config, StatusInput, ToolResult } from '../types.js';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
// 分别生成两个字段，避免 JSON Schema 输出指向同级属性的 $ref。
const minutes = () => z.number().positive().max(1440).optional();
const task = {
  prompt: z.string().min(1).max(24000).refine(value => value.trim().length > 0, '任务不能为空')
    .describe('任务目标、范围与验收要求，最多 24,000 字符。'),
  workspace_dir: absolutePath.describe('已存在的工作区绝对路径。'),
  context: z.string().max(20000).optional().describe('补充材料，最多 20,000 字符。'),
  model: modelName.optional().describe('省略时使用已登记会话、服务配置或 Codex 默认模型。'),
  effort: effortName.optional().describe('推理强度。用 codex_status 的 models 视图查看支持的值。'),
  conversation_id: id.optional().describe('续接本服务在同一目录中已结束的会话。省略时新建。'),
  auto_approve: z.boolean().optional().describe('编码时默认开启 Codex 自动复核，仍受沙箱约束。只读任务禁止升级权限。'),
  async_mode: z.boolean().optional().describe('true 时后台执行，接单后返回 taskId。默认同步等待。'),
  timeout_minutes: minutes().describe('同步等待上限（分钟），默认 45 秒。到期返回 taskId，任务继续。不能与 async_mode=true 同用。'),
  execution_timeout_minutes: minutes().describe('执行期限（分钟），超时请求中断。默认不限制。'),
  debug_log: z.boolean().optional().describe('启用经过脱敏的诊断日志，默认关闭。')
};
const status = {
  task_id: id.optional().describe('原任务的 taskId。'),
  view: z.enum(['full', 'summary', 'models', 'tasks']).optional().describe('full 读取结果，summary 只读状态，models 查模型，tasks 按目录找回任务。'),
  workspace_dir: absolutePath.optional().describe('仅配合 view=tasks，查找该工作区活动和未领取的任务。'),
  wait_for: z.enum(['terminal', 'progress', 'revision']).optional().describe('分别等待任务结束、明显进展或任意版本变化。'),
  wait_ms: z.number().int().min(0).max(60000).optional().describe('最长等待毫秒数，默认立即返回。'),
  after_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
    .describe('仅用于按 revision 等待，传入上次返回的版本号。')
};

function invalid(error: string): ToolResult {
  return { status: 'FAILED', errorCode: 'INVALID_ARGUMENT', error };
}

async function getStatus(config: Config, args: StatusInput, signal: AbortSignal): Promise<ToolResult> {
  if (args.view === 'tasks') {
    if (!args.workspace_dir || Object.keys(args).length !== 2) return invalid('view=tasks 只能搭配 workspace_dir');
    return taskStatus(config, args, signal);
  }
  if (args.workspace_dir) return invalid('workspace_dir 必须配合 view=tasks');
  if (args.view === 'models') {
    if (Object.keys(args).length !== 1) return invalid('view=models 不能与其他参数同用');
    return queryCodex(config, 'models');
  }
  if (!args.task_id) {
    if (Object.keys(args).length) return invalid('查询额度请传空对象，查询任务需要 task_id');
    return queryCodex(config, 'quota');
  }
  if (args.after_revision !== undefined && args.wait_for && args.wait_for !== 'revision') {
    return invalid('after_revision 仅可用于按 revision 等待');
  }
  if (args.wait_for === 'revision' && args.after_revision === undefined) return invalid('按 revision 等待需要 after_revision');
  if (args.wait_ms && !args.wait_for && args.after_revision === undefined) return invalid('等待时请指定 wait_for 或 after_revision');
  return taskStatus(config, args, signal);
}

const output = z.object({
  schemaVersion: z.literal(1),
  status: z.enum(['RUNNING', 'SUCCESS', 'FAILED', 'CANCELLED', 'TIMEOUT']),
  kind: z.enum(['task', 'tasks', 'quota', 'models']),
  taskId: z.string().optional(),
  conversationId: z.string().optional(),
  revision: z.number().int().optional(),
  phase: z.string().optional(),
  response: z.string().optional(),
  partialResponse: z.string().optional(),
  workspaceChanged: z.boolean().optional(),
  workspaceChangeSummary: z.array(z.string()).optional(),
  tasks: z.array(z.object({ taskId: z.string(), status: z.string() }).passthrough()).optional(),
  data: z.object({}).passthrough().optional(),
  errorCode: z.string().optional(),
  error: z.string().optional()
}).passthrough();

function reply(kind: string, result: ToolResult): CallToolResult {
  const payload = { ...result, kind, schemaVersion: 1 };
  return {
    isError: result.status !== 'SUCCESS' && result.status !== 'RUNNING' || !!result.errorCode,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}

export function createServer(config: Config, version: string): McpServer {
  const server = new McpServer({ name: 'codex-for-agy', title: 'Codex for agy', version });
  const calls = new Map<string, (args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult>>();

  function register<S extends z.ZodRawShape>(name: string, description: string, shape: S,
    execute: (args: z.output<z.ZodObject<S>>, signal: AbortSignal) => Promise<ToolResult>) {
    const schema = z.object(shape).strict();
    const invoke = async (args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> => {
      const kind = name !== 'codex_status' ? 'task'
        : args.view === 'models' || args.view === 'tasks' ? args.view : args.task_id === undefined ? 'quota' : 'task';
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const message = issue.code === 'unrecognized_keys' ? '存在未支持的参数，请按工具定义调用'
          : issue.path.join('.') + ' 参数无效。' + (issue.code === 'invalid_enum_value' ? '允许的值为 ' + issue.options.join('、') : issue.message);
        return reply(kind, invalid(message));
      }
      try {
        return reply(kind, await execute(parsed.data, signal));
      } catch {
        return reply(kind, { status: 'FAILED', errorCode: 'TOOL_FAILED', error: '工具调用失败，请检查本机配置、状态目录及访问权限。' });
      }
    };
    calls.set(name, invoke);
    server.registerTool(name, {
      description, inputSchema: schema, outputSchema: output,
      annotations: {
        readOnlyHint: name === 'codex_status' || name === 'codex_ask',
        destructiveHint: name === 'codex_code',
        idempotentHint: name === 'codex_status' || name === 'codex_cancel_task',
        openWorldHint: name !== 'codex_cancel_task'
      }
    }, (args, extra) => invoke(args, extra.signal));
  }

  async function delegate(mode: 'ask' | 'code', input: z.output<z.ZodObject<typeof task>>, signal: AbortSignal): Promise<ToolResult> {
    if (input.async_mode && input.timeout_minutes !== undefined) {
      return invalid('async_mode=true 时请省略同步等待参数 timeout_minutes');
    }
    return submitTask(config, mode, input, signal);
  }

  register('codex_ask', '请本机 Codex 只读分析、问答或复核。RUNNING 时按 taskId 查询原任务。',
    { ...task, read_only: z.literal(true).optional().describe('只允许 true，需要修改请使用 codex_code。') },
    (args, signal) => delegate('ask', args, signal));
  register('codex_code', '在用户授权范围内请本机 Codex 编码和测试。失败或取消保留改动，调用方需检查结果。',
    task, (args, signal) => delegate('code', args, signal));
  register('codex_status', '空参数查额度，view=models 查模型，view=tasks 加 workspace_dir 找回任务。'
    + '有 task_id 时默认 full 领取结果，summary 只查进度和状态。等待结果用 wait_for=terminal 和 wait_ms，等待进度用 progress，'
    + '等待版本变化用 revision 加 after_revision。RUNNING 时继续按同一 ID 查。', status, (args, signal) => getStatus(config, args, signal));
  register('codex_cancel_task', '按 task_id 请求中断。确认终态前请继续查询，已完成的任务返回原结果，不还原文件。',
    { task_id: id }, (args, signal) => cancelTask(config, args.task_id, signal));

  // 在 SDK 默认的参数错误处理之前统一校验，使失败结果也保留 structuredContent。
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args, task } = request.params;
    if (task) return reply('task', invalid('请用 async_mode 提交后台任务'));
    const handler = calls.get(name);
    return handler ? handler(args ?? {}, extra.signal) : reply('task', { status: 'FAILED', errorCode: 'TOOL_NOT_FOUND', error: '工具不存在' });
  });
  return server;
}
