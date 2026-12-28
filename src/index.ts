#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { runDoctor } from './doctor.js';
import { loadConfig } from './config.js';
import { createServer } from './tools/index.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (args.length === 1 && args[0] === '--version') {
    process.stdout.write(version + '\n');
    return;
  }
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write([
      'Codex for agy ' + version,
      'codex-for-agy [--doctor | --version | --help]',
      '不带参数时通过标准输入和输出提供 MCP 服务。',
      '--doctor   检查本机 Codex、登录和状态目录，输出 JSON，不发起模型任务。',
      '--version  显示服务版本。',
      '--help     查看使用方法。',
      'CODEX_FOR_AGY_CONFIG 指定用户配置文件，CODEX_FOR_AGY_CODEX_PATH 和 CODEX_FOR_AGY_STATE_DIR 覆盖对应路径。请传绝对路径。'
    ].join('\n') + '\n');
    return;
  }
  if (process.env.CODEX_FOR_AGY_CHILD === '1') throw new Error('禁止在本服务委派的 Codex 环境中递归启动 MCP。');
  if (args.length === 1 && args[0] === '--doctor') {
    const report = await runDoctor(loadConfig());
    process.stdout.write(JSON.stringify({ ...report, schemaVersion: 1, version }) + '\n');
    process.exitCode = report.status === 'SUCCESS' ? 0 : 1;
    return;
  }
  if (args.length) throw new Error('不支持该启动参数，请运行 codex-for-agy --help。');
  const server = createServer(loadConfig(), version);
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    // 断开 MCP 只结束前端。已接单的 worker 继续持有自己的 App Server。
    void server.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdout.once('error', shutdown);
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  const message = error instanceof Error ? error.message : '服务启动失败';
  if (process.argv[2] === '--doctor') {
    const errorCode = message.startsWith('INVALID_CONFIG') ? 'INVALID_CONFIG' : 'DOCTOR_FAILED';
    process.stdout.write(JSON.stringify({ schemaVersion: 1, kind: 'doctor', status: 'FAILED', errorCode, error: message }) + '\n');
  } else {
    process.stderr.write(message + '\n');
  }
  process.exitCode = 1;
});
