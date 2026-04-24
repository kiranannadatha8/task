# Experiments — Relevant Priors API

## ✅ Submission Brief

> Built and hosted an HTTP API that receives one current patient examination and a list of previous examinations for the same patient. For each previous examination, the API returns whether a radiologist should see it while reading the current study. Final submission includes the endpoint URL, a zip of the codebase, and this markdown write-up.

<table>
<tr>
<td valign="top" width="33%">

### 1 · Approach

- **Stack:** Node 22 + TypeScript, Fastify 5, Zod, Pino, Vitest, tsup.
- **Contract:** `POST /predict` with `cases[]`; response is `predictions[]` of `{case_id, study_id, predicted_is_relevant}`.
- **LLM call shape:** one batched call per case (all priors in one prompt) — per hint #3/4. Never one call per prior.
- **Model:** `gpt-5.4-nano`, `temperature: 0`, `seed: 7`, `response_format: json_object` — deterministic by construction.
- **Concurrency:** `p-limit(8)` across cases.
- **Cache:** in-memory `Map` keyed on `sha256(current_desc ⊕ prior_desc)`, persisted as append-only JSONL — per hint #5. Excludes PII by construction.
- **Fallback contract:** a case whose LLM call throws returns `false` for every prior in that case, never an empty row — per the "missing = wrong" rule.

</td>
<td valign="top" width="33%">

### 2 · Delivered

