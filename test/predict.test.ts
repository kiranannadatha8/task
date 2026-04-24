import { mkdtempSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCache } from '../src/cache';
import { predict, type PredictDeps } from '../src/predict';
import { PredictResponseSchema } from '../src/schemas';
import { buildServer } from '../src/server';
import type { LlmClient } from '../src/llm';
import type { LlmPrediction, PredictRequest } from '../src/types';

const TINY = JSON.parse(readFileSync(new URL('./fixtures/tiny.json', import.meta.url), 'utf8'));

// --- Server-level HTTP smoke (stays on stub deps — verifies wiring) -----
let app: Awaited<ReturnType<typeof buildServer>>;

beforeAll(async () => {
  // CACHE_DISABLED so the server-level smoke tests don't write to disk.
  process.env.CACHE_DISABLED = '1';
  app = await buildServer();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('GET /healthz', () => {
  it('returns ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe('relevant-priors-api');
  });
});

describe('POST /predict (default LLM = stub=false fallback for unit tests)', () => {
  it('returns 200 with a schema-valid response for tiny.json', async () => {
    const res = await app.inject({ method: 'POST', url: '/predict', payload: TINY });
    expect(res.statusCode).toBe(200);
    const parsed = PredictResponseSchema.safeParse(res.json());
    expect(parsed.success).toBe(true);
  });

  it('emits exactly one prediction per (case_id, study_id)', async () => {
    const res = await app.inject({ method: 'POST', url: '/predict', payload: TINY });
    const body = res.json();
    const expectedPairs: Array<[string, string]> = [];
    for (const c of TINY.cases) {
      for (const p of c.prior_studies) expectedPairs.push([c.case_id, p.study_id]);
    }
    expect(body.predictions).toHaveLength(expectedPairs.length);

    const actualKeys = new Set<string>(
      body.predictions.map((p: { case_id: string; study_id: string }) => `${p.case_id}::${p.study_id}`),
    );
    for (const [cid, sid] of expectedPairs) {
      expect(actualKeys.has(`${cid}::${sid}`)).toBe(true);
    }
  });

  it('returns 400 on missing cases', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/predict',
      payload: { challenge_id: 'x' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.issues).toBeInstanceOf(Array);
  });

  it('returns 400 on empty cases array', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/predict',
      payload: { cases: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 on non-JSON body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/predict',
      payload: 'not json',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
  });
});

// --- LLM-backed pipeline unit tests (injected fake LLM) -----------------

function fakeLlm(impl: LlmClient['classifyCase']): LlmClient {
  return { classifyCase: vi.fn(impl) };
}

const REQ: PredictRequest = TINY;

