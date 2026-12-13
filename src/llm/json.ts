/**
 * Structured output helper: ask for JSON, extract it robustly, validate with zod,
 * and give the model one chance to repair invalid output.
 */
import type { z } from 'zod';
import { config } from '../config/index.js';
import type { ChatMessage, LLM } from './types.js';

/** Pull the first balanced JSON object/array out of arbitrary model text (handles ```json fences). */
export function extractJSON(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1], text].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    const start = candidate.search(/[[{]/);
    if (start < 0) continue;
    const open = candidate[start]!;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  throw new Error('No valid JSON found in model output');
}

export async function completeJSON<S extends z.ZodType>(
  llm: LLM,
  opts: { system: string; prompt: string; schema: S; model?: string; maxTokens?: number; signal?: AbortSignal },
): Promise<z.infer<S>> {
  const messages: ChatMessage[] = [
    { role: 'system', content: `${opts.system}\n\nRespond with a single JSON value only — no prose, no markdown fences.` },
    { role: 'user', content: opts.prompt },
  ];
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await llm.chat({
      model: opts.model ?? config.llm.fastModel,
      messages,
      maxTokens: opts.maxTokens ?? 2000,
      temperature: 0,
      signal: opts.signal,
    });
    try {
      const parsed = opts.schema.safeParse(extractJSON(result.text));
      if (parsed.success) return parsed.data;
      lastError = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    messages.push({ role: 'assistant', content: result.text || '(empty)' });
    messages.push({ role: 'user', content: `That output was invalid (${lastError}). Reply again with only the corrected JSON.` });
  }
  throw new Error(`Structured output failed: ${lastError}`);
}
