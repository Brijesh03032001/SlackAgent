/**
 * Second-stage reranking with CreateAI's reranker (amazon_rerank / cohere_rerank-3_5), served by /query.
 * Hybrid retrieval gives good recall; the cross-encoder reranker sharpens precision.
 * Optional: on failure the original order is kept.
 */
import { config } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';
import { checkBudget, noteProjectBudget, recordUsage } from '../observability/usage.js';
import { CircuitBreaker } from './breaker.js';

const log = createLogger('rerank');
const breaker = new CircuitBreaker(2, 15 * 60_000);

export interface RerankHit {
  index: number;
  score: number;
}

export function rerankAvailable(): boolean {
  return config.llm.rerank.enabled && Boolean(config.llm.apiKey) && !breaker.isOpen;
}

export async function rerank(query: string, documents: string[], topN: number, signal?: AbortSignal): Promise<RerankHit[] | null> {
  if (!rerankAvailable() || documents.length === 0) return null;
  if (!checkBudget().ok) return null; // keep the hybrid order
  try {
    const response = await fetch(config.llm.queryUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.llm.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'rerank',
        request_source: 'override_params',
        query,
        model_provider: config.llm.rerank.provider,
        model_name: config.llm.rerank.model,
        model_params: { documents: documents.slice(0, 100).map((d) => d.slice(0, 4000)), top_n: Math.min(topN, documents.length) },
        response_format: { type: 'json' },
      }),
      signal: signal ?? AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const json = (await response.json()) as {
      response?: Array<{ index: number; relevance_score: number }>;
      metadata?: { usage_metric?: { input_token_count?: number; output_token_count?: number; total_token_cost?: number; cost_per_month?: number; cost_per_month_used?: number; cost_per_month_percent_used?: number } };
    };
    if (!Array.isArray(json.response)) throw new Error('unexpected reranker response shape');
    const metric = json.metadata?.usage_metric;
    noteProjectBudget(metric);
    recordUsage({
      model: `${config.llm.rerank.provider}/${config.llm.rerank.model}`,
      promptTokens: metric?.input_token_count ?? 0,
      completionTokens: metric?.output_token_count ?? 0,
      costUsd: typeof metric?.total_token_cost === 'number' ? metric.total_token_cost : 0,
    });
    breaker.success();
    return json.response.map((r) => ({ index: r.index, score: r.relevance_score }));
  } catch (error) {
    breaker.failure(errMsg(error));
    log.warn(`Rerank failed (${errMsg(error)}); keeping hybrid order`);
    return null;
  }
}
