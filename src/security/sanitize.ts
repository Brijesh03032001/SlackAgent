/** Outbound safety: the bot must never mass-ping a channel, even if a prompt injection asks it to. */
export function sanitizeOutbound(text: string): string {
  return text
    .replace(/<!(channel|here|everyone)(\|[^>]*)?>/gi, '@​$1')
    .replace(/<!subteam\^[A-Z0-9]+(\|([^>]*))?>/g, (_m, _a, label?: string) => (label ? `${label.replace(/^@/, '@​')}` : '@​group'))
    .replace(/(^|[\s(])@(channel|here|everyone)\b/gi, '$1@​$2');
}
