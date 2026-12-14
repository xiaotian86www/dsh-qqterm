#!/usr/bin/env node
/**
 * 分层门禁：按方向矩阵检查 src/** 的跨层引用。
 *
 * 允许的方向只写「A 能依赖谁」；同层、src/shared/** 与根级 src/types.ts、
 * src/config.ts 对所有层开放。装配根（src 下的单文件）不参与检查。
 * 新目录没有登记就是只能引用自己与共享：先补矩阵，再使用。
 *
 *   node scripts/check-layering.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');

const LAYERS = {
  client: [],
  commands: ['features', 'middleware', 'model', 'plugins', 'reload', 'session', 'shell', 'transport'],
  features: [],
  gateway: ['commands', 'features', 'media', 'middleware', 'plugins', 'reload', 'session', 'transport'],
  host: [],
  media: [],
  middleware: ['features', 'transport'],
  model: ['host'],
  plugins: ['commands', 'features'],
  reload: ['features'],
  session: ['features', 'host', 'model'],
  setup: [],
  shell: [],
  transport: ['features', 'media', 'shell'],
};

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

/** src 内的层级归属：direct child of src 是装配根（null），根级共享文件是 shared */
function layerOf(abs) {
  const rel = relative(srcDir, abs);
  if (rel.startsWith('..') || rel.startsWith(sep)) return null;
  const parts = rel.split(sep);
  if (parts.length === 1) return 'shared';
  return parts[0];
}

const violations = [];
const files = sourceFiles(srcDir).filter((file) => relative(srcDir, file).split(sep).length > 1);

for (const file of files) {
  const source = relative(srcDir, file).split(sep)[0];
  if (source === 'shared') continue;
  const allowed = LAYERS[source] ?? [];
  const text = readFileSync(file, 'utf8');
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      const targetLayer = layerOf(resolve(dirname(file), spec));
      if (targetLayer === null || targetLayer === 'shared' || targetLayer === source) continue;
      if (allowed.includes(targetLayer)) continue;
      violations.push({
        file: relative(root, file).split(sep).join('/'),
        line: lineAt(text, match.index),
        spec,
        why: `${source} 不得依赖 ${targetLayer}`,
      });
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.spec}（${v.why}）`);
  console.error(`\n✗ 跨层引用违规：${violations.length} 处`);
  console.error('  允许方向见 scripts/check-layering.mjs 的 LAYERS');
  process.exit(1);
}

console.log(`✓ 分层检查通过：${files.length} 个文件`);
