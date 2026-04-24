# Relevant Priors API

HTTP service that classifies prior radiology exams as relevant (or not) to a current study. Submission for the *relevant-priors-v1* challenge.

- **Endpoint:** `POST /predict` (full schema in [experiments.md](experiments.md))
- **Model:** `gpt-5.4-nano` — measured **0.9328** accuracy on the 996-case public split, 265 s cold-cache, 0 fallbacks.
- **Architecture:** Fastify 5 + Zod + Pino + a persistent `sha256`-keyed cache; one batched LLM call per case per challenge hints #3/#4.
- **Tests:** 94 passing across schemas, cache, LLM retry, prompt snapshots, eval-leak guards, and determinism.

## Quickstart

```bash
cp .env.example .env && $EDITOR .env       # add OPENAI_API_KEY
pnpm install
pnpm build
node --env-file=.env dist/server.js         # listens on :8080
```

Sanity check with the tiny fixture (3 cases, 7 priors):

```bash
curl -s -X POST http://localhost:8080/predict \
  -H 'content-type: application/json' \
  --data-binary @test/fixtures/tiny.json | jq '.predictions | length'
# → 7
```

Full public-split eval (≈ 265 s cold, ≈ 1 s warm):

```bash
pnpm eval:local
```

## Environment variables

| Name | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | — | **Required**. LLM access. |
| `MODEL` | `gpt-5.4-nano` | OpenAI model. Tested variants: `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.4`. See experiments.md. |
| `PROMPT_VERSION` | `v1` | Prompt to use. `v1` is the locked default; `v2`, `v3`, `v4` reachable for A/B experiments. |
| `LLM_CONCURRENCY` | `8` | `p-limit` across cases. |
| `LLM_TIMEOUT_MS` | `45000` | Per-call timeout. |
| `CACHE_PATH` | `./data/cache/predictions.jsonl` | JSONL persistence path. Set to `off` to disable cache writes. |
| `CACHE_DISABLED` | — | Set to `1` to disable cache entirely (for eval runs wanting determinism without disk writes). |
| `PORT` | `8080` | Auto-injected by Render/Fly. |
| `HOST` | `0.0.0.0` | |
| `LOG_MODE` | `json` | `json` in prod, `pretty` for local dev. |

## API contract

### Request

```json
POST /predict
Content-Type: application/json

{
  "challenge_id": "relevant-priors-v1",
  "schema_version": 1,
  "cases": [
    {
      "case_id": "1001016",
      "current_study": {
        "study_id": "3100042",
        "study_description": "MRI BRAIN STROKE LIMITED WITHOUT CONTRAST",
        "study_date": "2026-03-08"
      },
      "prior_studies": [
        { "study_id": "2453245", "study_description": "CT HEAD", "study_date": "2025-11-02" }
      ]
    }
  ]
}
```

### Response

```json
{
  "predictions": [
    { "case_id": "1001016", "study_id": "2453245", "predicted_is_relevant": true }
  ]
}
```

Invariant: one `predictions[]` row per `(case_id, study_id)` in the request. Missing rows count as incorrect per the challenge spec.

### Health

```
GET /healthz → {"ok": true, "service": "relevant-priors-api", "version": "0.1.0"}
```

## Deploy — Render (free tier)

The repo ships a `render.yaml` Blueprint. One-click deploy via Render's dashboard after pushing to GitHub. The blueprint defaults are pinned to the measured-winning configuration (`gpt-5.4-nano`, `p-limit(8)`, 45 s timeout, `CACHE_PATH=/app/data/cache/predictions.jsonl`).

1. Push this repo to GitHub.
2. Render dashboard → **New → Blueprint** → point it at the repo.
3. In the service's env vars, set `OPENAI_API_KEY` manually (it is `sync: false` in `render.yaml` so it is never committed).
4. First deploy triggers on push; `healthCheckPath: /healthz` is auto-pinged by Render.
5. Verify live: `curl https://<svc>.onrender.com/healthz` should return 200.
6. Submission URL is `https://<svc>.onrender.com/predict`.

### Keep-alive for the 360 s evaluator budget

Render's free tier sleeps the service after 15 min of no traffic. On cold start the first request pays ~30 s of container wake-up before any LLM call fires. To avoid this burning the evaluator's 360 s window:

- Set an UptimeRobot (free) monitor on `https://<svc>.onrender.com/healthz` with a 5-minute ping interval. This keeps the container warm between the evaluator's poke-and-grade cycles.
- Ping `/healthz` yourself immediately before submitting the endpoint URL to the evaluator.

## Deploy — Docker (any host)

```bash
docker build -t relevant-priors-api .
docker run --rm -p 8080:8080 \
  -e OPENAI_API_KEY=sk-... \
  -e MODEL=gpt-5.4-nano \
  relevant-priors-api
```

Image is `node:22-alpine`-based multi-stage; final size ≈ 269 MB. `HEALTHCHECK` is built into the image.

## How accuracy was measured

Three variants of `gpt-5.4` were run on the public 996-case / 27,614-prior split with the same V1 zero-shot rubric, same concurrency=8, same 45 s timeout. Results in [experiments.md](experiments.md). `gpt-5.4-nano` wins on the combined axis of accuracy (0.9328) and budget fit (265 s < 360 s cap, zero fallbacks).

## Privacy / safety

- `patient_id` and `patient_name` are accepted by the request schema but **never** reach the LLM prompt, the cache key, or any log line.
- Cache key is `sha256(current_desc ⊕ prior_desc)` — content-only, no PII.
- `.env` is gitignored; the Docker image never bakes in any API key.

## Repository layout

```
src/
  server.ts      Fastify bootstrap, /healthz + /predict wiring
  predict.ts     case-level pipeline — cache lookup, LLM call, fallback
  llm.ts         OpenAI client with retry / timeout / JSON-mode + Zod parse
  prompt.ts      V1 (locked), V2, V3, V4 — system-prompt builders
  cache.ts      sha256-keyed cache with JSONL persistence
  schemas.ts     Zod schemas for request, response, LLM output
  logger.ts      Pino with request-scoped child loggers
test/            94 tests — schemas, cache, llm, prompt, env knobs, predict invariants
scripts/
  eval-local.ts  Evaluator harness — POST to a running endpoint + score locally
```

## License / authorship

Submission-quality code for the challenge. Not a long-lived package.
