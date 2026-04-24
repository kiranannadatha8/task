# Implementation Plan — Relevant Priors API

> Decomposition of [SPEC.md](./SPEC.md) into ordered, verifiable tasks.
> Strategy: ship the 76 % baseline to production in <2 hours, then iterate on the accuracy lever (prompt) with measured A/B.

---

## Overview

Build a Node+TS+Fastify HTTP service at `/predict` that classifies prior-exam relevance, deploy to Fly.io, iterate on prompt for accuracy, and submit endpoint URL + code zip + `experiments.md`.

## Architecture decisions (locked)

- **Slice order:** thin deployable stub → LLM-integrated → cache → prompt A/B → ship. Each slice ends with a measurable artifact.
- **Caching key:** `sha256(current_desc ⊕ prior_desc)` only — excludes PII, maximizes hit rate (measured 54.9 %).
- **Fallback contract:** never throw past the handler; emit `false` on any internal failure. Loses ~24 % expected accuracy per failed prior vs 100 % loss if skipped.
- **Parallelism:** case-level concurrency of 8 via `p-limit`; priors inside a case batched into one LLM call.
- **Determinism:** `temperature: 0`, fixed `seed`, sorted prior order in prompt — same input must yield same output across retries.

---

## Task list

### Phase 1 — Foundation & deployable baseline

#### Task 1: Project scaffold
**Description:** Initialize Node+TS project with strict config, Biome, Vitest, Pino, Fastify, Zod. Create folder structure from SPEC §4. Establish `.env.example`, `.gitignore`, `.dockerignore`.

**Acceptance criteria:**
- [ ] `pnpm install` completes, `pnpm typecheck` passes on an empty src
- [ ] `tsconfig.json` has `strict: true`, `noUncheckedIndexedAccess: true`, `moduleResolution: "bundler"`
- [ ] `biome.json` configured for TS, 2-space indent, trailing commas
- [ ] `.gitignore` covers `node_modules/`, `dist/`, `.env`, `data/cache/`
- [ ] `package.json` scripts match SPEC §3

**Verification:**
- [ ] `pnpm typecheck && pnpm lint` exits 0
- [ ] `tree -L 2 -I node_modules` matches SPEC §4

**Dependencies:** None
**Files:** `package.json`, `tsconfig.json`, `biome.json`, `.gitignore`, `.dockerignore`, `.env.example`, empty dir skeleton
**Size:** S

---

#### Task 2: Types, schemas, logger
**Description:** Define request / response / LLM-output Zod schemas. Add Pino logger with `request_id`, structured fields per SPEC §9.

**Acceptance criteria:**
- [ ] `schemas.ts` exports `RequestSchema`, `ResponseSchema`, `LlmOutputSchema` — all parse the samples from SPEC §5
- [ ] `types.ts` exports inferred types (`Case`, `PriorStudy`, `Prediction`, etc.) — no `any`
- [ ] `logger.ts` exports a Pino instance with base fields and a child logger per request
- [ ] Schemas reject missing required fields and wrong types (unit tests prove this)

**Verification:**
- [ ] `pnpm test test/schemas.test.ts` → all green
- [ ] `pnpm typecheck` passes

**Dependencies:** Task 1
**Files:** `src/schemas.ts`, `src/types.ts`, `src/logger.ts`, `test/schemas.test.ts`
**Size:** S

---

#### Task 3: Server + `/healthz` + `/predict` all-false stub
**Description:** Fastify bootstrap, mount `/healthz` and `/predict`. `/predict` returns `predicted_is_relevant: false` for every prior — the measurable 76.2 % baseline.

**Acceptance criteria:**
- [ ] `POST /predict` with a valid body returns a response that passes `ResponseSchema`
- [ ] Response contains exactly one prediction per `(case_id, study_id)` from the request
- [ ] `POST /predict` with an invalid body returns **400** with a readable error
- [ ] `GET /healthz` returns `{ ok: true }`
- [ ] Log line per request includes `request_id`, `case_count`, `prior_count`, `duration_ms`
- [ ] `pnpm start` boots the built server and listens on `PORT` (default 8080)

**Verification:**
- [ ] `pnpm test test/predict.test.ts` (stub path) → green
- [ ] `curl localhost:8080/healthz` → 200 OK
- [ ] `curl -X POST localhost:8080/predict --data-binary @test/fixtures/tiny.json` → valid 200

**Dependencies:** Task 2
**Files:** `src/server.ts`, `src/predict.ts` (stub only), `test/predict.test.ts`, `test/fixtures/tiny.json`
**Size:** M

---

### Checkpoint A — Baseline deployable
- [ ] `pnpm test` green
- [ ] `pnpm build && pnpm start` serves `/predict` locally
- [ ] Expected accuracy on public split = 76.2 % (majority class)
- [ ] **Do not yet deploy — deploy after LLM path works so we ship the competitive version as Fly's first revision**

