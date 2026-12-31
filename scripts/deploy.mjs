#!/usr/bin/env node
/**
 * 本地发布：拉取当前上游 → 跑门禁 → 打包 → 装进指定 profile。
 *
 *   node scripts/deploy.mjs <profile>
 *
 *   profile   目标 profile（必填）
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { createRunner, root } from './lib/run.mjs';
import { writeReloadComment } from './lib/patch-comment.mjs';

const { log, fail, run, capture } = createRunner('deploy');

function usage() {
  console.log('用法：node scripts/deploy.mjs <profile>');
  console.log('  profile   目标 profile（必填）');
  console.log('  发布前自动快进到 origin/main（要求当前在 main、工作树干净），再构建 + 测试。');
}

const options = { profile: null };
for (const arg of process.argv.slice(2)) {
  if (arg === '-h' || arg === '--help') {
    usage();
    process.exit(0);
  } else if (arg.startsWith('-')) {
    fail(`未知参数 ${arg}（--help 查看用法）`);
  } else if (!options.profile) {
    options.profile = arg;
  } else {
    fail(`多余参数 ${arg}（--help 查看用法）`);
  }
}
if (!options.profile) {
  usage();
  fail('缺少 profile 参数（--help 查看用法）');
}

const branch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== 'main') fail(`要求当前在 main（现在是 ${branch}）`);
const dirty = capture('git', ['status', '--porcelain']);
if (dirty) fail(`工作树不干净，先提交或清理：\n${dirty.split('\n').slice(0, 5).join('\n')}`);
const before = capture('git', ['rev-parse', 'HEAD']);
run('git', ['pull', '--ff-only']);
const after = capture('git', ['rev-parse', 'HEAD']);
if (before === after) {
  log('已是最新');
} else {
  log(`HEAD ${before.slice(0, 7)} → ${after.slice(0, 7)}`);
  const lockfileChanged =
    spawnSync('git', ['diff', '--quiet', before, after, '--', 'pnpm-lock.yaml'], { cwd: root }).status === 1;
  if (lockfileChanged) run('pnpm', ['install', '--frozen-lockfile']);
}
if (!existsSync(join(root, 'node_modules'))) {
  run('pnpm', ['install', '--frozen-lockfile']);
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
log(`发布 ${pkg.name}@${pkg.version} → ${options.profile}`);

run('node', ['scripts/check.mjs']);

const packDir = join(root, '.pack');
mkdirSync(packDir, { recursive: true });
run('pnpm', ['pack', '--pack-destination', '.pack']);

const base = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}`;
const packed = join(packDir, `${base}.tgz`);
if (!existsSync(packed)) fail(`没找到打包产物: ${packed}`);

function stamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

let target = join(packDir, `${base}-${stamp(new Date())}.tgz`);
for (let index = 2; existsSync(target); index += 1) {
  target = join(packDir, `${base}-${stamp(new Date())}-${index}.tgz`);
}
renameSync(packed, target);
log(`产物 ${target}`);

run('dsh', ['plugin', '--profile', options.profile, 'add', `file:${target.split('\\').join('/')}`]);

const dshHome = (process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
const profileDir = join(dshHome, 'profiles', options.profile.toLowerCase() === 'desktop' ? 'desktop' : options.profile);
const patchFile = join(profileDir, 'cordis.patch.yml');
if (existsSync(patchFile)) {
  // 包更新不会触发 profile 重算，而 HMR 只监听 profile manifest 与用户补丁层；
  // 写入本次产物的文件名使补丁文本变化且不改变配置语义，触发一次只替换已变更模块的重算。
  try {
    const original = readFileSync(patchFile, 'utf8');
    writeFileSync(patchFile, writeReloadComment(original, basename(target)));
    log(`已触发 ${options.profile} 热重载`);
  } catch {
    log(`无法写入 ${patchFile}，未触发热重载`);
  }
} else {
  log(`未找到 ${patchFile}，跳过热重载触发`);
}

console.log(`\n[deploy] 已装进 ${options.profile}。`);