describe('predict pipeline (LLM-backed)', () => {
  it('maps LLM predictions back to (case_id, study_id) rows, preserving input order', async () => {
    const llm = fakeLlm(async (_current, priors): Promise<LlmPrediction[]> => {
      // Mark the FIRST prior of every case relevant, rest irrelevant.
      return priors.map((p, i) => ({ study_id: p.study_id, relevant: i === 0 }));
    });

    const deps: PredictDeps = { llm };
    const { response, metrics } = await predict(REQ, deps);

    // Invariant: one row per (case_id, study_id) in the request.
    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(response.predictions).toHaveLength(totalPriors);
    expect(metrics.prior_count).toBe(totalPriors);
    expect(metrics.case_count).toBe(REQ.cases.length);
    expect(metrics.llm_calls).toBe(REQ.cases.length);
    expect(metrics.cache_hits).toBe(0);
    expect(metrics.cache_misses).toBe(totalPriors);
    expect(metrics.fallbacks).toBe(0);

    // Order: response order matches the request's (case,prior) iteration order.
    let i = 0;
    for (const c of REQ.cases) {
      for (const p of c.prior_studies) {
        const row = response.predictions[i++];
        expect(row?.case_id).toBe(c.case_id);
        expect(row?.study_id).toBe(p.study_id);
      }
    }
  });

  it('falls back to false for every prior in a case whose LLM call throws', async () => {
    const failCase = REQ.cases[0]?.case_id;
    const llm = fakeLlm(async (current, priors): Promise<LlmPrediction[]> => {
      const caseOfCurrent = REQ.cases.find((c) => c.current_study.study_id === current.study_id);
      if (caseOfCurrent?.case_id === failCase) throw new Error('boom');
      return priors.map((p) => ({ study_id: p.study_id, relevant: true }));
    });

    const { response, metrics } = await predict(REQ, { llm });

    const failing = response.predictions.filter((p) => p.case_id === failCase);
    expect(failing.length).toBeGreaterThan(0);
    for (const p of failing) expect(p.predicted_is_relevant).toBe(false);

    // Other cases keep their LLM-derived values (true).
    const ok = response.predictions.filter((p) => p.case_id !== failCase);
    for (const p of ok) expect(p.predicted_is_relevant).toBe(true);

    expect(metrics.fallbacks).toBe(REQ.cases[0]?.prior_studies.length);
  });

  it('falls back when the LLM omits a prior from its output', async () => {
    const llm = fakeLlm(async (_current, priors): Promise<LlmPrediction[]> => {
      // Omit the first prior entirely — must be replaced with false, not dropped.
      return priors.slice(1).map((p) => ({ study_id: p.study_id, relevant: true }));
    });

    const { response } = await predict(REQ, { llm });

    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(response.predictions).toHaveLength(totalPriors);

    // The first prior of every case must appear, with predicted_is_relevant=false.
    for (const c of REQ.cases) {
      const firstPrior = c.prior_studies[0];
      const row = response.predictions.find(
        (p) => p.case_id === c.case_id && p.study_id === firstPrior?.study_id,
      );
      expect(row).toBeDefined();
      expect(row?.predicted_is_relevant).toBe(false);
    }
  });

  it('ignores extra predictions the LLM hallucinates for unknown study_ids', async () => {
    const llm = fakeLlm(async (_current, priors): Promise<LlmPrediction[]> => {
      return [
        ...priors.map((p) => ({ study_id: p.study_id, relevant: true })),
        { study_id: 'HALLUCINATED', relevant: true },
      ];
    });

    const { response } = await predict(REQ, { llm });
    const ids = new Set(response.predictions.map((p) => p.study_id));
    expect(ids.has('HALLUCINATED')).toBe(false);

    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(response.predictions).toHaveLength(totalPriors);
  });

  it('passes every prior to the LLM when no cache is supplied', async () => {
    const seen: string[] = [];
    const llm = fakeLlm(async (_c, priors): Promise<LlmPrediction[]> => {
      for (const p of priors) seen.push(p.study_id);
      return priors.map((p) => ({ study_id: p.study_id, relevant: false }));
    });

    await predict(REQ, { llm });

    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(seen.length).toBe(totalPriors);
  });

  it('respects LLM_CONCURRENCY env when no explicit concurrency is passed', async () => {
    const prevEnv = process.env.LLM_CONCURRENCY;
    process.env.LLM_CONCURRENCY = '2';
    try {
      let active = 0;
      let peakActive = 0;
      const llm = fakeLlm(async (_current, priors): Promise<LlmPrediction[]> => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        return priors.map((p) => ({ study_id: p.study_id, relevant: false }));
      });

      await predict(REQ, { llm });
      // With LLM_CONCURRENCY=2 and 3 cases, peak active must be ≤ 2.
      expect(peakActive).toBeLessThanOrEqual(2);
    } finally {
      if (prevEnv === undefined) delete process.env.LLM_CONCURRENCY;
      else process.env.LLM_CONCURRENCY = prevEnv;
    }
  });

  it('processes cases concurrently (invariant: output length independent of concurrency)', async () => {
    let active = 0;
    let peakActive = 0;
    const llm = fakeLlm(async (_current, priors): Promise<LlmPrediction[]> => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return priors.map((p) => ({ study_id: p.study_id, relevant: false }));
    });

    const { response } = await predict(REQ, { llm, concurrency: 3 });

    // With 3 cases and concurrency >=3, peak should hit 3 (or at least >1 if scheduler interleaves).
    expect(peakActive).toBeGreaterThan(1);
    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(response.predictions).toHaveLength(totalPriors);
  });
});

// --- Cache-aware pipeline tests -----------------------------------------