---

### Phase 2 — LLM integration (uncached)

#### Task 4: Local eval harness
**Description:** `scripts/eval-local.ts` loads `relevant_priors_public.json`, sends `cases` array to a running local endpoint, joins response with `truth`, prints overall accuracy + per-modality breakdown + confusion matrix.

**Acceptance criteria:**
- [ ] `pnpm eval:local` exits 0 and prints `accuracy = X.XXXX (correct / total)`
- [ ] Output includes confusion matrix (TP / FP / TN / FN)
- [ ] Output includes per-current-modality accuracy (top 10)
- [ ] Can be re-run without state leaking between runs

**Verification:**
- [ ] Run against Task 3 stub — prints ~0.7620

**Dependencies:** Task 3
**Files:** `scripts/eval-local.ts`
**Size:** S

---

#### Task 5: LLM client
**Description:** `llm.ts` wrapping OpenAI SDK with JSON mode, `temperature: 0`, seed, 45 s timeout, 1 retry with jitter on 5xx / timeout, Zod-parsing the response. Exposes `classifyCase(current, priors) → Prediction[]`.

**Acceptance criteria:**
- [ ] Uses `OPENAI_API_KEY` from env; exits with clear message if missing
- [ ] `response_format: { type: "json_object" }`, `temperature: 0`, `seed: 7`
- [ ] Zod-parses model output via `LlmOutputSchema`; throws on malformed
- [ ] Retry runs exactly once on 5xx / timeout / parse error; succeeds or throws
- [ ] Unit test using a mocked `fetch` verifies retry + fallback shape

**Verification:**
- [ ] `pnpm test test/llm.test.ts` green
- [ ] No network in tests (mock `fetch` / `OpenAI` constructor)

**Dependencies:** Task 2
**Files:** `src/llm.ts`, `test/llm.test.ts`
**Size:** S

---

#### Task 6: Prompt V1 builder
**Description:** `prompt.ts` — system prompt (rubric skeleton from SPEC §6) + `buildUserPrompt(current, priors)` returning the compact prior list format. Snapshot-tested.

**Acceptance criteria:**
- [ ] `buildUserPrompt` produces stable output for fixed input (snapshot test)
- [ ] System prompt defines the rubric: same body region, same/related modality, direct informing-of-finding
- [ ] User prompt lists priors as `[i] id=... desc="..." date="..."` sorted by `study_id`
- [ ] Prompt asks for strict `{"predictions":[{"study_id":"...","relevant":bool}...]}`

**Verification:**
- [ ] `pnpm test test/prompt.test.ts` snapshot green

**Dependencies:** Task 2
**Files:** `src/prompt.ts`, `test/prompt.test.ts`
**Size:** S

---

#### Task 7: Predict pipeline (uncached, LLM-backed)
**Description:** Replace Task 3 stub with real pipeline: for each case, call `llm.classifyCase(current, priors)` → on success map results back to response order; on failure emit `false` for every prior in that case. Case-level concurrency via `p-limit(8)`.

**Acceptance criteria:**
- [ ] Invariant: response length === total priors in request (holds on 996-case fixture)
- [ ] On forced LLM failure, every prior in that case is `false` (tested)
- [ ] Cache-hit code path does not yet exist (Task 8 adds it)
- [ ] Logs `llm_calls`, `cache_hits: 0`, `cache_misses`, `fallbacks`, `duration_ms`
- [ ] Result order matches request order (sorted in, but response matches input order)

**Verification:**
- [ ] `pnpm test test/predict.test.ts` — existing cases + new LLM-mocked cases, all green
- [ ] `pnpm eval:local` with live LLM prints accuracy > 0.82 (V1 bar)

**Dependencies:** Tasks 5, 6
**Files:** `src/predict.ts`, `test/predict.test.ts` (extended)
**Size:** M

---

### Checkpoint B — LLM working
- [ ] All tests green
- [ ] `pnpm eval:local` prints **V1 accuracy** (record in `experiments.md` as the first row)
- [ ] Full public-eval wall time measured (informs concurrency tuning)
- [ ] LLM cost for one full run measured (for budget tracking)

---

### Phase 3 — Caching

#### Task 8: Cache layer + wire into predict
**Description:** `cache.ts` — `get(currentDesc, priorDesc): boolean | undefined` and `set(currentDesc, priorDesc, value)`. In-memory Map keyed by `sha256(current ⊕ prior)`. Writes appended to `data/cache/predictions.jsonl`. Loaded at boot. Wire into `predict.ts`: consult cache before LLM; LLM call only for misses; write fresh predictions back to cache.

