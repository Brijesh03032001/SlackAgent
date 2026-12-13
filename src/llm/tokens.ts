import type { ChatMessage } from './types.js';

/**
 * Cheap token estimate (~3.6 chars/token for English prose with Claude-family tokenizers).
 * Used for context budgeting only — never for billing.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6);
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += 4;
    const content = (m as { content?: unknown }).content;
    if (typeof content === 'string') total += estimateTokens(content);
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') total += estimateTokens(part.text);
        else total += 300;
      }
    }
    const toolCalls = (m as { tool_calls?: Array<{ function?: { arguments?: string } }> }).tool_calls;
    if (toolCalls) for (const tc of toolCalls) total += estimateTokens(tc.function?.arguments ?? '') + 10;
  }
  return total;
}

/** Truncate long text, keeping the head and the tail (the tail often holds totals/errors). */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…[${omitted} characters omitted]…\n${text.slice(text.length - tail)}`;
}
