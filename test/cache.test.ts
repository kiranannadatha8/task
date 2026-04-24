import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCache, loadCache } from '../src/cache';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'priors-cache-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function cachePath(): string {
  return join(tmpDir, 'predictions.jsonl');
}

describe('createCache (in-memory behavior)', () => {
  it('get() returns undefined before anything is set', async () => {
    const cache = await createCache({ path: cachePath() });
    expect(cache.get('CHEST', 'CT ABD')).toBeUndefined();
  });

  it('get() returns the value that was set', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('CHEST', 'CT ABD', true);
    cache.set('MRI BRAIN', 'CT HEAD', false);
    expect(cache.get('CHEST', 'CT ABD')).toBe(true);
    expect(cache.get('MRI BRAIN', 'CT HEAD')).toBe(false);
  });

  it('keys depend on BOTH current and prior description (no cross-talk)', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('A', 'B', true);
    // Swapping the order must be a different key — (A,B) != (B,A).
    expect(cache.get('B', 'A')).toBeUndefined();
  });

  it('key is a pure function of descriptions — re-setting with the same pair is idempotent', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('CHEST', 'CT ABD', true);
    cache.set('CHEST', 'CT ABD', true);
    expect(cache.size()).toBe(1);
  });

  it('overwrites the value when the same pair is set with a different result', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('CHEST', 'CT ABD', true);
    cache.set('CHEST', 'CT ABD', false);
    expect(cache.get('CHEST', 'CT ABD')).toBe(false);
  });
});

describe('cache persistence (JSONL)', () => {
  it('flush() writes each (cd,pd,v) triple as a JSON line appended to the file', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('CHEST 2 VIEW', 'XR CHEST', true);
    cache.set('MRI BRAIN', 'CT HEAD', false);
    await cache.flush();

    const raw = readFileSync(cachePath(), 'utf8');
    const lines = raw.trim().split('\n');
    expect(lines).toHaveLength(2);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed).toEqual(
      expect.arrayContaining([
        { current_desc: 'CHEST 2 VIEW', prior_desc: 'XR CHEST', relevant: true },
        { current_desc: 'MRI BRAIN', prior_desc: 'CT HEAD', relevant: false },
      ]),
    );
  });

  it('flush() is a no-op when nothing new has been set since the last flush', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('A', 'B', true);
    await cache.flush();
    const firstSize = readFileSync(cachePath(), 'utf8').length;
    await cache.flush();
    const secondSize = readFileSync(cachePath(), 'utf8').length;
    expect(secondSize).toBe(firstSize);
  });

  it('loadCache restores entries from a previously written file', async () => {
    const first = await createCache({ path: cachePath() });
    first.set('CHEST', 'CT ABD', true);
    first.set('MRI BRAIN', 'CT HEAD', false);
    await first.flush();

    const reloaded = await loadCache({ path: cachePath() });
    expect(reloaded.get('CHEST', 'CT ABD')).toBe(true);
    expect(reloaded.get('MRI BRAIN', 'CT HEAD')).toBe(false);
    expect(reloaded.size()).toBe(2);
  });

  it('loadCache skips corrupt lines with a warn, keeping the good entries', async () => {
    const p = cachePath();
    writeFileSync(
      p,
      [
        JSON.stringify({ current_desc: 'GOOD', prior_desc: 'P', relevant: true }),
        'not json at all',
        JSON.stringify({ current_desc: 'GOOD2', prior_desc: 'P2', relevant: false }),
        JSON.stringify({ missing: 'fields' }),
        '',
      ].join('\n'),
      'utf8',
    );

    const cache = await loadCache({ path: p });
    expect(cache.get('GOOD', 'P')).toBe(true);
    expect(cache.get('GOOD2', 'P2')).toBe(false);
    expect(cache.size()).toBe(2);
  });

  it('loadCache returns empty when file is missing (fresh start)', async () => {
    const cache = await loadCache({ path: join(tmpDir, 'does-not-exist.jsonl') });
    expect(cache.size()).toBe(0);
  });

  it('keys exclude PII — same descriptions hit regardless of patient id / name / dates', async () => {
    // This test guards SPEC §10 invariant: the cache key is pure function
    // of desc-pair, nothing else. Indirectly verified: set() takes only two
    // strings; any code that later passed patient_id into it would be a type
    // error, not a silent leak.
    const cache = await createCache({ path: cachePath() });
    cache.set('CHEST 2 VIEW', 'XR CHEST', true);
    expect(cache.get('CHEST 2 VIEW', 'XR CHEST')).toBe(true);
    expect(cache.size()).toBe(1);
  });
});

describe('cache crash-safety', () => {
  it('multiple flush() calls produce a readable, parseable JSONL file', async () => {
    const cache = await createCache({ path: cachePath() });
    cache.set('A', 'B', true);
    await cache.flush();
    cache.set('C', 'D', false);
    await cache.flush();
    cache.set('E', 'F', true);
    await cache.flush();

    const lines = readFileSync(cachePath(), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      expect(() => JSON.parse(l)).not.toThrow();
    }
  });
});
