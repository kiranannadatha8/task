# SPEC — Relevant Priors API (`relevant-priors-v1`)

> Spec-driven development artifact. Locks scope, interfaces, and boundaries before any code is written.
> Root: `/Users/kiranannadata/Desktop/task/`
> Owner: kiranannadata@gmail.com · Created: 2026-04-24

---

## 1. Objective

Build and host an HTTP API that, given **one current patient examination** and **a list of that patient's prior examinations**, returns a binary `predicted_is_relevant` for every prior — indicating whether a radiologist reading the current exam should be shown that prior.

### Target users
- **Primary:** The challenge evaluator (automated scorer hitting our endpoint with up to 996 public cases / 27,614 priors in a single batched request — private split is separate, same shape).
- **Secondary:** Us, during local iteration via the labeled public eval JSON.

### Definition of done (acceptance criteria)
- [ ] Public POST endpoint returning the exact response schema for all 996 cases within the **360 s** evaluator budget.
- [ ] Zero skipped predictions: every `(case_id, study_id)` pair from the request appears in the response.
- [ ] **Accuracy ≥ 88 %** on the labeled public split (realistic aim — baseline is 76.2 %; description-only data caps real ceiling ~90–95 %).
- [ ] Deterministic response for identical input (enables caching + reproducibility in the evaluator).
- [ ] Codebase zips cleanly (≤ a few MB; no `node_modules`, no secrets) and has a readable `experiments.md` write-up.
- [ ] README documents: run locally, deploy, env vars.

### Explicit non-goals
- No OCR / image processing — we only see `study_description` + `study_date`.
- No user auth, no rate-limiting, no multi-tenant — evaluator is the only caller.
- No retraining or fine-tuning — zero-shot LLM classification only.

---

## 2. Approach (architecture summary)

```
POST /predict
  │
  ▼
┌─────────────────────────────────────────────────────────────┐
│ 1. Zod-validate request (fail fast on schema drift)          │
│ 2. For each case: for each prior → build cache key            │
│      key = sha256(current_desc ⊕ prior_desc)                 │
│ 3. Cache lookup (in-memory Map + disk JSONL)                  │
│ 4. Group CACHE MISSES → one LLM call per case                 │
│      prompt = current study + ALL missing priors              │
│      response = strict JSON array of {study_id, relevant}     │
│ 5. Merge cached + fresh predictions                           │
│ 6. Return in request order with fallback=false on any error   │
└─────────────────────────────────────────────────────────────┘
```

### Why this architecture
| Constraint | Choice | Rationale |
|---|---|---|
| 360 s evaluator timeout | Per-case batched LLM + parallel cases (concurrency 8) | One-call-per-prior would time out; bulk keeps total calls O(cases), not O(priors). |
| `is_relevant` decision is a function of study types, not PII | Cache key = description hash only | 54.9 % measured cache hit rate on public split → halves first-run cost, near-zero on re-runs. |
| Skipped predictions count as wrong | Hard fallback = `false` (majority class) | Worst case → 76.2 % correct vs 0 %. Never throw past the handler. |
| Ground-truth labels are noisy | Strong instruction + few-shot rubric in prompt | Align the model with the scoring rubric (body-part / modality overlap, recency). |
| Reproducibility | Fixed model, `temperature: 0`, seeded prompt | Same input → same output (evaluator may retry). |

### Why **not** alternatives
- **Pure heuristic (modality/body-part string match):** Fast, free, but study descriptions are ambiguous and abbreviation-heavy ("NM myo perf SPECT rest & str"). Estimated ceiling ~80 %, well below LLM.
- **Per-prior LLM call:** Hint explicitly warns against — will time out.
- **Fine-tune a model:** Overkill, adds training pipeline, can't beat a good zero-shot prompt given label noise.

---

## 3. Commands