**Acceptance criteria:**
- [ ] Cache-only run (all hits): zero LLM calls; tested with pre-populated in-memory cache
- [ ] On fresh start, cache loads from JSONL if present; corrupt lines are skipped with a warn log
- [ ] Key excludes patient_id / patient_name / dates (desc-pair only)
- [ ] Cache writes are crash-safe (append-only, one JSON per line, flushed per batch)
- [ ] After one full eval run, re-running scores identical accuracy (determinism check)

**Verification:**
- [ ] `pnpm test test/cache.test.ts` green (key collision, persistence round-trip, corrupt-line handling)
- [ ] `pnpm eval:local` run 1 → measure LLM calls; run 2 (warm cache) → ~0 LLM calls, same accuracy
- [ ] Measured cache hit rate on first run ≈ 54.9 % (matches SPEC predictions)

**Dependencies:** Task 7
**Files:** `src/cache.ts`, `src/predict.ts` (wire), `test/cache.test.ts`
**Size:** M

---

### Checkpoint C — Cached pipeline
- [ ] Cache hit rate on public split ≥ 50 %
- [ ] Warm-cache eval re-run completes in <30 s
- [ ] Accuracy unchanged between cold and warm runs (determinism)

---

### Phase 4 — Prompt iteration (accuracy lever)

#### Task 9: Prompt V2 — few-shot exemplars
**Description:** Extend system prompt with 4 hand-picked exemplars (2 positive, 2 negative) drawn from SPEC §6 rubric categories. Exemplars must NOT come from the labeled `truth` set used for scoring — synthesize or use clearly common medical sense cases.

**Acceptance criteria:**
- [ ] Exemplars are fixed in `prompt.ts`, commented with `// WHY:` explaining each choice
- [ ] Snapshot test updated
- [ ] No labeled public prior pair is used as a positive exemplar (prevent eval leak)

**Verification:**
- [ ] `pnpm eval:local` (fresh cache) prints V2 accuracy → record in `experiments.md`
- [ ] V2 accuracy ≥ V1 (or is documented as a no-op / regression in the write-up)

**Dependencies:** Task 8
**Files:** `src/prompt.ts`, `test/prompt.test.ts` (snapshot update), `experiments.md`
**Size:** S

---

#### Task 10: Prompt V3 — explicit rubric + body-region hints
**Description:** Add a compact body-region taxonomy to the system prompt (e.g. CHEST, ABDOMEN, HEAD, BREAST, MSK, CARDIAC, NEURO, PELVIS) and explicit pairing rules: screening mammogram ↔ prior mammogram = relevant; head CT ↔ foot XR = irrelevant; etc.

**Acceptance criteria:**
- [ ] Rubric is < 300 tokens (keep prompt compact — we repeat it per case)
- [ ] Snapshot test updated
- [ ] Accuracy measured vs V2

**Verification:**
- [ ] `pnpm eval:local` prints V3 accuracy → compare to V2 in `experiments.md`

**Dependencies:** Task 9
**Files:** `src/prompt.ts`, `test/prompt.test.ts`, `experiments.md`
**Size:** S

---

### Checkpoint D — Prompt frozen
- [ ] Winner among V1/V2/V3 selected based on public-split accuracy; locked in `prompt.ts`
- [ ] `experiments.md` has a results table (version, accuracy, LLM calls, duration)
- [ ] Target: best version ≥ 88 % accuracy. If not met, one escalation allowed: try `gpt-4o` (flip `MODEL` env) and re-measure; pick on cost/accuracy trade.

---

### Phase 5 — Deploy

#### Task 11: Dockerfile + Render deploy
**Description:** Multi-stage Dockerfile (`node:22-alpine` build → slim runtime) for portability. Deploy to Render as a Web Service (free tier) — autodetects `PORT`, uses GitHub-connected or manual Docker deploy. Set `OPENAI_API_KEY` in Render dashboard. Configure UptimeRobot to ping `/healthz` every 5 min to defeat the 15-min sleep.

**Acceptance criteria:**
- [ ] `docker build .` produces a runnable image locally; `docker run -p 8080:8080 -e OPENAI_API_KEY=... <img>` serves `/healthz`
- [ ] Render service shows "Live"; `curl https://<svc>.onrender.com/healthz` → 200 OK
- [ ] `curl -X POST ... /predict` with `test/fixtures/tiny.json` → valid response
- [ ] Full public-split eval run against the deployed URL completes in <330 s (headroom under 360 s budget)
- [ ] UptimeRobot monitor (or equivalent) pings `/healthz` every 5 min; confirm "awake" status before submission

**Verification:**
- [ ] End-to-end: `pnpm eval:local --url https://<svc>.onrender.com/predict` prints accuracy matching local run
- [ ] No secrets in the image (`docker history` shows no env leak)
- [ ] Cold-start test: let service sleep 20 min, send eval → still completes < 360 s (ping immediately before submitting to guarantee warm)

