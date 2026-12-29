export type Obj = Record<string, unknown>;

export const MAX_ERROR_CHARS = 1500;
export const MAX_PARTIAL_RESPONSE_CHARS = 8000;
export const MAX_DELTA_BUFFER_CHARS = 12000;
export const MAX_LATEST_TEXT_CHARS = 4000;
export const MAX_DEBUG_LOG_BYTES = 5 * 1024 * 1024;
export const DEBUG_LOG_SOFT_LIMIT = MAX_DEBUG_LOG_BYTES - 1024;
export const MAX_DEBUG_LOG_PATH_CHARS = 4096;
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_RECENT_TOOLS = 5;
export const MAX_QUOTA_GROUPS = 16;
export const MAX_QUOTA_WARNINGS = 256;

export function obj(value: unknown): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
}

export const str = (v: unknown): string => typeof v === 'string' ? v : '';

export function redact(message: string): string {
  // 认证方案可能在引号内或外。旧记录可能只遮住了方案，未闭合的引号按行尾截断。
  const credential = /(authorization["']?\s*[:=]\s*(?:(?:Bearer|Basic|\[已隐藏\])[ \t]+)?|Bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)["']?\s*[:=]\s*)("(?:[^"\\\r\n]|\\[^\r\n])*["\\]?|'(?:[^'\\\r\n]|\\[^\r\n])*['\\]?|[^\s"',}]+)/gi;
  return message.replace(credential, (_, prefix: string, value: string) => {
    const quote = value[0];
    if (quote !== '"' && quote !== "'") {
      // 无方案的认证值加引号，避免再次清洗时将占位符误认作旧版认证方案。
      return prefix + (/^authorization["']?\s*[:=]\s*$/i.test(prefix) ? '"[已隐藏]"' : '[已隐藏]');
    }
    const scheme = /^authorization/i.test(prefix) ? value.slice(1).match(/^(?:Bearer|Basic|\[已隐藏\])[ \t]+/i)?.[0] : '';
    return prefix + quote + (scheme ?? '') + '[已隐藏]' + quote;
  })
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, '[已隐藏]');
}

export function clean(message: string): string {
  const safe = redact(message);
  // 截断可能只留下认证方案的一部分，按可见文本再遮一次。
  if (safe.length <= MAX_ERROR_CHARS) return safe;
  return redact(safe.slice(0, MAX_ERROR_CHARS)).slice(0, MAX_ERROR_CHARS);
}