```bash
# Dev
pnpm install
pnpm dev                # tsx watch — hot reload
pnpm typecheck          # tsc --noEmit
pnpm lint               # biome check
pnpm format             # biome format --write

# Test
pnpm test               # vitest — unit + integration
pnpm test:contract      # hits /predict with the first 10 cases, asserts schema
pnpm eval:local         # scores against /relevant_priors_public.json, prints accuracy

# Prod / deploy
pnpm build              # tsc → dist/
pnpm start              # node dist/server.js
fly deploy              # deploy to Fly.io (primary host)

# One-shot sanity
curl -X POST $URL/predict -H 'content-type: application/json' \
  --data-binary @fixtures/tiny.json | jq
```

---

## 4. Project structure

```
/Users/kiranannadata/Desktop/task/
├── SPEC.md                      ← this file
├── README.md                    ← run + deploy
├── experiments.md               ← submission write-up (baseline → final)
├── package.json
├── tsconfig.json
├── biome.json
├── Dockerfile                   ← for Fly.io
├── fly.toml
├── .env.example                 ← OPENAI_API_KEY, PORT, MODEL, CACHE_PATH
├── .dockerignore
├── .gitignore
│
├── src/
│   ├── server.ts                ← Fastify bootstrap, /predict route
│   ├── schemas.ts               ← Zod: request, response, LLM JSON
│   ├── predict.ts               ← Pipeline: validate → cache → LLM → merge
│   ├── llm.ts                   ← OpenAI client, JSON-mode call, retry
│   ├── prompt.ts                ← System prompt + user prompt builder + few-shot
│   ├── cache.ts                 ← Map + JSONL disk cache, sha256 key
│   ├── logger.ts                ← Pino: request_id, case_count, prior_count, cache_hits
│   └── types.ts
│
├── test/
│   ├── schemas.test.ts
│   ├── cache.test.ts
│   ├── predict.test.ts          ← fully-cached case (no network)
│   ├── prompt.test.ts           ← snapshot of rendered prompt
│   └── fixtures/
│       └── tiny.json            ← 3 cases, ~10 priors
│
├── scripts/
│   ├── eval-local.ts            ← run full public split, compute accuracy + per-modality breakdown
│   ├── inspect-data.ts          ← one-off stats (label balance, pair cardinality)
│   └── warm-cache.ts            ← optional: pre-populate cache before deploy
│
├── data/
│   └── cache/
│       └── predictions.jsonl    ← persisted cache; gitignored
│
└── relevant_priors_public.json  ← provided labeled eval (already present)
```

**File size budget:** ≤ 400 lines per file, ≤ 800 hard cap. `predict.ts` and `prompt.ts` are the logic-heavy ones; everything else is ~50–150 lines.

---

## 5. API contract

### Request (POST `/predict`)
```jsonc
{
  "challenge_id": "relevant-priors-v1",
  "schema_version": 1,
  "generated_at": "2026-04-16T12:00:00.000Z",
  "cases": [
    {
      "case_id": "1001016",
      "patient_id": "606707",
      "patient_name": "Andrews, Micheal",
      "current_study": {
        "study_id": "3100042",
        "study_description": "MRI BRAIN STROKE LIMITED WITHOUT CONTRAST",
        "study_date": "2026-03-08"
      },
      "prior_studies": [
        { "study_id": "2453245", "study_description": "...", "study_date": "..." }
      ]
    }
  ]
}
```

### Response
```jsonc
{
  "predictions": [
    { "case_id": "1001016", "study_id": "2453245", "predicted_is_relevant": true }
  ]
}
```

### Invariants enforced in code
- Response length === sum of `prior_studies.length` across all cases.
- Every `(case_id, study_id)` in the request appears exactly once in the response.
- `predicted_is_relevant` is a strict boolean (never null / string / missing).
- On **any** internal error, emit `false` rather than omit.
- Validate both request and response with Zod at the boundary.

### Health check
`GET /healthz` → `{ "ok": true }` (so Fly.io / uptime ping can verify).

---

## 6. Prompt design (the heart of accuracy)

