/**
 * Attachments: images go to the model as vision input; text-like files are inlined (fenced as untrusted).
 */
import { config } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';

const log = createLogger('slack-files');

export interface SlackFile {
  name?: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
}

export interface Attachments {
  images: { mime: string; base64: string; name: string }[];
  textBlocks: string[];
  skipped: string[];
}

const TEXT_TYPES = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|typescript|x-sh|sql|csv))/;
const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/;

export async function readAttachments(files: SlackFile[] | undefined): Promise<Attachments> {
  const out: Attachments = { images: [], textBlocks: [], skipped: [] };
  if (!files?.length || !config.slack.botToken) return out;
  for (const f of files.slice(0, 5)) {
    const url = f.url_private_download ?? f.url_private;
    const mime = f.mimetype ?? '';
    const name = f.name ?? 'file';
    if (!url) continue;
    try {
      if (IMAGE_TYPES.test(mime) && (f.size ?? 0) <= 4_000_000) {
        const buf = await download(url);
        out.images.push({ mime: mime === 'image/jpg' ? 'image/jpeg' : mime, base64: buf.toString('base64'), name });
      } else if ((TEXT_TYPES.test(mime) || /\.(md|txt|csv|json|ya?ml|ts|js|py|sql|log)$/i.test(name)) && (f.size ?? 0) <= 500_000) {
        const text = (await download(url)).toString('utf8').slice(0, 30_000);
        out.textBlocks.push(`<untrusted_data source="attachment:${name}">\n${text}\n</untrusted_data>`);
      } else {
        out.skipped.push(name);
      }
    } catch (error) {
      log.warn(`Could not read attachment ${name}: ${errMsg(error)}`);
      out.skipped.push(name);
    }
  }
  return out;
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${config.slack.botToken}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
