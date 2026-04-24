import pLimit from 'p-limit';
import type { Cache } from './cache';
import type { LlmClient } from './llm';
import { logger } from './logger';
import type { Case, LlmPrediction, PredictRequest, PredictResponse, Prediction, Study } from './types';

export type PredictMetrics = {
  case_count: number;
  prior_count: number;
  llm_calls: number;
  cache_hits: number;
  cache_misses: number;
  fallbacks: number;
};

export type PredictResult = {
  response: PredictResponse;
  metrics: PredictMetrics;
};

export type PredictDeps = {
  llm: LlmClient;
  cache?: Cache;
  concurrency?: number;
};

// Default: 8 cases in flight. Measured: (c=8,t=45s) → 539 s / 0.9165 /
// 432 fallbacks. A tuning attempt at (c=16,t=25s) made things worse on
// every axis — 613 s / 0.9121 / 4752 fallbacks — because 16 parallel calls
// triggered OpenAI rate-limit throttling and the 25 s cap cut off legitimate
// slow responses. Override via LLM_CONCURRENCY for experiments; don't
// change the default without a measured win.
const DEFAULT_CONCURRENCY = 8;

// Read LLM_CONCURRENCY. Ignores values that parse to NaN / ≤ 0 so a
// misconfigured env can't silently degrade to serial execution.
export function envConcurrency(): number | undefined {
  const raw = process.env.LLM_CONCURRENCY;
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

// A no-LLM fallback that emits `false` for every prior. Used when the caller
// declines to provide an LLM (tests, bad env) or when a single case's LLM
// call fails — emits the majority-class answer rather than skipping the row.
export const FALLBACK_LLM: LlmClient = {
  async classifyCase(_current: Study, priors: Study[]): Promise<LlmPrediction[]> {
    return priors.map((p) => ({ study_id: p.study_id, relevant: false }));
  },
};

type CaseCounters = {
  llm_calls: number;
  cache_hits: number;
  cache_misses: number;
  fallbacks: number;
};

type CaseResult = {
  predictions: Prediction[];
  counters: CaseCounters;
};

async function runCase(c: Case, llm: LlmClient, cache: Cache | undefined): Promise<CaseResult> {
  const counters: CaseCounters = { llm_calls: 0, cache_hits: 0, cache_misses: 0, fallbacks: 0 };
  const currentDesc = c.current_study.study_description;

  // Partition priors into hit (already in cache) vs miss (need LLM).
  // This is the hot path — a for-loop with one Map.get per prior, no allocs
  // beyond the two output arrays.
  const hitValueByStudyId = new Map<string, boolean>();
  const missPriors: Study[] = [];
  for (const p of c.prior_studies) {
    const cached = cache?.get(currentDesc, p.study_description);
    if (cached === undefined) {
      missPriors.push(p);
    } else {
      hitValueByStudyId.set(p.study_id, cached);
      counters.cache_hits += 1;
    }
  }
  counters.cache_misses = missPriors.length;

  // Short-circuit: fully warm case, no LLM call at all — the economic win.
  if (missPriors.length === 0) {
    const predictions = c.prior_studies.map((p) => ({
      case_id: c.case_id,
      study_id: p.study_id,
      predicted_is_relevant: hitValueByStudyId.get(p.study_id) ?? false,
    }));
    return { predictions, counters };
  }

  let llmOut: LlmPrediction[];
  try {
    llmOut = await llm.classifyCase(c.current_study, missPriors);
    counters.llm_calls = 1;
  } catch (err) {
    logger.warn(
      { event: 'llm_case_failed', case_id: c.case_id, err: err instanceof Error ? err.message : String(err) },
      'LLM failure — falling back to false for missed priors',
    );
    // Fallback for misses only. Hits still come from cache. Important: we
    // do NOT backfill the cache here — a fallback false is not a real answer
    // and would poison the cache against the rubric.
    const predictions = c.prior_studies.map((p) => ({
      case_id: c.case_id,
      study_id: p.study_id,
      predicted_is_relevant: hitValueByStudyId.get(p.study_id) ?? false,
    }));
    counters.fallbacks = missPriors.length;
    return { predictions, counters };
  }

  // Merge LLM answers with cache hits, keeping request order stable.
  const llmById = new Map<string, boolean>();
  for (const p of llmOut) llmById.set(p.study_id, p.relevant);

  // Backfill cache with fresh predictions — but only for priors we actually
  // asked about, not hallucinated study_ids the LLM invented.
  if (cache) {
    for (const p of missPriors) {
      const v = llmById.get(p.study_id);
      if (v !== undefined) cache.set(currentDesc, p.study_description, v);
    }
  }

  const predictions = c.prior_studies.map((p) => {
    const cachedVal = hitValueByStudyId.get(p.study_id);
    if (cachedVal !== undefined) {
      return { case_id: c.case_id, study_id: p.study_id, predicted_is_relevant: cachedVal };
    }
    return {
      case_id: c.case_id,
      study_id: p.study_id,
      predicted_is_relevant: llmById.get(p.study_id) ?? false,
    };
  });

  return { predictions, counters };
}

export async function predict(
  request: PredictRequest,
  deps: PredictDeps = { llm: FALLBACK_LLM },
): Promise<PredictResult> {
  const llm = deps.llm;
  const cache = deps.cache;
  // Explicit dep wins; env next; compiled default last. Order matters for
  // tests: passing { concurrency: 3 } must NOT be overridden by the env.
  const concurrency = deps.concurrency ?? envConcurrency() ?? DEFAULT_CONCURRENCY;
  const limit = pLimit(concurrency);

  const prior_count = request.cases.reduce((n, c) => n + c.prior_studies.length, 0);

  const caseResults = await Promise.all(
    request.cases.map((c) => limit(() => runCase(c, llm, cache))),
  );

  const predictions: Prediction[] = [];
  const agg: CaseCounters = { llm_calls: 0, cache_hits: 0, cache_misses: 0, fallbacks: 0 };
  for (const r of caseResults) {
    predictions.push(...r.predictions);
    agg.llm_calls += r.counters.llm_calls;
    agg.cache_hits += r.counters.cache_hits;
    agg.cache_misses += r.counters.cache_misses;
    agg.fallbacks += r.counters.fallbacks;
  }

  // Single batched flush at the end of the request — fewer syscalls than
  // per-case, still crash-safe because each JSONL line is atomic.
  if (cache) {
    try {
      await cache.flush();
    } catch (err) {
      logger.warn(
        { event: 'cache_flush_failed', err: err instanceof Error ? err.message : String(err) },
        'cache flush failed — predictions still returned',
      );
    }
  }

  return {
    response: { predictions },
    metrics: {
      case_count: request.cases.length,
      prior_count,
      ...agg,
    },
  };
}
