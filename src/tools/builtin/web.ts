import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { defineTool } from '../registry.js';

/** Block requests to private/internal networks (SSRF protection). */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    return mapped ? isPrivateAddress(mapped[1]!) : false;
  }
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

export const fetchUrlTool = defineTool({
  name: 'fetch_url',
  triggers: /https?:\/\/|\bwww\.\w/i,
  description: 'Read a public web page (https only) and return its text. Use for links people share or documentation pages. Internal/private addresses are blocked.',
  input: z.object({ url: z.string().url() }),
  risk: 'read',
  category: 'web',
  deferred: true,
  timeoutMs: 25_000,
  label: (a) => `Reading ${new URL(a.url).hostname}`,
  async run(args, ctx) {
    let url = new URL(args.url);
    for (let hop = 0; hop < 4; hop++) {
      if (url.protocol !== 'https:') return 'Only https:// URLs are allowed.';
      const { address } = await lookup(url.hostname);
      if (isPrivateAddress(address)) return 'Blocked: that address is on a private network.';
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]), headers: { 'User-Agent': 'ClawdBot/3 (+slack assistant)' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = new URL(res.headers.get('location')!, url);
        continue;
      }
      if (!res.ok) return `HTTP ${res.status} fetching ${url.href}`;
      const type = res.headers.get('content-type') ?? '';
      if (!/text\/|json|xml/.test(type)) return `Unsupported content type: ${type}`;
      const body = (await res.text()).slice(0, 400_000);
      const text = type.includes('html') ? htmlToText(body) : body;
      ctx.cite({ title: url.hostname, url: url.href, source: 'web' });
      return { text: `Content of ${url.href}:\n\n${text.slice(0, 20_000)}`, untrusted: true };
    }
    return 'Too many redirects.';
  },
});

export const webTools = [fetchUrlTool];
