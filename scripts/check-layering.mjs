#!/usr/bin/env node
/**
 * 分层门禁：按方向矩阵检查 src/** 的跨层引用。
 *
 * 允许的方向只写「A 能依赖谁」；同层与已登记的跨层协议 / 基础原语对相关层开放。
 * 功能层（features）是核心：只允许自身相对引用与 node 内置模块，不得依赖任何
 * 宿主 SDK、第三方包或兄弟层。根级只收跨层协议与基础原语（ROOT_FILES），
 * 新增根级文件必须评审并登记；跨层引用一律走目标层的 index.ts，gateway 只校验入口。
 * 新目录没有登记就是只能引用自己：先补矩阵，再使用。
 *
 *   node scripts/check-layering.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');

const LAYERS = {
  client: ['features'],
  features: [],
  host: ['features'],
  persistence: ['features', 'host', 'platform'],
  platform: ['features', 'transport'],
  setup: ['features'],
  shell: ['features'],
  transport: ['features'],
};

// 根级文件对所有层开放，因此只允许真正跨层的协议与基础原语；新增一项要评审。
const ROOT_FILES = new Set([
  'bind-protocol.ts',
  'config.ts',
  'errors.ts',
  'panel-protocol.ts',
  'types.ts',
]);
const ROOT_EXEMPT = new Set(['index.ts', 'types-augment.d.ts']);
// gateway 是装配根而不是层：只构造、注入、持有生命周期，不限制依赖方向。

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

/** src 内的层级归属：direct child of src 是根级文件（null）；其余取第一段目录 */
function layerOf(abs) {
  const rel = relative(srcDir, abs);
  if (rel.startsWith('..') || rel.startsWith(sep)) return null;
  const parts = rel.split(sep);
  if (parts.length === 1) return null;
  return parts[0];
}

const violations = [];
const allFiles = sourceFiles(srcDir);
const files = allFiles.filter((file) => {
  const parts = relative(srcDir, file).split(sep);
  return parts.length > 1;
});

for (const file of allFiles) {
  const rel = relative(srcDir, file).split(sep);
  if (rel.length !== 1 || ROOT_FILES.has(rel[0]) || ROOT_EXEMPT.has(rel[0])) continue;
  violations.push({
    file: relative(root, file).split(sep).join('/'),
    line: 1,
    spec: rel[0],
    why: '根级文件只收跨层协议与基础原语，新增需评审并登记到 scripts/check-layering.mjs 的 ROOT_FILES',
  });
}

for (const file of files) {
  const source = relative(srcDir, file).split(sep)[0];
  const allowed = LAYERS[source] ?? [];
  const text = readFileSync(file, 'utf8');
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const spec = match[1];
      if (spec.startsWith('.')) {
        const resolved = resolve(dirname(file), spec);
        const targetLayer = layerOf(resolved);
        if (targetLayer === null || targetLayer === source) continue;
        const relTarget = relative(root, resolved).split(sep).join('/');
        const publicEntry = `src/${targetLayer}/index.ts`;
        if (source === 'gateway') {
          if (relTarget !== publicEntry) {
            violations.push({
              file: relative(root, file).split(sep).join('/'),
              line: lineAt(text, match.index),
              spec,
              why: `gateway 只能依赖层的公开入口 ${publicEntry}`,
            });
          }
          continue;
        }
        if (!allowed.includes(targetLayer)) {
          violations.push({
            file: relative(root, file).split(sep).join('/'),
            line: lineAt(text, match.index),
            spec,
            why: `${source} 不得依赖 ${targetLayer}`,
          });
          continue;
        }
        if (relTarget !== publicEntry) {
          violations.push({
            file: relative(root, file).split(sep).join('/'),
            line: lineAt(text, match.index),
            spec,
            why: `${source} 只能依赖 ${targetLayer} 的公开入口 ${publicEntry}`,
          });
        }
        continue;
      }
      // 平台 SDK 只归平台层与装配处；投递层不认识 QQ SDK。
      if (source === 'transport' && spec.startsWith('@tencent-connect/')) {
        violations.push({
          file: relative(root, file).split(sep).join('/'),
          line: lineAt(text, match.index),
          spec,
          why: 'transport 不得依赖平台 SDK，平台实现归 platform',
        });
        continue;
      }
      // 功能层零外部依赖：只允许 node 内置模块，宿主 SDK / 第三方包一律禁止
      if (source === 'features' && !spec.startsWith('node:')) {
        violations.push({
          file: relative(root, file).split(sep).join('/'),
          line: lineAt(text, match.index),
          spec,
          why: 'features 只用 node 内置模块与自身相对引用，不得依赖外部模块',
        });
      }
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
