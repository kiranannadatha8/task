import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EXEMPLAR_STUDY_IDS,
  buildSystemPrompt,
  buildSystemPromptV1,
  buildSystemPromptV2,
  buildSystemPromptV3,
  buildSystemPromptV4,
  buildUserPrompt,
} from '../src/prompt';
import type { Study } from '../src/types';

const CURRENT: Study = {
  study_id: 'C',
  study_description: 'CHEST 2 VIEW FRONTAL & LATRL',
  study_date: '2026-04-01',
};

const PRIORS: Study[] = [
  { study_id: 'z-last', study_description: 'XR Chest 1V', study_date: '2025-10-14' },
  { study_id: 'a-first', study_description: 'CT ABD/PEL WITH CNTRST', study_date: '2024-06-03' },
  { study_id: 'm-mid', study_description: 'MAMMOGRAPHY SCREENING BILATERAL', study_date: '2025-04-01' },
];

describe('buildSystemPrompt (shared rubric contract across versions)', () => {
  it.each([
    ['v1', buildSystemPromptV1],
    ['v2', buildSystemPromptV2],
    ['v3', buildSystemPromptV3],
    ['v4', buildSystemPromptV4],
  ] as const)('%s includes the rubric signals and the strict JSON contract', (_name, build) => {
    const s = build();
    expect(s).toMatch(/same body region/i);
    expect(s).toMatch(/same or related modality/i);
    expect(s).toMatch(/directly informs interpretation/i);
    expect(s).toMatch(/STRICT JSON/);
    expect(s).toMatch(/"predictions"/);
  });
});

describe('buildUserPrompt', () => {
  it('sorts priors by study_id to guarantee determinism', () => {
    const out = buildUserPrompt(CURRENT, PRIORS);
    const firstIdIndex = out.indexOf('id=a-first');
    const secondIdIndex = out.indexOf('id=m-mid');
    const thirdIdIndex = out.indexOf('id=z-last');
    expect(firstIdIndex).toBeGreaterThan(0);
    expect(secondIdIndex).toBeGreaterThan(firstIdIndex);
    expect(thirdIdIndex).toBeGreaterThan(secondIdIndex);
  });

  it('emits one numbered line per prior with id / desc / date', () => {
    const out = buildUserPrompt(CURRENT, PRIORS);
    expect(out).toContain('[1] id=a-first');
    expect(out).toContain('[2] id=m-mid');
    expect(out).toContain('[3] id=z-last');
    expect(out).toContain('desc="CT ABD/PEL WITH CNTRST"');
    expect(out).toContain('date="2025-04-01"');
  });

  it('carries the current study description and date in the header', () => {
    const out = buildUserPrompt(CURRENT, PRIORS);
    expect(out).toMatch(/Current: desc="CHEST 2 VIEW FRONTAL & LATRL" date="2026-04-01"/);
  });

  it('ends with a reminder of the required JSON shape', () => {
    const out = buildUserPrompt(CURRENT, PRIORS);
    expect(out.trim().endsWith('{"predictions":[{"study_id":"<id>","relevant":true|false}, ...]}')).toBe(true);
  });

  it('is stable for the same input (snapshot)', () => {
    expect(buildUserPrompt(CURRENT, PRIORS)).toMatchSnapshot();
  });
});

describe('buildSystemPromptV1 (zero-shot baseline)', () => {
  it('equals the version returned by "v1" selector', () => {
    expect(buildSystemPromptV1()).toBe(buildSystemPrompt('v1'));
  });
  it('is stable across calls (snapshot)', () => {
    expect(buildSystemPromptV1()).toMatchSnapshot();
  });
});

describe('buildSystemPromptV2 (few-shot exemplars)', () => {
  it('contains all V1 rubric signals (V2 is additive, not a replacement)', () => {
    const s = buildSystemPromptV2();
    expect(s).toMatch(/same body region/i);
    expect(s).toMatch(/same or related modality/i);
    expect(s).toMatch(/directly informs interpretation/i);
    expect(s).toMatch(/STRICT JSON/);
  });

  it('includes exactly four labeled exemplars (2 positive, 2 negative)', () => {
    const s = buildSystemPromptV2();
    const positives = (s.match(/relevant=true/g) ?? []).length;
    const negatives = (s.match(/relevant=false/g) ?? []).length;
    expect(positives).toBe(2);
    expect(negatives).toBe(2);
  });

  it('uses synthetic exemplar study_ids (not any real id from the public split)', () => {
    // This is a dev-time eval-leak guard — when the public fixture is missing
    // (e.g. in a shipped submission.zip that deliberately omits the 7.4 MB
    // labeled file), skip rather than fail. The guard still catches leaks in
    // the dev environment where the fixture is present.
    let truth: { truth: Array<{ study_id: string }> };
    try {
      truth = JSON.parse(readFileSync('relevant_priors_public.json', 'utf8'));
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ENOENT') {
        // Fixture absent in the submission zip — test is not applicable here.
        return;
      }
      throw err;
    }
    const realIds = new Set(truth.truth.map((t) => t.study_id));
    for (const id of EXEMPLAR_STUDY_IDS) {
      expect(realIds.has(id)).toBe(false);
    }
  });

  it('equals the version returned by "v2" selector', () => {
    expect(buildSystemPromptV2()).toBe(buildSystemPrompt('v2'));
  });

  it('is stable across calls (snapshot)', () => {
    expect(buildSystemPromptV2()).toMatchSnapshot();
  });
});

