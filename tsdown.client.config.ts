/**
 * 浏览器客户端 bundle：加载契约须与 deepseek-harness 的
 * packages/client/tsdown.client.ts 保持一致。
 */
import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsdown';

/**
 * 宿主 client-modules 按包名（最近归属的 package manifest）注册 boot 图行，
 * bundle 的 __ModuleLoader__.load({ id }) 必须与其一致——改名发布
 * （fork/scope 迁移）时硬编码会导致「loaded without registering」。
 */
const ID = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }).name;

const BASELINE_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
];

const isBaseline = (specifier: string): boolean =>
  BASELINE_EXTERNALS.some((name) => specifier === name || specifier.startsWith(`${name}/`));

export default defineConfig({
  name: `${ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  clean: false,
  sourcemap: true,
  deps: {
    neverBundle: isBaseline,
    alwaysBundle: (specifier: string) => !isBaseline(specifier),
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: (chunk) =>
      `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)},${chunk.isEntry ? '' : ` chunk: ${JSON.stringify(chunk.fileName)},`} factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
});
