import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as dns from 'node:dns';
import type { Logger, RawAttachment } from '../types.ts';
import type { Attachment, AttachmentKind } from '../features/index.ts';
import type { MediaConfig } from '../config.ts';
import { errorMessage } from '../errors.ts';

const DOWNLOAD_TIMEOUT_MS = 120_000;

export interface DownloadedFile {
  /** 在原附件数组里的下标：适配器按它把下载结果配回对应附件 */
  index: number;
  /** QQ 下发的原始文件名（仅作来源标注，扩展名不可信——可能与 localPath 不一致） */
  filename: string;
  contentType: 'image' | 'video' | 'file';
  /** 本地绝对路径；判断类型勿用 filename，图片扩展名已按 magic bytes 校正 */
  localPath: string;
}

export function isImageContentType(contentType?: string): boolean {
  return contentType === 'image' || contentType?.startsWith('image/') === true;
}

export function isVideoContentType(contentType?: string): boolean {
  return contentType === 'video' || contentType?.startsWith('video/') === true;
}

export function isVoiceContentType(contentType?: string): boolean {
  return contentType === 'voice' || contentType?.startsWith('audio/') === true;
}

export function classifyContentType(contentType?: string): AttachmentKind {
  if (isImageContentType(contentType)) return 'image';
  if (isVideoContentType(contentType)) return 'video';
  if (isVoiceContentType(contentType)) return 'voice';
  return 'file';
}

function normalizeUrl(url: string): string {
  return url.startsWith('//') ? `https:${url}` : url;
}

function sanitizeFilename(name: string): string {
  const base = basename(name.replace(/\\/g, '/'));
  // 不同系统可能用 NFD 或 NFC，不统一的话等价文件名会对不上。
  const safe = base
    .replace(/[<>:"|?*\x00-\x1f]/g, '_')
    .trim()
    .normalize('NFC');
  return safe || 'attachment';
}

function toPosixPath(p: string): string {
  return p.split(sep).join('/');
}

function uniqueFilename(name: string): string {
  const base = sanitizeFilename(name);
  const ext = extname(base);
  const stem = basename(base, ext);
  const rand = randomBytes(4).toString('hex');
  return `${stem}_${Date.now()}_${rand}${ext}`;
}

/** QQ 网关的 content_type 统一标成 image/png，不可信；真实格式只能认文件头。 */
export function imageExtension(buf: Buffer): string | undefined {
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return '.gif';
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 12
    && buf.subarray(0, 4).toString('latin1') === 'RIFF'
    && buf.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';
  return undefined;
}

export function correctImageExt(path: string, buf: Buffer): string {
  const realExt = imageExtension(buf);
  const ext = extname(path);
  const declaredExt = ext.toLowerCase();
  if (!realExt || declaredExt === realExt || (realExt === '.jpg' && declaredExt === '.jpeg')) return path;
  return `${path.slice(0, path.length - ext.length)}${realExt}`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

const PRIVATE_RANGES: Array<[netmask: bigint, prefix: number]> = [
  [0x0A000000n, 8], // 10.0.0.0/8
  [0xAC100000n, 12], // 172.16.0.0/12
  [0xC0A80000n, 16], // 192.168.0.0/16
  [0x7F000000n, 8], // 127.0.0.0/8
  [0xA9FE0000n, 16], // 169.254.0.0/16
  [0xE0000000n, 4], // 224.0.0.0/4 (multicast)
];

function ipToBigInt(ip: string): bigint {
  return ip.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);
}

function isPrivateIP(ip: string): boolean {
  const val = ipToBigInt(ip);
  return PRIVATE_RANGES.some(
    ([mask, prefix]) => (val >> (32n - BigInt(prefix))) === (mask >> (32n - BigInt(prefix))),
  );
}

async function assertSafeHostname(hostname: string): Promise<void> {
  const addresses = await dns.promises.resolve4(hostname).catch(() => []);
  if (addresses.length === 0) throw new Error(`DNS resolution failed: ${hostname}`);
  for (const addr of addresses) {
    if (isPrivateIP(addr)) throw new Error(`SSRF blocked: ${hostname} resolves to private IP ${addr}`);
  }
}

async function download(url: string, maxBytes: number): Promise<Buffer> {
  const parsed = new URL(normalizeUrl(url));
  if (parsed.protocol !== 'https:') {
    throw new Error(`Only HTTPS allowed: ${parsed.protocol}`);
  }
  await assertSafeHostname(parsed.hostname);

  const resp = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB`);
  }
  return buf;
}

export async function downloadMediaAttachments(
  attachments: RawAttachment[] | undefined,
  media: MediaConfig,
  logger: Logger,
  mediaRoot: string,
): Promise<DownloadedFile[]> {
  if (!media.enabled) return [];

  const targets = (attachments ?? [])
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => classifyContentType(attachment.content_type) !== 'voice' && attachment.url);
  if (targets.length === 0) return [];

  mkdirSync(mediaRoot, { recursive: true });

  const maxBytes = media.maxMB * 1024 * 1024;

  const results: DownloadedFile[] = [];
  for (const { attachment: att, index } of targets) {
    const contentType = classifyContentType(att.content_type) as 'image' | 'video' | 'file';
    const destPath = toPosixPath(join(mediaRoot, uniqueFilename(att.filename)));

    // 超限或下载失败只跳过这个附件，由调用方回退为描述。
    if (att.size > maxBytes) {
      logger.debug(`qqterm: skip download (${att.size}B too large): ${att.filename}`);
      continue
    }

    let buf: Buffer;
    try {
      buf = await download(att.url, maxBytes);
    } catch (err) {
      logger.warn(`qqterm: download failed: ${att.filename} — ${errorMessage(err)}`);
      continue;
    }

    const localPath = contentType === 'image' ? toPosixPath(correctImageExt(destPath, buf)) : destPath;
    writeFileSync(localPath, buf);
    logger.debug(`qqterm: attachment downloaded: ${att.filename} (${formatSize(buf.length)}) → ${localPath}`);

    results.push({ index, filename: att.filename, contentType, localPath });
  }

  return results;
}

/** 语音没有可下载内容：ASR 文本已经随 quote.attachments 下发。 */
export async function downloadQuoteAttachments(
  attachments: readonly Attachment[],
  media: MediaConfig,
  logger: Logger,
  mediaRoot: string,
): Promise<DownloadedFile[]> {
  if (attachments.length === 0) return [];

  // 不能先过滤缺 url 的附件：要保留原数组下标，下载结果才能按 index 配回对应引用附件
  const raw = attachments.map((a): RawAttachment => ({
    content_type: a.kind,
    filename: a.filename,
    size: a.size ?? 0,
    url: a.url ?? '',
  }));
  return downloadMediaAttachments(raw, media, logger, mediaRoot);
}