### System prompt (sketch — refined in `src/prompt.ts`)
> You are a radiology relevance classifier. Given a patient's **current** imaging study and a list of **prior** studies, return for each prior whether a radiologist reading the current study should review it. A prior is relevant if **any** of: (a) same body region / organ system, (b) same or related modality providing comparison context, (c) directly informs interpretation of the current finding (e.g. a recent CT for a stroke MRI, a prior mammogram for a screening mammogram). Return STRICT JSON only. Use short abbreviations as-is (e.g. "XR", "CT", "MR", "NM", "US", "MAM").

### Batched user prompt format (one call per case)
```
Current: {study_description} [{study_date}]
Priors:
[1] id=... desc="..." date="..."
[2] id=... desc="..." date="..."
...
Return JSON: {"predictions":[{"study_id":"...","relevant":true|false}, ...]}
```

### Model call
- Model: `gpt-4o-mini` (override via `MODEL` env; easy swap to `gpt-4o` or Claude Haiku for A/B).
- `response_format: { type: "json_object" }` (guaranteed valid JSON → cuts parse failures).
- `temperature: 0`, `seed: 7`.
- Timeout per call: 45 s. One retry on 5xx / timeout. Fallback on second failure.

### A/B plan (documented in experiments.md)
1. V0: all-false baseline → measure (expect 76.2 %).
2. V1: zero-shot prompt, `gpt-4o-mini`.
3. V2: add 4 few-shot exemplars drawn from labeled public split (held-out not used for scoring; or just use descriptive ones).
4. V3: add explicit rubric with body-region taxonomy.
5. Pick winner on public accuracy.

---

## 7. Code style

- **TypeScript strict mode** — `"strict": true`, `"noUncheckedIndexedAccess": true`.
- **Immutability** — no in-place mutation of request payloads; functional map/reduce pipelines.
- **Small files** — 200–400 lines typical; split at first cohesion seam.
- **No comments explaining WHAT** — only WHY for non-obvious invariants (e.g. "cache key excludes PII so same description pairs hit regardless of patient").
- **Explicit error handling** — every `await` either inside a try/catch or behind a fallback function; no silent swallowing.
- **Zod at boundaries** — request in, LLM response out. No raw `JSON.parse` escaping a module.
- **Biome** for lint + format (faster than ESLint + Prettier, one dep).
- **No `any`**, no `as unknown as X` shortcuts. `unknown` + Zod parse instead.
- **Naming:** camelCase vars, PascalCase types, SCREAMING_SNAKE for env.
- **Imports:** use `node:` prefix (`node:crypto`, `node:fs/promises`).

---

## 8. Testing strategy

### Coverage target
80 % line coverage — enforced in CI (optional stretch; blocker for local dev only if logic-heavy file drops below).

### Test types
| Layer | Tool | What |
|---|---|---|
| Unit | Vitest | `schemas.ts`, `cache.ts` (key collisions, disk read/write), `prompt.ts` (rendered string snapshot) |
| Integration | Vitest + Fastify `inject` | `/predict` handler with mocked `llm.ts` — asserts cache hit path, fallback path, schema-invalid rejection |
| Contract | Script (`test:contract`) | Boots server → POSTs 10-case subset of public JSON → asserts response shape + count |
| Eval (not CI) | `pnpm eval:local` | Full public-split accuracy run with live LLM; prints confusion matrix |

### TDD rhythm for hot paths
- `cache.ts`: RED test for collision / eviction → GREEN → refactor.
- `predict.ts`: test cached-only case (no LLM mock needed) → then LLM-mocked full case → then fallback-on-error.
- `prompt.ts`: snapshot test to catch accidental prompt drift (prompts are load-bearing for accuracy).

### Deliberately out of scope for testing
- Live LLM behavior (non-deterministic; covered by eval script, not unit tests).
- Fly.io deployment pipeline (manual smoke via `curl` after `fly deploy`).

---

## 9. Deployment

### Primary: Fly.io
- Reason: free allowance, always-on container (no cold starts = no eval timeout risk from wake-up), Docker-native, first-class Node support.
- `Dockerfile` (multi-stage): `node:22-alpine` builder → slim runtime. Final image ~100 MB.
- `fly.toml`: 1 CPU, 512 MB RAM, auto-stop off, 1 min_machines_running.
- Secrets: `fly secrets set OPENAI_API_KEY=...`.

