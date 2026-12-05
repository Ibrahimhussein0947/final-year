import { env } from '../config/env';
import { logger } from '../lib/logger';
import { createBreaker } from '../modules/health/breaker';

/**
 * Client for the Python AI service (multilingual sentence embeddings).
 * Every call can fail or be unavailable: callers must treat `null` as "no semantic information" and fall back to
 * the rule-based score. After a failure a circuit breaker stops calls for a while instead of slowing every request.
 */
export interface EmbedResult {
  model: string;
  vectors: number[][];
}

export interface AiClient {
  enabled(): boolean;
  embed(texts: string[], opts?: { timeoutMs?: number }): Promise<EmbedResult | null>;
  /** Asks the service now, even while calls are paused, so that a recovery is noticed. */
  probe?(): Promise<boolean>;
}

export function createHttpAiClient(baseUrl: string | undefined, token: string | undefined, fetchImpl: typeof fetch = fetch): AiClient {
  const breaker = createBreaker();
  const configured = !!baseUrl && !!token;
  async function call(texts: string[], timeoutMs: number): Promise<EmbedResult | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl!.replace(/\/$/, '')}/v1/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Token': token! },
        body: JSON.stringify({ texts }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`AI service answered ${res.status}`);
      const body = (await res.json()) as { model?: string; embeddings?: number[][] };
      if (!body.model || !Array.isArray(body.embeddings) || body.embeddings.length !== texts.length) throw new Error('unexpected AI service response');
      breaker.success();
      return { model: body.model, vectors: body.embeddings };
    } catch (err) {
      breaker.failure();
      logger.warn({ err: String(err) }, 'AI service unavailable, using rule-based matching for now');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    enabled: () => configured,
    async embed(texts, opts = {}) {
      if (!configured || texts.length === 0 || !breaker.allow()) return null;
      return call(texts, opts.timeoutMs ?? 4000);
    },
    async probe() {
      return configured && (await call(['health check'], 2500)) !== null;
    },
  };
}

let current: AiClient = createHttpAiClient(env.AI_SERVICE_URL, env.AI_SERVICE_TOKEN);
export const aiClient = (): AiClient => current;
/** For tests: swap in a fake client. */
export function setAiClient(c: AiClient) {
  current = c;
}
