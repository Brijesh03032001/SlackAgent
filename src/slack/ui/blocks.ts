/** Block Kit builders. Answers use Slack's `markdown` block, which renders standard Markdown. */
import type { Citation } from '../../agent/events.js';

export type Block = Record<string, unknown>;

export const MAX_MARKDOWN = 11_500;

export const markdown = (text: string): Block => ({ type: 'markdown', text: text.slice(0, MAX_MARKDOWN) });
export const context = (...texts: string[]): Block => ({ type: 'context', elements: texts.filter(Boolean).slice(0, 10).map((t) => ({ type: 'mrkdwn', text: t.slice(0, 2900) })) });
export const section = (text: string): Block => ({ type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2900) } });
export const divider = (): Block => ({ type: 'divider' });
export const header = (text: string): Block => ({ type: 'header', text: { type: 'plain_text', text: text.slice(0, 150), emoji: true } });

export function button(text: string, actionId: string, value: string, style?: 'primary' | 'danger', confirm?: { title: string; text: string }): Block {
  return {
    type: 'button',
    text: { type: 'plain_text', text, emoji: true },
    action_id: actionId,
    value,
    ...(style ? { style } : {}),
    ...(confirm
      ? { confirm: { title: { type: 'plain_text', text: confirm.title }, text: { type: 'mrkdwn', text: confirm.text }, confirm: { type: 'plain_text', text: 'Yes' }, deny: { type: 'plain_text', text: 'Cancel' } } }
      : {}),
  };
}

export const actions = (blockId: string, ...elements: Block[]): Block => ({ type: 'actions', block_id: blockId, elements });

/** Split long Markdown on paragraph boundaries into Slack-sized pieces. */
export function splitMarkdown(text: string, max = MAX_MARKDOWN): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function sourcesLine(citations: Citation[]): string {
  const links = citations
    .filter((c) => c.url)
    .slice(0, 6)
    .map((c) => `<${c.url}|${c.title.replace(/[<>|]/g, '').slice(0, 60)}>`);
  return links.length ? `📎 ${links.join(' · ')}` : '';
}

export function footerLine(r: { memoriesUsed: number; toolsUsed: string[]; durationMs: number; steps: number }): string {
  const tools = [...new Set(r.toolsUsed)];
  return [
    r.memoriesUsed ? `🧠 ${r.memoriesUsed} memor${r.memoriesUsed === 1 ? 'y' : 'ies'}` : '',
    tools.length ? `🔧 ${tools.slice(0, 4).map((t) => t.replace(/__/g, ':')).join(', ')}${tools.length > 4 ? ` +${tools.length - 4}` : ''}` : '',
    `⏱ ${(r.durationMs / 1000).toFixed(1)}s`,
  ]
    .filter(Boolean)
    .join('  ·  ');
}

export function feedbackActions(runId: string): Block {
  return actions(`fb:${runId}`, button('👍', 'fb_up', runId), button('👎', 'fb_down', runId), button('🔍 How I got this', 'show_trace', runId));
}

export function stopActions(turnId: string): Block {
  return actions(`stop:${turnId}`, button('■ Stop', 'stop_run', turnId));
}

export function approvalBlocks(input: { id: string; requesterId: string; title: string; detail: string; minutes: number }): Block[] {
  return [
    section(`✋ *Approval needed* — <@${input.requesterId}>, may I do this?\n*${input.title}*`),
    section(input.detail.slice(0, 2900) || '_(no details)_'),
    actions(`approval:${input.id}`, button('Approve', 'approval_approve', input.id, 'primary'), button('Deny', 'approval_deny', input.id, 'danger')),
    context(`Only <@${input.requesterId}> or a bot admin can decide · expires in ${input.minutes} min`),
  ];
}
