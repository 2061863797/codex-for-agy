export interface Config {
  stateDir: string;
  codexPath?: string;
  defaultModel?: string;
  defaultEffort?: string;
  defaultAutoApprove: boolean;
}

export interface TaskInput {
  prompt: string;
  workspace_dir: string;
  context?: string;
  model?: string;
  effort?: string;
  conversation_id?: string;
  auto_approve?: boolean;
  async_mode?: boolean;
  read_only?: boolean;
  timeout_minutes?: number;
  execution_timeout_minutes?: number;
  debug_log?: boolean;
}

export interface StatusInput {
  task_id?: string;
  workspace_dir?: string;
  view?: 'summary' | 'full' | 'models' | 'tasks';
  wait_for?: 'terminal' | 'progress' | 'revision';
  wait_ms?: number;
  after_revision?: number;
}

export type ToolResult = Record<string, unknown>;
export type Mode = 'ask' | 'code';

export interface Progress {
  phase: string;
  commands: number;
  files: number;
  conversationId?: string;
  partialResponse?: string;
}

export interface Execution {
  status: 'SUCCESS' | 'FAILED' | 'CANCELLED';
  response?: string;
  conversationId?: string;
  model?: string;
  effort?: string;
  error?: string;
  errorCode?: string;
  partialResponse?: string;
}
