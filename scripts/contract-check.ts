// Contract smoke-test: POST test/fixtures/tiny.json to a running endpoint
// and verify the response honors every rule in the challenge brief —
//   1. One prediction row per (case_id, study_id) in the request
//   2. Every request (case_id, study_id) pair is represented (no skips)
//   3. predicted_is_relevant is strictly boolean (no null / string / number)
//   4. The response parses against PredictResponseSchema
//
// Exits 0 on pass; prints the first violating row and exits non-zero on fail.
//
// Usage:
//   pnpm test:contract                              # defaults to localhost:8080
//   pnpm test:contract -- --url https://...         # remote endpoint
//   pnpm test:contract -- --fixture path/to.json    # alternate fixture
import { readFileSync } from 'node:fs';
import { PredictResponseSchema, PredictRequestSchema } from '../src/schemas';

function arg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    const next = process.argv[idx + 1];
    if (next) return next;
  }
  return fallback;
}

const ENDPOINT = arg('url', 'http://localhost:8080/predict');
const FIXTURE = arg('fixture', 'test/fixtures/tiny.json');
const TIMEOUT_MS = Number(arg('timeout', '60000'));

function fail(reason: string): never {
  process.stderr.write(`✗ contract violation: ${reason}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const fixtureRaw = readFileSync(FIXTURE, 'utf8');
  const requestParsed = PredictRequestSchema.safeParse(JSON.parse(fixtureRaw));
  if (!requestParsed.success) {
    fail(`fixture ${FIXTURE} does not satisfy PredictRequestSchema — aborting`);
  }
  const request = requestParsed.data;

  const expectedPairs = new Set<string>();
  for (const c of request.cases) {
    for (const p of c.prior_studies) expectedPairs.add(`${c.case_id}::${p.study_id}`);
  }
  const expectedCount = expectedPairs.size;

  process.stderr.write(`→ POST ${ENDPOINT}  (fixture=${FIXTURE}, expected ${expectedCount} predictions)\n`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    fail(`request failed: ${msg}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const text = await res.text();
    fail(`${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
  }

  const body: unknown = await res.json();
  const parsed = PredictResponseSchema.safeParse(body);
  if (!parsed.success) {
    fail(`response does not parse as PredictResponseSchema:\n${parsed.error.message}`);
  }

  const { predictions } = parsed.data;

  // Rule 1 + 2 + 5: exactly one row per expected pair, no extras, no skips.
  if (predictions.length !== expectedCount) {
    fail(
      `predictions.length=${predictions.length} but expected ${expectedCount} ` +
        `(one per request prior; missing rows count as incorrect per challenge rule #5)`,
    );
  }

  const actualPairs = new Set<string>();
  for (const p of predictions) {
    const key = `${p.case_id}::${p.study_id}`;
    if (actualPairs.has(key)) {
      fail(`duplicate prediction row for (${p.case_id}, ${p.study_id}) — must be unique`);
    }
    actualPairs.add(key);
  }
  for (const want of expectedPairs) {
    if (!actualPairs.has(want)) {
      fail(`missing prediction for ${want}`);
    }
  }
  for (const got of actualPairs) {
    if (!expectedPairs.has(got)) {
      fail(`extraneous prediction for ${got} — not in the request`);
    }
  }

  // Rule 3: predicted_is_relevant is strictly boolean. Zod's safeParse already
  // enforces this, but surface it clearly if a later schema relaxation breaks it.
  for (const p of predictions) {
    if (typeof p.predicted_is_relevant !== 'boolean') {
      fail(
        `predicted_is_relevant for (${p.case_id}, ${p.study_id}) is ` +
          `${typeof p.predicted_is_relevant} — must be boolean`,
      );
    }
  }

  process.stdout.write(
    `✓ contract OK — ${predictions.length} rows, all (case_id, study_id) pairs present, all booleans\n`,
  );
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`✗ contract-check crashed: ${msg}\n`);
  process.exit(2);
});