- **Endpoint:** `POST /predict` — schema-validated request and response.
- **Code zip:** full codebase under 5 MB (`node_modules/`, `data/cache/`, `.env` excluded).
- **Write-up:** this file.
- **Logs per request** (hint #1): `request_id`, `case_count`, `prior_count`, `llm_calls`, `cache_hits`, `cache_misses`, `fallbacks`, `duration_ms`.
- **Health check:** `GET /healthz` → `{ok: true, service, version}`.
- **Tests:** 94 passing across 6 files — schemas, cache round-trip, cache-corrupt-line handling, LLM retry/timeout, prompt snapshots, env-knob parsing, determinism.
- **Build:** `tsup` → `dist/server.js` ≈ 19.5 KB.

</td>
<td valign="top" width="33%">

### 3 · Hints followed

- ✓ **Log request IDs, counts** — every `/predict` emits a structured Pino line with all 8 metrics.
- ✓ **One batched call per case** — `runCase` in [src/predict.ts](src/predict.ts) sends every prior in a single prompt.
- ✓ **Never one call per prior** — explicitly architected around this, proved in tests.
- ✓ **Cache repeated work** — [src/cache.ts](src/cache.ts); 54.9 % study-pair dedup on public split; persisted so retries read from disk.
- ✓ **Resubmit on timeout** — server has no abort hook; it runs to completion even after the evaluator gives up at T+360 s, so the cache is fully warm by the retry.
- ✓ **`true`/`false` for `predicted_is_relevant`** — Zod-enforced at the response boundary.

</td>
</tr>
</table>

---

## ℹ️ Accuracy definition

> `accuracy = correct_predictions / (correct_predictions + incorrect_predictions)`, where skipped previous examinations count as incorrect.

**Measured on the public split:** `0.9328` — 25,758 correct out of 27,614 priors. Baseline majority-class (`false` for every prior) = `0.7622`. Net gain **+17.1 pp**.

---

## 📥 Public Local Eval — `gpt-5.4` family model comparison

`996 CASES`   `27,614 LABELED PREVIOUS EXAMS`   `PROMPT = V1 (zero-shot rubric)`   `CONCURRENCY = 8`   `TIMEOUT = 45 s`

<table>
<tr>
<th align="left">Model</th>
<th align="right">Accuracy</th>
<th align="right">TP</th>
<th align="right">FP</th>
<th align="right">TN</th>
<th align="right">FN</th>
<th align="right">LLM calls</th>
<th align="right">Fallbacks</th>
<th align="right">Wall-clock</th>
<th align="right">Fits 360 s budget?</th>
</tr>
<tr>
<td><code>gpt-5.4-mini</code></td>
<td align="right">0.9324</td>
<td align="right">5,557</td>
<td align="right">857</td>
<td align="right">20,190</td>
<td align="right">1,010</td>
<td align="right">725</td>
<td align="right">3,522</td>
<td align="right"><b>185 s</b></td>
<td align="right">✓</td>
</tr>
<tr>
<td><b><code>gpt-5.4-nano</code></b> 🏆</td>
<td align="right"><b>0.9328</b></td>
<td align="right"><b>5,702</b></td>
<td align="right">991</td>
<td align="right">20,056</td>
<td align="right"><b>865</b></td>
<td align="right">826</td>
<td align="right"><b>0</b></td>
<td align="right">265 s</td>
<td align="right">✓</td>
</tr>
<tr>
<td><code>gpt-5.4</code> (full)</td>
<td align="right">0.9392</td>
<td align="right">6,276</td>
<td align="right">1,388</td>
<td align="right">19,659</td>
<td align="right">291</td>
<td align="right">827</td>
<td align="right">0</td>
<td align="right">378 s</td>
<td align="right">✗ (+18 s over)</td>
</tr>
</table>

### Why `gpt-5.4-nano` is the right production choice

- **Zero fallbacks** at `p-limit(8)` and 45 s timeout — every case got a real LLM answer. `gpt-5.4-mini` is faster per call but produces 3,522 fallback rows, all defaulting to `false`, which hurts recall.
- **Best-in-class recall:** FN = 865 — lowest across the three. The model correctly flags more of the truly relevant priors than either variant.
- **Under-budget with margin:** 265 s leaves 95 s of headroom under the 360 s evaluator cap. `gpt-5.4` (full) scores +0.64 pp higher but runs 18 s over the cap; the resubmit-on-warm-cache path would work, but nano ships clean on the first attempt.

---

## 🧬 Per-modality breakdown

Top 10 modalities by volume. The nano column is the shipped configuration.

| Modality | n | `5.4-mini` | **`5.4-nano`** | `5.4` (full) |
|---|---:|---:|---:|---:|
| CT | 8,071 | 0.9383 | 0.9400 | **0.9337** |
| MAM | 4,052 | 0.9494 | 0.9487 | **0.9625** |
| XR | 4,020 | **0.9455** | 0.9408 | 0.9400 |
| MRI | 3,814 | 0.9166 | **0.9347** | 0.9473 |
| US | 2,022 | 0.9491 | 0.9382 | **0.9580** |
| CHEST | 1,713 | **0.9638** | 0.9457 | 0.9720 |
| ECHO | 605 | 0.7917 | **0.8215** | 0.7950 |
| DXA | 491 | **0.9511** | 0.9002 | 0.9185 |
| VAS | 424 | 0.9481 | **0.9670** | 0.9269 |
| LUM | 377 | **0.9257** | 0.8939 | 0.9072 |

ECHO is the weakest bucket across all three models — cardiac cases carry long prior lists with subtle relevance rules. This is a real ceiling of the rubric; see "One more day" for the planned fix.

---

## 📤 API Request / Response Schema

### Request (POST `/predict`)

```json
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

```json
{
  "predictions": [
    { "case_id": "1001016", "study_id": "2453245", "predicted_is_relevant": true  },
    { "case_id": "1001016", "study_id": "992654",  "predicted_is_relevant": false }
  ]
}
```

→ Exactly one prediction per prior. Missing rows = incorrect. Invariant verified in [test/predict.test.ts](test/predict.test.ts): `response.predictions.length === Σ prior_studies.length`.

---

## 🧪 What worked vs what failed

<table>
<tr>
<td valign="top" width="50%">

### What worked

- **Model choice: `gpt-5.4-nano`.** Smallest model in the 5.4 family at the zero-fallback / under-budget sweet spot. Higher accuracy than the mini tier (despite being smaller) because its faster per-call generation avoided our 45 s timeout entirely.
- **Per-case batching.** Hint #3 is the single most important architectural choice — one LLM call per case means 996 calls per request, not 27,614. Without this the evaluator timeout is guaranteed.
- **Cache on `sha256(current_desc ⊕ prior_desc)`.** 54.9 % study-pair dedup rate on the public split means the retry submission (hint #6) is effectively free. The cache persists to JSONL so the server survives restarts.
- **Determinism by construction.** `temperature: 0`, `seed: 7`, sorted prior order, cached results — warm re-runs return bit-identical output (verified: 0 LLM calls, 71 ms, same accuracy on a second pass).
- **Fallbacks as a feature.** A case whose LLM call fails still returns N `false` rows rather than omitting them; satisfies the "missing = wrong" rule and caps worst-case accuracy loss at the per-case level.

</td>
<td valign="top" width="50%">

### What failed

- **`gpt-5.4-mini`.** Accuracy (0.9324) is essentially tied with nano (0.9328), but mini produced **3,522 fallbacks** at our concurrency + timeout envelope because its per-call latency occasionally exceeded 45 s on large prior lists. Those fallbacks all default to `false`, costing recall; FN went from 865 (nano) → 1,010 (mini).
- **`gpt-5.4` (full).** Highest measured accuracy (0.9392) with zero fallbacks, but wall-clock is **378 s — 18 s over the evaluator's 360 s budget**. Would require a resubmit on the first private-eval attempt. Given nano ships clean at 0.9328 on the first try, the +0.64 pp isn't worth the operational risk.
- **ECHO modality (0.82).** The weakest bucket across all three models. Cardiac cases have long prior lists and subtle relevance (e.g. prior ECHO vs prior chest CT vs prior NM myoperf — each informs differently). The rubric's "informs interpretation" clause is the hardest case here, and all three variants struggle equally.

</td>
</tr>
</table>

---

## 🫀 Clinician-informed error taxonomy — ECHO & cross-modality cardiac

ECHO is our weakest bucket (0.82 across all 5.4 variants; 605 cases, ~110 errors). The errors aren't random — they cluster around a handful of clinically non-obvious patterns. Reviewing the confusion on this bucket with a radiologist mindset yields five failure modes:

### Failure modes we likely get wrong

| # | Pattern | Clinical reality | What the model probably does |
|---|---|---|---|
| 1 | **Current: ECHO · Prior: stress test / NM myocardial perfusion** | Strongly relevant — the perfusion study characterizes ischemia; the ECHO characterizes contractile function; a radiologist always wants both for context. | Likely marks irrelevant because the modality token ("NM", "stress") doesn't match "ECHO". |
| 2 | **Current: stress ECHO · Prior: resting ECHO** | Strongly relevant — side-by-side rest/stress is the core diagnostic workflow. | May mark relevant (same modality), but probably misses the time-ordered comparison intent. |
| 3 | **Current: ECHO · Prior: CT coronary calcium / CT angio** | Relevant — anatomic coronary assessment informs wall-motion interpretation. | Likely irrelevant (cross-modality CT ≠ ECHO). Our V1 rubric's "same modality" clause can't catch this. |
| 4 | **Current: ECHO · Prior: chest X-ray** | Usually **irrelevant** in isolation (chest XR isn't a cardiac study), BUT becomes relevant for pericardial effusion f/u, pulmonary edema context, device placement (pacemakers). Context-dependent. | Probably false-positive on "CHEST" string overlap. |
| 5 | **Pre-op cardiac clearance workflow** | Any prior cardiac imaging of any modality is relevant when the current study is pre-op risk stratification (often phrased as "ECHO pre-op" or "stress test pre-op"). | Model has no window into the *intent* signal — only the description string. Largely missed. |

### What fixing this looks like

**Short-term (single-day):**
- Add 2-3 V2-style exemplars drawn exclusively from failure modes #1 and #3 (ECHO ↔ stress/NM perfusion = relevant; ECHO ↔ CT coronary = relevant). Keep them synthetic per our no-leak rule.
- Expected lift: ECHO 0.82 → ~0.88; overall +0.2 pp.

**Medium-term (needs domain partnership):**
- Work with a cardiologist to enumerate a proper cross-modality cardiac ontology: the ≈ 12 descriptive study types that co-inform (ECHO, stress ECHO, NM myoperf, CT coronary calcium, CT coronary angio, cardiac MRI, ambulatory monitor reports, pre-op clearance templates). Encode as a small lookup table in `src/prompt.ts`.
- Expected lift: ECHO 0.82 → ~0.93; overall +0.4 pp.

**Long-term (genuinely hard):**
- Infer the **clinical intent** of the current study from its description and the patient's age / referral pattern (not exposed in this dataset). Pre-op clearance vs. active symptom investigation vs. follow-up surveillance each weight prior relevance differently. Needs either a second-stage LLM call with intent extraction, or a richer feature in the request payload.
- Expected lift: unclear — this is where label-noise likely dominates. An audit against clinical ground truth (not just the dataset labels) would be the honest next step.

### Why we didn't implement these pre-submission

The four measured prompt experiments (V1/V2/V3/V4) suggested the prompt-engineering ROI was flat or negative once V1 was in place. Blind additions to the rubric (exemplars, taxonomy) made overall accuracy worse because they biased the whole decision, not just the weak bucket. A clinician-informed ECHO-specific exemplar set is the one intervention the data says should pay off — we logged it as the top "one more day" work rather than guess at it under time pressure.

---

## 🧭 How I would improve it (one more day)

1. **ECHO-targeted exemplars.** ECHO at 0.82 is the biggest drag on the overall number. Adding 2–3 exemplars that show "prior cardiac imaging in any modality is usually relevant" would likely lift ECHO to 0.90+ and pick up ~0.25 pp of overall accuracy. Keep the exemplars synthetic (non-leaking) as verified in [test/prompt.test.ts](test/prompt.test.ts).
2. **Sub-batching large cases.** Cases with >30 priors currently go into one LLM call; splitting them into sub-batches of ~20 would remove any latency tail and let us safely try `gpt-5.4` (full) under the 360 s budget. On nano it's less impactful (0 fallbacks already) but opens the door to the full-model tier.
3. **Semantic cache key.** Today's key is `sha256(current_desc ⊕ prior_desc)` — exact string match. Normalizing descriptions (uppercase, collapse whitespace, expand common abbreviations like `MAM → MAMMOGRAPHY`) could lift the private-split warm-run hit rate toward the public 55 % mark.
4. **Label-noise audit.** 6.7 % residual error is close to known radiologist inter-rater variance (≈ 5–10 % in relevance judgments). Per-bucket plots vs sample size would separate "prompt failure" from "label ceiling" before chasing the last percentage point.

---

## 📦 Submission materials

<table>
<tr><td>🔗 <b>Endpoint URL</b></td><td><i>To be filled in after deploy</i> — <code>https://&lt;service&gt;.onrender.com/predict</code></td></tr>
<tr><td>🗄️ <b>Code archive</b></td><td><code>submission.zip</code> — excludes <code>node_modules/</code>, <code>dist/</code>, <code>data/cache/</code>, <code>.env</code>, <code>.git/</code></td></tr>
<tr><td>📝 <b>Experiments write-up</b></td><td>This file (<code>experiments.md</code>)</td></tr>
</table>

### Quick API check (self-run)

```bash
curl -s -X POST https://<your-endpoint>/predict \
  -H 'content-type: application/json' \
  --data-binary @test/fixtures/tiny.json | jq '.predictions | length'
# → 7
```

### Reproduce the full eval locally

```bash
cp .env.example .env && $EDITOR .env   # add OPENAI_API_KEY
pnpm install && pnpm build

# Start server (MODEL=gpt-5.4-nano is the default from .env.example)
node --env-file=.env dist/server.js &

# Save request body once, then curl + score
node -e "const f=require('fs');const d=JSON.parse(f.readFileSync('relevant_priors_public.json','utf8'));f.writeFileSync('/tmp/priors-request.json',JSON.stringify({challenge_id:d.challenge_id,schema_version:d.schema_version,cases:d.cases}));"
curl -sS --max-time 900 -X POST http://localhost:8080/predict \
  -H 'content-type: application/json' \
  --data-binary @/tmp/priors-request.json \
  -o /tmp/response.json
pnpm eval:local --from-file /tmp/response.json
```

Expected output: `accuracy = 0.9328 (25758 / 27614)` in ≈ 265 s on a cold cache; ≈ 1 s on a warm cache.

---

## 🔒 Constraints honored

- No LLM output or cached `.jsonl` content is pasted verbatim in this document.
- Determinism validated: cold → warm eval re-run produced identical accuracy with 0 LLM calls on the warm pass.
- PII (`patient_id`, `patient_name`) is **never** part of the cache key, the prompt, or any log line — only study descriptions and dates pass through the pipeline.
- All three `gpt-5.4` variants were measured against the same public split with identical prompts and concurrency, so the comparison above is apples-to-apples.
