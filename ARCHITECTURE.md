# Architecture

One-page walk-through of how a `POST /predict` becomes a `PredictResponse`. Everything in the pipeline is in [src/](src/); each step is a single file with a single responsibility.

## Request lifecycle

```
 Evaluator                                              OpenAI
      │                                                    ▲
      │  POST /predict                                     │
      ▼                                                    │
 ┌──────────────────────────────────────────────────────┐  │
 │ src/server.ts                                        │  │
 │  Fastify + Pino + Zod validation at the boundary.    │  │
 │  Emits one structured log line per request with      │  │
 │  request_id / case_count / prior_count / duration    │  │
 │  / llm_calls / cache_hits / cache_misses / fallbacks │  │
 │  (challenge hint #1).                                │  │
 └──────────────────────────────────────────────────────┘  │
      │                                                    │
      ▼                                                    │
 ┌──────────────────────────────────────────────────────┐  │
 │ src/predict.ts  —  predict(request, {llm, cache})    │  │
 │                                                      │  │
 │  p-limit(8) across cases. For each case:             │  │
 │    1. For every prior, look up cache.get(cd, pd).    │  │
 │       Hits skip the LLM entirely.                    │  │
 │    2. If any misses remain, ONE batched LLM call     │  │
 │       with all missed priors (hint #3/#4 — never one │  │
 │       call per prior).                               │  │
 │    3. Merge cache hits + LLM answers, preserving     │  │
 │       request order. Unknown LLM study_ids dropped.  │  │
 │    4. On LLM throw: fall back to `false` for every   │  │
 │       prior in this case (hint: missing=incorrect, so│  │
 │       emit majority-class rather than omit).         │  │
 │    5. Backfill cache with successful predictions     │  │
 │       (never fallbacks — keeps cache clean).         │  │
 │  At end of request, cache.flush() writes one JSON    │  │
 │  line per new pair to the JSONL file.                │  │
 └──────────────────────────────────────────────────────┘  │
      │                                     │              │
      │ cache miss?                         │              │
      ▼                                     ▼              │
 ┌──────────────────────┐       ┌─────────────────────┐    │
 │ src/cache.ts         │       │ src/llm.ts          │    │
 │                      │       │                     │    │
 │  In-memory Map keyed │       │  OpenAI SDK wrapper │    │
 │  on                  │       │  with:              │────┘
 │  sha256(cd ⊕ \0 ⊕pd) │       │   response_format   │
 │  (excludes PII per   │       │    = json_object    │
 │  SPEC §10).          │       │   temperature: 0    │
 │                      │       │   seed: 7           │
 │  Persisted as        │       │   1 retry on 5xx/   │
 │  append-only JSONL,  │       │    timeout/parse    │
 │  tolerant of corrupt │       │    error            │
 │  lines on load       │       │   Zod parses output │
 │  (hint #5).          │       │   via              │
 │                      │       │   LlmOutputSchema   │
 │                      │       │                     │
 └──────────────────────┘       └─────────────────────┘
                                          │
                                          ▼
                                  ┌──────────────────┐
                                  │ src/prompt.ts    │
                                  │                  │
                                  │  V1 zero-shot    │
                                  │  rubric (locked  │
                                  │  default).       │
                                  │  V2/V3/V4        │
                                  │  reachable via   │
                                  │  PROMPT_VERSION  │
                                  │  for future A/B. │
                                  │                  │
                                  │  Priors sorted   │
                                  │  by study_id →   │
                                  │  stable prompt → │
                                  │  stable LLM      │
                                  │  output.         │
                                  └──────────────────┘
```

## Files — what each is responsible for

| File | Role |
|---|---|
| [src/server.ts](src/server.ts) | Fastify bootstrap, `/healthz`, `/predict`, env wiring, error trap. |
| [src/predict.ts](src/predict.ts) | Case-level concurrency, cache+LLM orchestration, fallback contract. |
| [src/llm.ts](src/llm.ts) | OpenAI client with retry/timeout/JSON-mode/Zod-parse. Injectable `ChatClient` for tests. |
| [src/cache.ts](src/cache.ts) | `sha256`-keyed in-memory Map + JSONL persistence. Load-at-boot, corrupt-line tolerant. |
| [src/prompt.ts](src/prompt.ts) | V1–V4 system prompt builders. `buildUserPrompt` emits per-case batched format with sorted priors. |
| [src/schemas.ts](src/schemas.ts) | Zod schemas for the request, the response, and the LLM output (strict parse at all three boundaries). |
| [src/types.ts](src/types.ts) | Inferred TS types from the Zod schemas. No handwritten types that drift. |
| [src/logger.ts](src/logger.ts) | Pino instance + child-logger helper. JSON in prod, pretty in dev. |
| [src/version.ts](src/version.ts) | Service name + version, surfaced in `/healthz`. |

## Guarantees that tests verify

1. **One prediction per request prior** — [test/predict.test.ts](test/predict.test.ts) verifies `response.predictions.length === Σ prior_studies.length`; every `(case_id, study_id)` in the request appears in the response; hallucinated study_ids from the LLM are dropped.
2. **Fallback emits false, never omits** — LLM failure on one case still returns N rows of `false` for that case's priors; other cases keep their real answers.
3. **Cache determinism** — cold → warm re-run yields identical predictions; 0 LLM calls on the warm pass.
4. **Cache key excludes PII** — `get/set(currentDesc, priorDesc)` only takes two strings; `patient_id`, `patient_name`, and dates never reach the key.
5. **Corrupt JSONL lines survive** — `loadCache` skips malformed lines with a warn log and keeps the good entries.
6. **LLM retry shape** — exactly one retry on 5xx / timeout / parse / shape error; none on 4xx (client bug, not transient).
7. **Prompt determinism** — V1/V2/V3/V4 snapshots pin the exact text; priors sorted by `study_id` before rendering.
8. **Contract smoke** — [scripts/contract-check.ts](scripts/contract-check.ts) validates the live endpoint's response honors all four invariants on demand (`pnpm test:contract`).

## Deployment topology

- **Docker image:** `node:22-alpine` multi-stage build, final 269 MB. Built from [Dockerfile](Dockerfile); runs as unprivileged `node` user; `HEALTHCHECK` built in.
- **Render (free tier):** [render.yaml](render.yaml) blueprint auto-creates the service; `OPENAI_API_KEY` is `sync: false` (set via dashboard, never committed); `healthCheckPath: /healthz` so Render auto-monitors liveness.
- **Caching across the 360 s evaluator budget:** the server has no abort hook — it runs requests to completion even if the evaluator disconnects at T+360 s. The cache populates in the background and the retry submission (challenge hint #6) hits warm entries, returning in <10 s.

## Env knobs (all optional, measured defaults)

| Variable | Default | Why this default |
|---|---|---|
| `MODEL` | `gpt-5.4-nano` | 0.9328 accuracy, 0 fallbacks, 265 s wall-clock — the measured winner. |
| `PROMPT_VERSION` | `v1` | Zero-shot rubric beat V2/V3/V4 on the public split. |
| `LLM_CONCURRENCY` | `8` | Tuning to 16 caused OpenAI-tier throttling + 11× more fallbacks. |
| `LLM_TIMEOUT_MS` | `45000` | Tuning to 25 s truncated legitimate slow responses on large-prior cases. |
| `CACHE_PATH` | `./data/cache/predictions.jsonl` | JSONL persistence inside the Render workdir. Set to `off` to disable writes. |
