import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { PredictResponseSchema } from '../src/schemas';

// ---- CLI args ----------------------------------------------------------
// Usage:  pnpm eval:local [--url http://localhost:8080/predict] [--fixture <path>]
function arg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    const next = process.argv[idx + 1];
    if (next) return next;
  }
  return fallback;
}

const ENDPOINT = arg('url', 'http://localhost:8080/predict');
const FIXTURE = arg('fixture', 'relevant_priors_public.json');
const TIMEOUT_MS = Number(arg('timeout', '360000'));
// --from-file skips the POST and scores a previously-saved response JSON.
// Useful for re-scoring after tweaking metrics, or after capturing responses
// with curl (which handles long-held connections more reliably than fetch).
const FROM_FILE = arg('from-file', '');
// --save-to writes the raw response JSON to disk before scoring — lets us
// cheaply re-score the same run or diff two versions offline.
const SAVE_TO = arg('save-to', '');

// ---- Fixture schema (relevant_priors_public.json) ----------------------
// Local-eval-only schema; request/response contracts live in src/schemas.ts.
const TruthRowSchema = z.object({
  case_id: z.string(),
  study_id: z.string(),
  is_relevant_to_current: z.boolean(),
});
const FixtureSchema = z.object({
  challenge_id: z.string().optional(),
  schema_version: z.number().optional(),
  truth: z.array(TruthRowSchema),
  cases: z.array(
    z.object({
      case_id: z.string(),
      patient_id: z.string().optional(),
      patient_name: z.string().optional(),
      current_study: z.object({
        study_id: z.string(),
        study_description: z.string(),
        study_date: z.string(),
      }),
      prior_studies: z.array(
        z.object({
          study_id: z.string(),
          study_description: z.string(),
          study_date: z.string(),
        }),
      ),
    }),
  ),
});

type ConfusionMatrix = { tp: number; fp: number; tn: number; fn: number };

function emptyMatrix(): ConfusionMatrix {
  return { tp: 0, fp: 0, tn: 0, fn: 0 };
}

function addToMatrix(m: ConfusionMatrix, predicted: boolean, actual: boolean): void {
  if (predicted && actual) m.tp += 1;
  else if (predicted && !actual) m.fp += 1;
  else if (!predicted && !actual) m.tn += 1;
  else m.fn += 1;
}

function accuracy(m: ConfusionMatrix): number {
  const total = m.tp + m.fp + m.tn + m.fn;
  return total === 0 ? 0 : (m.tp + m.tn) / total;
}

// Cheap modality token — first word of the current description, uppercased.
// Good enough for a per-bucket accuracy breakdown without a full taxonomy.
function modalityOf(desc: string): string {
  const first = desc.trim().split(/\s+/)[0] ?? 'UNKNOWN';
  return first.toUpperCase();
}