describe('buildSystemPromptV3 (explicit body-region taxonomy)', () => {
  it('includes a body-region taxonomy with the major buckets', () => {
    const s = buildSystemPromptV3();
    // The specific buckets live in the prompt; the test asserts the backbone
    // without pinning casing so gentle rewrites don't break the snapshot twice.
    expect(s.toUpperCase()).toMatch(/CHEST/);
    expect(s.toUpperCase()).toMatch(/ABDOMEN/);
    expect(s.toUpperCase()).toMatch(/HEAD|BRAIN/);
    expect(s.toUpperCase()).toMatch(/BREAST/);
    expect(s.toUpperCase()).toMatch(/MSK|EXTREMIT/);
    expect(s.toUpperCase()).toMatch(/CARDIAC|HEART/);
    expect(s.toUpperCase()).toMatch(/SPINE/);
  });

  it('adds a taxonomy block under 300 tokens on top of V2 (~1200 chars cap)', () => {
    // GPT-4 tokenization ≈ 4 chars / token. The plan's <300 token rule targets
    // the NEW rubric block only — V1+V2 content stays amortized by OpenAI's
    // auto-cached prefix, so only the V3-specific delta costs per call.
    const delta = buildSystemPromptV3().length - buildSystemPromptV2().length;
    expect(delta).toBeLessThan(1200);
  });

  it('equals the version returned by "v3" selector', () => {
    expect(buildSystemPromptV3()).toBe(buildSystemPrompt('v3'));
  });

  it('is stable across calls (snapshot)', () => {
    expect(buildSystemPromptV3()).toMatchSnapshot();
  });
});

describe('buildSystemPrompt (default selector)', () => {
  it('defaults to V1 — the measured winner (see experiments.md)', () => {
    expect(buildSystemPrompt()).toBe(buildSystemPromptV1());
  });

  it('falls back to V1 if an unknown version is requested', () => {
    // Keeps prod safe if PROMPT_VERSION is set to a typo — misconfigured env
    // degrades to the winner, not to a regressed variant.
    // @ts-expect-error — deliberate invalid input
    expect(buildSystemPrompt('nonsense')).toBe(buildSystemPromptV1());
  });
});

describe('buildSystemPromptV4 (chain-of-thought)', () => {
  it('carries the V1 rubric signals', () => {
    const s = buildSystemPromptV4();
    expect(s).toMatch(/same body region/i);
    expect(s).toMatch(/same or related modality/i);
    expect(s).toMatch(/directly informs interpretation/i);
  });

  it('asks for a "thoughts" scratchpad before predictions', () => {
    const s = buildSystemPromptV4();
    expect(s).toMatch(/"thoughts"/);
    expect(s).toMatch(/before committing/i);
    // Ordering contract: "thoughts" must appear before "predictions" in the
    // example JSON shape so the model emits reasoning first.
    const thoughtsIdx = s.indexOf('"thoughts"');
    const predictionsIdx = s.indexOf('"predictions"');
    expect(thoughtsIdx).toBeGreaterThan(-1);
    expect(predictionsIdx).toBeGreaterThan(thoughtsIdx);
  });

  it('does NOT inherit V2 exemplars or V3 taxonomy (isolated experiment)', () => {
    const s = buildSystemPromptV4();
    expect(s).not.toMatch(/Examples \(for calibration/i);
    expect(s).not.toMatch(/Body regions \(group priors/i);
  });

  it('equals the version returned by "v4" selector', () => {
    expect(buildSystemPromptV4()).toBe(buildSystemPrompt('v4'));
  });

  it('is stable across calls (snapshot)', () => {
    expect(buildSystemPromptV4()).toMatchSnapshot();
  });
});
