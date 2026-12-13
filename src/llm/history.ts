/**
 * Message-history helpers shared by both CreateAI transports.
 *
 * Why flattening exists: CreateAI serves Claude through AWS Bedrock, and Bedrock rejects a
 * conversation that contains tool calls/results unless tool definitions are sent too
 * ("The toolConfig field must be defined when using toolUse and toolResult content blocks").
 * Whenever a request must not use tools (tool_choice 'none', or no tools at all) but the
 * history has tool turns, we rewrite those turns as plain text. The model still sees what
 * it called and what came back; the gateway sees an ordinary conversation.
 */
import type { ChatMessage } from './types.js';

const RESULT_MAX_CHARS = 6000;

/** Plain text of a message's content (string, or an array of content parts). Images become a marker. */
export function textOf(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const p = part as { type?: string; text?: string; refusal?: string };
          if (p.type === 'text' && typeof p.text === 'string') return p.text;
          if (p.type === 'refusal' && typeof p.refusal === 'string') return p.refusal;
          if (p.type === 'image_url') return '[image]';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

export function hasToolHistory(messages: ChatMessage[]): boolean {
  return messages.some((m) => m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0));
}

/**
 * Rewrites assistant tool calls and tool results as plain text, then merges consecutive
 * messages of the same role (Bedrock requires user/assistant turns to alternate).
 */
export function flattenToolHistory(messages: ChatMessage[]): ChatMessage[] {
  const callNames = new Map<string, string>();
  const out: ChatMessage[] = [];

  const push = (role: 'user' | 'assistant', text: string) => {
    if (!text.trim()) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      if (typeof prev.content === 'string') {
        prev.content = `${prev.content}\n\n${text}`;
        return;
      }
      if (role === 'user' && Array.isArray(prev.content)) {
        (prev.content as Array<{ type: string; text?: string }>).push({ type: 'text', text });
        return;
      }
    }
    out.push({ role, content: text } as ChatMessage);
  };

  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      out.push(m);
    } else if (m.role === 'assistant') {
      const calls = (Array.isArray(m.tool_calls) ? m.tool_calls : []).flatMap((tc) => (tc.type === 'function' ? [tc] : []));
      for (const tc of calls) callNames.set(tc.id, tc.function.name);
      const lines = [textOf(m.content), ...calls.map((tc) => `[called tool ${tc.function.name}(${tc.function.arguments || '{}'})]`)];
      push('assistant', lines.filter(Boolean).join('\n'));
    } else if (m.role === 'tool') {
      const name = callNames.get(m.tool_call_id) ?? 'tool';
      let result = textOf(m.content);
      if (result.length > RESULT_MAX_CHARS) result = `${result.slice(0, RESULT_MAX_CHARS)}… [truncated]`;
      push('user', `[result of ${name}]\n${result}`);
    } else if (m.role === 'user') {
      if (Array.isArray(m.content) && m.content.some((p) => p.type !== 'text')) {
        // Keep multimodal user turns (images) intact; copy so the caller's array is never mutated.
        const prev = out[out.length - 1];
        if (prev && prev.role === 'user' && typeof prev.content === 'string') {
          out[out.length - 1] = { role: 'user', content: [{ type: 'text', text: prev.content }, ...m.content] };
        } else {
          out.push({ ...m, content: [...m.content] });
        }
      } else {
        push('user', textOf(m.content));
      }
    } else {
      out.push(m);
    }
  }
  return out;
}

/** `aws/claude5_5_sonnet` → { provider: 'aws', name: 'claude5_5_sonnet' }. `defaults` → project defaults. */
export function splitModel(model: string): { provider?: string; name?: string } {
  const m = model.trim();
  if (!m || m === 'defaults') return {};
  const slash = m.indexOf('/');
  return slash > 0 ? { provider: m.slice(0, slash), name: m.slice(slash + 1) } : { name: m };
}
