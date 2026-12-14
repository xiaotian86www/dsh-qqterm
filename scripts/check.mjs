#!/usr/bin/env node
/**
 * 本地门禁：分层 → 构建 → 测试 →（可选）客户端类型检查。
 *
 *   node scripts/check.mjs [--client]
 *
 *   --client    额外跑客户端类型检查
 */
import { createRunner } from './lib/run.mjs';

const { log, fail, run } = createRunner('check');

function usage() {
  console.log('用法：node scripts/check.mjs [--client]');
  console.log('  --client    额外跑客户端类型检查');
}

const options = { client: false };
for (const arg of process.argv.slice(2)) {
  if (arg === '--client') {
    options.client = true;
  } else if (arg === '-h' || arg === '--help') {
    usage();
    process.exit(0);
  } else {
    fail(`未知参数 ${arg}（--help 查看用法）`);
  }
}

run('node', ['scripts/check-layering.mjs']);
run('pnpm', ['build']);
run('pnpm', ['test']);
if (options.client) run('pnpm', ['typecheck:client']);

log('通过');