**Dependencies:** Task 8 (10 preferred — deploy the best prompt)
**Files:** `Dockerfile`, `.dockerignore`, `render.yaml` (blueprint), `README.md` (deploy section)
**Size:** M

**Render-specific caveats (documented in experiments.md):**
- Free web service sleeps after 15 min inactivity → **pre-warm before evaluator run** via `/healthz` ping
- ~30 s cold start → fits within 360 s evaluator budget but burns headroom
- 750 hr/month limit (one always-on service uses ~720 hr/month → within budget)

---

### Phase 6 — Submission

#### Task 12: README + experiments.md
**Description:** README covers: what/why/how-to-run/how-to-deploy/env-vars. `experiments.md` covers: baseline → V1 → V2 → V3 results, what worked, what failed, next-step improvements (SPEC §6 A/B plan completed).

**Acceptance criteria:**
- [ ] README fits on one screen after `## Quickstart` section
- [ ] `experiments.md` has: results table, one paragraph per version, explicit "if I had 1 more day" section, and reproduction instructions
- [ ] No LLM output or cached `.jsonl` content is pasted verbatim (privacy)

**Verification:**
- [ ] A teammate who hasn't seen the repo can clone + run locally in <10 minutes using only README

**Dependencies:** Task 11
**Files:** `README.md`, `experiments.md`
**Size:** S

---

#### Task 13: Submission zip
**Description:** Produce a clean code archive for submission: exclude `node_modules/`, `dist/`, `data/cache/`, `.env`, `.git/`. Verify deployed endpoint one more time.

**Acceptance criteria:**
- [ ] `zip -r submission.zip . -x 'node_modules/*' '.git/*' 'dist/*' 'data/cache/*' '.env'` produces a <5 MB archive
- [ ] Extracting into a fresh dir → `pnpm install && pnpm build` works
- [ ] Final live-endpoint smoke: tiny fixture returns valid response
- [ ] 10-case browser check on the submission site passes

**Verification:**
- [ ] Unzip to `/tmp/check`; `pnpm install && pnpm build && pnpm test` → green
- [ ] `curl` production endpoint → 200 with valid schema

**Dependencies:** Task 12
**Files:** `submission.zip` (artifact, not committed)
**Size:** XS

---

### Checkpoint E — Submitted
- [ ] Endpoint URL verified (live)
- [ ] `submission.zip` verified (unzips, installs, builds, tests)
- [ ] `experiments.md` complete
- [ ] Quick-check on challenge site shows score (10-case browser sanity)

---

## Dependency graph

```
T1 ── T2 ── T3 ── T4
            │
            └── T5 ┐
                   ├── T7 ── T8 ── T9 ── T10 ── T11 ── T12 ── T13
            T6 ────┘
```

---

## Risks & mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Private-split descriptions unseen in public → 0 % cache hit | High | Slow first private run | Task 7's concurrency=8 keeps first-run under 330 s even at 0 % hit |
| OpenAI 429 rate limits on 27k prior burst | Med | Fallbacks spike → accuracy drop | Retry-with-jitter in Task 5; cap concurrency; verify in Task 11 smoke test |
| Ground-truth label noise caps accuracy < 90 % | High | "100/100" unreachable | Accept; focus on code quality + write-up (rubric includes both) |
| Fly.io free tier limits / billing | Low | Deploy blocked | Render + UptimeRobot fallback path documented in SPEC §9 |
| Prompt regression in V2 or V3 | Med | Wasted iteration | Keep V1 snapshot; always A/B; revert on measured loss |
| Leaking `truth` into prompt (data-leak eval trap) | Low | 100 % local, 0 % private | Explicit rule in Task 9 + code review before Task 13 |

---

## Open questions / deferred decisions
- **If V1 already hits 90 %+**, skip V2/V3 and spend the time on write-up / code polish instead. Measured > planned.
- **If V3 still ≤ 85 %**, escalate: try `gpt-4o` (cost ~10× `gpt-4o-mini`, still within budget), document the accuracy/cost curve, pick based on rubric weight.
- **Prompt-cache for system prompt?** OpenAI now auto-caches prefixes — no action needed, but verify the system prompt is stable across calls (it is — Task 5's `temperature: 0` guarantees this).

---

## Plan verification (skill checklist)
- [x] Every task has acceptance criteria (specific, testable)
- [x] Every task has verification steps (commands, measurable outcomes)
- [x] Task dependencies identified and ordered (see graph)
- [x] No task touches > 5 files (largest are T3 and T8 at ~4–5)
- [x] Checkpoints exist between every phase
- [x] Ready for human approval before implementation