describe('predict pipeline (with cache)', () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'predict-cache-'));
  });
  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it('fully warm cache → zero LLM calls, same answers', async () => {
    const cache = await createCache({ path: join(cacheDir, 'c.jsonl') });
    // Pre-populate: mark every prior in the request as cached=true.
    for (const c of REQ.cases) {
      for (const p of c.prior_studies) {
        cache.set(c.current_study.study_description, p.study_description, true);
      }
    }

    const llm = fakeLlm(async () => {
      throw new Error('must not be called — full cache hit');
    });

    const { response, metrics } = await predict(REQ, { llm, cache });

    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(response.predictions).toHaveLength(totalPriors);
    for (const p of response.predictions) expect(p.predicted_is_relevant).toBe(true);
    expect(metrics.llm_calls).toBe(0);
    expect(metrics.cache_hits).toBe(totalPriors);
    expect(metrics.cache_misses).toBe(0);
  });

  it('mixed: hits serve from cache; misses go to LLM; result is merged', async () => {
    const cache = await createCache({ path: join(cacheDir, 'c.jsonl') });
    // Pre-populate ONLY the first prior of each case as cached=true.
    for (const c of REQ.cases) {
      const first = c.prior_studies[0];
      if (first) cache.set(c.current_study.study_description, first.study_description, true);
    }

    // Track what priors the LLM is asked about — it must NOT see the hits.
    const askedDescs: string[] = [];
    const llm = fakeLlm(async (_c, priors): Promise<LlmPrediction[]> => {
      for (const p of priors) askedDescs.push(p.study_description);
      return priors.map((p) => ({ study_id: p.study_id, relevant: false }));
    });

    const { response, metrics } = await predict(REQ, { llm, cache });

    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(response.predictions).toHaveLength(totalPriors);
    expect(metrics.cache_hits).toBe(REQ.cases.length);
    expect(metrics.cache_misses).toBe(totalPriors - REQ.cases.length);
    expect(metrics.llm_calls).toBe(REQ.cases.length);

    // LLM never sees the first (cached) prior's description.
    for (const c of REQ.cases) {
      const first = c.prior_studies[0];
      if (first) expect(askedDescs).not.toContain(first.study_description);
    }

    // Each cached (first) prior kept its true value; LLM-answered priors are false.
    for (const c of REQ.cases) {
      const firstRow = response.predictions.find(
        (p) => p.case_id === c.case_id && p.study_id === c.prior_studies[0]?.study_id,
      );
      expect(firstRow?.predicted_is_relevant).toBe(true);
    }
  });

  it('backfills the cache with fresh LLM predictions', async () => {
    const cache = await createCache({ path: join(cacheDir, 'c.jsonl') });
    // Different returns so we can distinguish cached-from-LLM on re-run.
    const llm = fakeLlm(async (_c, priors): Promise<LlmPrediction[]> =>
      priors.map((p, i) => ({ study_id: p.study_id, relevant: i % 2 === 0 })),
    );

    await predict(REQ, { llm, cache });

    // Now the same request should find every prior in cache and not call LLM.
    const llm2 = fakeLlm(async () => {
      throw new Error('second run must not call LLM');
    });
    const { metrics } = await predict(REQ, { llm: llm2, cache });
    expect(metrics.llm_calls).toBe(0);
    const totalPriors = REQ.cases.reduce((n, c) => n + c.prior_studies.length, 0);
    expect(metrics.cache_hits).toBe(totalPriors);
  });

  it('does not backfill cache on LLM failure (fallback path stays out of cache)', async () => {
    const cache = await createCache({ path: join(cacheDir, 'c.jsonl') });
    const llm = fakeLlm(async () => {
      throw new Error('upstream down');
    });

    await predict(REQ, { llm, cache });

    // All priors should still be uncached — fallback false is not a real answer.
    for (const c of REQ.cases) {
      for (const p of c.prior_studies) {
        expect(cache.get(c.current_study.study_description, p.study_description)).toBeUndefined();
      }
    }
  });

  it('cache key excludes dates — same descriptions hit even if dates differ', async () => {
    const cache = await createCache({ path: join(cacheDir, 'c.jsonl') });
    cache.set('CHEST 2 VIEW FRONTAL & LATRL', 'CHEST 2 VIEW FRONTAL & LATRL', true);

    const llm = fakeLlm(async () => {
      throw new Error('must not be called — descriptions match the cache');
    });

    // Build a request where the (current_desc, prior_desc) pair matches the
    // cached pair but the dates are wildly different.
    const req: PredictRequest = {
      cases: [
        {
          case_id: 'x',
          current_study: { study_id: 'cx', study_description: 'CHEST 2 VIEW FRONTAL & LATRL', study_date: '1999-01-01' },
          prior_studies: [
            { study_id: 'px', study_description: 'CHEST 2 VIEW FRONTAL & LATRL', study_date: '2099-12-31' },
          ],
        },
      ],
    };

    const { response, metrics } = await predict(req, { llm, cache });
    expect(metrics.cache_hits).toBe(1);
    expect(metrics.llm_calls).toBe(0);
    expect(response.predictions[0]?.predicted_is_relevant).toBe(true);
  });
});
