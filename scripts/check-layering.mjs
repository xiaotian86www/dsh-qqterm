#!/usr/bin/env node
/**
 * 分层门禁：功能层（src/features）不得引用其它层。
 *
 * 功能层是最顶层，其它层依赖它；它只能引用自己、根级共享（src/types.ts、
 * src/config.ts、src/shared/**）与第三方包。跨层引用在类型上编得过，只有
 * 这条扫描能拦住；命令层把命令表包成端口交给功能层，方向也不倒过来。
 *
 *   node scripts/check-layering.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const featuresDir = join(srcDir, 'features');

/** 根级共享模块：不属于任何层，谁都可以读 */
const SHARED_ROOT_FILES = new Set(['types.ts', 'config.ts']);
const SHARED_DIRS = ['shared'];

const PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

function allowedTarget(abs) {
  const rel = relative(srcDir, abs);
  if (rel.startsWith('..') || rel.startsWith(sep)) return allowedInside(abs);
  const posix = rel.split(sep).join('/');
  if (SHARED_ROOT_FILES.has(posix)) return true;
  return SHARED_DIRS.some((dir) => posix.startsWith(`${dir}/`));
}

function allowedInside(abs) {
  const rel = relative(featuresDir, abs);
  return !rel.startsWith('..') && !rel.startsWith(sep);
}

const violations = [];
const files = sourceFiles(featuresDir);

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      if (allowedInside(target) || allowedTarget(target)) continue;
      violations.push({
        file: relative(root, file).split(sep).join('/'),
        line: lineAt(text, match.index),
        spec,
      });
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.spec}`);
  console.error(`\n✗ 功能层引用了其它层：${violations.length} 处`);
  console.error('  功能层只能引用自己、src/types.ts、src/config.ts、src/shared/**');
  process.exit(1);
}

console.log(`✓ 功能层分层检查通过：${files.length} 个文件`);