async function main(): Promise<void> {
  const raw = readFileSync(FIXTURE, 'utf8');
  const fixture = FixtureSchema.parse(JSON.parse(raw));

  const cases = fixture.cases;
  const truthIndex = new Map<string, boolean>();
  for (const t of fixture.truth) {
    truthIndex.set(`${t.case_id}::${t.study_id}`, t.is_relevant_to_current);
  }

  const requestBody = {
    challenge_id: fixture.challenge_id,
    schema_version: fixture.schema_version,
    cases,
  };

  let duration_ms = 0;
  let json: unknown;

  if (FROM_FILE) {
    process.stderr.write(`→ scoring from file: ${FROM_FILE}\n`);
    json = JSON.parse(readFileSync(FROM_FILE, 'utf8'));
  } else {
    process.stderr.write(
      `→ POST ${ENDPOINT}  (cases=${cases.length}, truth=${fixture.truth.length})\n`,
    );

    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`✗ request failed: ${msg}\n`);
      process.exit(2);
    } finally {
      clearTimeout(timer);
    }

    duration_ms = Math.round(performance.now() - started);
    if (!res.ok) {
      const text = await res.text();
      process.stderr.write(`✗ ${res.status} ${res.statusText}: ${text.slice(0, 500)}\n`);
      process.exit(2);
    }

    json = await res.json();
    if (SAVE_TO) {
      writeFileSync(SAVE_TO, JSON.stringify(json));
      process.stderr.write(`✓ saved response to ${SAVE_TO}\n`);
    }
  }
  const parsed = PredictResponseSchema.safeParse(json);
  if (!parsed.success) {
    process.stderr.write(`✗ response schema invalid: ${parsed.error.message}\n`);
    process.exit(2);
  }

  const predIndex = new Map<string, boolean>();
  for (const p of parsed.data.predictions) {
    predIndex.set(`${p.case_id}::${p.study_id}`, p.predicted_is_relevant);
  }

  // Challenge spec (rule #5): "If you skip an examination, that missing
  // prediction counts as incorrect." We attribute a missing row to the error
  // bin OPPOSITE the truth (truth=true → FN, truth=false → FP) so the
  // confusion matrix stays coherent AND the denominator includes it.
  //
  // This differs from a prior version of this harness that `continue`d past
  // missing rows, silently inflating accuracy. Our server has an invariant
  // that guarantees complete responses, but the scoring harness must still
  // honor the challenge's contract even if a future regression reintroduces
  // dropped rows.
  const overall = emptyMatrix();
  const byModality = new Map<string, ConfusionMatrix>();
  const caseModality = new Map<string, string>();
  for (const c of cases) caseModality.set(c.case_id, modalityOf(c.current_study.study_description));

  let missing = 0;
  for (const t of fixture.truth) {
    const key = `${t.case_id}::${t.study_id}`;
    const predicted = predIndex.get(key);
    // A missing prediction counts as incorrect: pretend the server answered
    // the OPPOSITE of truth so it lands in FN or FP accordingly.
    const effective = predicted ?? !t.is_relevant_to_current;
    if (predicted === undefined) missing += 1;

    addToMatrix(overall, effective, t.is_relevant_to_current);
    const mod = caseModality.get(t.case_id) ?? 'UNKNOWN';
    let m = byModality.get(mod);
    if (!m) {
      m = emptyMatrix();
      byModality.set(mod, m);
    }
    addToMatrix(m, effective, t.is_relevant_to_current);
  }

  const acc = accuracy(overall);
  const correct = overall.tp + overall.tn;
  const total = overall.tp + overall.fp + overall.tn + overall.fn;

  process.stdout.write(`\n===== Local eval =====\n`);
  process.stdout.write(`endpoint      : ${ENDPOINT}\n`);
  process.stdout.write(`fixture       : ${FIXTURE}\n`);
  process.stdout.write(`cases         : ${cases.length}\n`);
  process.stdout.write(`priors judged : ${total}\n`);
  if (missing > 0) process.stdout.write(`missing preds : ${missing} (counted as incorrect per challenge rule #5)\n`);
  process.stdout.write(`duration_ms   : ${duration_ms}\n`);
  process.stdout.write(`\naccuracy = ${acc.toFixed(4)} (${correct} / ${total})\n`);
  process.stdout.write(`confusion: TP=${overall.tp}  FP=${overall.fp}  TN=${overall.tn}  FN=${overall.fn}\n`);

  const byMod = [...byModality.entries()]
    .map(([k, m]) => ({ modality: k, n: m.tp + m.fp + m.tn + m.fn, acc: accuracy(m) }))
    .sort((a, b) => b.n - a.n)
    .slice(0, 10);

  process.stdout.write(`\nper-current-modality (top 10 by volume):\n`);
  for (const row of byMod) {
    process.stdout.write(`  ${row.modality.padEnd(12)} n=${String(row.n).padStart(5)}  acc=${row.acc.toFixed(4)}\n`);
  }
  process.stdout.write(`\n`);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`✗ eval failed: ${msg}\n`);
  process.exit(1);
});
