/**
 * 扫码 URL → SVG data URL（宿主侧渲染）。二维码在宿主生成：
 * 客户端 bundle 保持零第三方依赖，页面也无须编码不可信数据。
 *
 * qrcode 是 CJS 包，用 createRequire 直接取 module.exports，绕开宿主
 * 加载链下不稳定的 ESM interop。加载放在首次渲染时：异常只影响本次
 * 渲染，不影响插件启动。
 */
import { createRequire } from 'node:module';

interface QrApi {
  toString(text: string, options?: unknown): Promise<string>;
}

let cachedApi: QrApi | undefined;

function loadQrApi(): QrApi {
  cachedApi ??= createRequire(import.meta.url)('qrcode') as QrApi;
  return cachedApi;
}

const QR_OPTIONS = { type: 'svg' as const, margin: 1, width: 240 };

export async function renderQrSvgDataUrl(url: string): Promise<string> {
  const svg = await loadQrApi().toString(url, QR_OPTIONS);
  if (typeof svg !== 'string' || !svg.trimStart().startsWith('<svg')) {
    throw new Error(`unexpected QRCode.toString result (${typeof svg})`);
  }
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