### Fallback: Render
- Only if Fly payment method is a blocker.
- Free web service sleeps after 15 min — mitigate with external uptime ping (UptimeRobot every 5 min).
- Accept ~2–3 s cold start on first eval call; still within 360 s budget.

### Observability
- Structured JSON logs via Pino — one log line per request with: `request_id`, `case_count`, `prior_count`, `cache_hits`, `llm_calls`, `duration_ms`, `errors`.
- `fly logs -a <app>` is enough; no external dashboard.

---

## 10. Boundaries

### Always do
- Validate request with Zod at the boundary; return 400 + clear error on malformed input.
- Return a prediction for **every** prior, even on internal error — `false` fallback.
- Log `request_id`, `case_count`, `prior_count` on every request (per challenge hint).
- Persist cache to disk so redeploys / restarts don't lose learned pairs.
- Set `temperature: 0` and a fixed `seed` on LLM calls — deterministic output.

### Ask first
- Switching LLM provider (OpenAI ↔ Anthropic) — cost and latency profile changes.
- Adding a DB / Redis dependency — not needed; disk cache is enough.
- Introducing fine-tuning / embeddings — adds complexity we haven't justified.
- Rewriting once scores plateau — iterate on prompt first, architecture last.

### Never do
- **Never commit `OPENAI_API_KEY` or any secret** — `.env` is gitignored; `.env.example` has placeholder only.
- **Never skip a prediction** on error — fallback `false`.
- **Never use the labeled `truth` field at inference time.** It exists in the public JSON for local scoring only; the API must ignore it. (Leaking it would score 100 % locally and 0 % on the private split.)
- **Never include patient_name or patient_id in the LLM prompt** — not needed, PII-leaky, and violates the implicit design (relevance depends on studies, not patients).
- **Never bypass the cache** on retries — same input must return same output across calls.
- **Never use `dangerouslySkipPermissions`** or `--no-verify` git flags.
- **No `any`**, no silent catches, no `console.log` in production code (use the Pino logger).

---

## 11. Risk register & mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Private split has descriptions unseen in public | High | Reduces cache hit rate to ~0 on first private run | Over-provision LLM concurrency (8); confirm cold-run p95 < 300 s via load test |
| OpenAI rate limits trigger on 27k prior burst | Medium | Partial `false` fallbacks → accuracy drop | Built-in retry with jitter; cap concurrency; consider tier upgrade if free tier throttles |
| Noisy ground-truth labels cap accuracy | High | Can't reach 95 %+ | Accept; document in experiments.md |
| Fly.io free tier revoked or limited | Low | Deployment breaks | Render fallback documented |
| JSON-mode returns malformed output | Low | Fallback triggers → 76 % not 88 % | Zod-parse LLM response; on failure, one retry; then fallback |
| Evaluator hits a cold instance | Low (Fly always-on) | Cold start eats seconds | Pre-warm via `/healthz` ping after deploy |

---

## 12. Out of scope (explicitly)
- Multi-region deployment.
- Image / DICOM parsing.
- Persistence to a real database.
- Streaming responses — response fits easily in one JSON body.
- User-facing UI.
- Monitoring dashboards beyond `fly logs`.

---

## 13. Open questions for the user
1. **"openapi" confirmation** — going forward with **OpenAI `gpt-4o-mini`**. Flag if you want Claude Haiku 4.5 instead.
2. **Budget ceiling on LLM spend** — estimated first full public run: ~620 calls × ~$0.0003 ≈ **$0.20**. Private eval similar. Is that fine?
3. **"100/100" target** — I'm committing to an **88 %+ public-split accuracy target**, engineered to get as high as the data allows. A true 100 % is unachievable with description-only features + noisy labels; the submission rubric also scores code quality + write-up, so "strong on all three axes" is our real path to a top score. OK to proceed?

---

## 14. Definition of "spec complete"
User has replied with either "go" or corrections to Section 13. Once confirmed, work moves to **planning-and-task-breakdown** (decompose §2 architecture into ordered, verifiable tasks), then **incremental-implementation**.
