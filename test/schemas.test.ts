import { describe, expect, it } from 'vitest';
import {
  CaseSchema,
  LlmOutputSchema,
  PredictRequestSchema,
  PredictResponseSchema,
  StudySchema,
} from '../src/schemas';

// Sample mirrored from SPEC §5 — the canonical contract.
const SAMPLE_REQUEST = {
  challenge_id: 'relevant-priors-v1',
  schema_version: 1,
  generated_at: '2026-04-16T12:00:00.000Z',
  cases: [
    {
      case_id: '1001016',
      patient_id: '606707',
      patient_name: 'Andrews, Micheal',
      current_study: {
        study_id: '3100042',
        study_description: 'MRI BRAIN STROKE LIMITED WITHOUT CONTRAST',
        study_date: '2026-03-08',
      },
      prior_studies: [
        {
          study_id: '2453245',
          study_description: 'CT HEAD WITHOUT CNTRST',
          study_date: '2025-09-04',
        },
      ],
    },
  ],
};

describe('StudySchema', () => {
  it('parses a valid study', () => {
    const result = StudySchema.safeParse({
      study_id: '1',
      study_description: 'XR CHEST',
      study_date: '2026-01-01',
    });
    expect(result.success).toBe(true);
  });

  it('rejects empty study_id', () => {
    const result = StudySchema.safeParse({
      study_id: '',
      study_description: 'XR CHEST',
      study_date: '2026-01-01',
    });
    expect(result.success).toBe(false);
  });

  it('rejects missing study_description', () => {
    const result = StudySchema.safeParse({
      study_id: '1',
      study_date: '2026-01-01',
    });
    expect(result.success).toBe(false);
  });

  it('rejects numeric study_id (strict string contract)', () => {
    const result = StudySchema.safeParse({
      study_id: 42,
      study_description: 'XR CHEST',
      study_date: '2026-01-01',
    });
    expect(result.success).toBe(false);
  });
});

describe('CaseSchema', () => {
  it('parses a case with optional PII fields present', () => {
    const result = CaseSchema.safeParse(SAMPLE_REQUEST.cases[0]);
    expect(result.success).toBe(true);
  });

  it('parses a case without patient_id / patient_name (PII optional)', () => {
    const sample = SAMPLE_REQUEST.cases[0];
    if (!sample) throw new Error('fixture missing case');
    const { patient_id: _pid, patient_name: _pname, ...rest } = sample;
    const result = CaseSchema.safeParse(rest);
    expect(result.success).toBe(true);
  });

  it('accepts an empty prior_studies array (valid edge case)', () => {
    const sample = SAMPLE_REQUEST.cases[0];
    if (!sample) throw new Error('fixture missing case');
    const result = CaseSchema.safeParse({ ...sample, prior_studies: [] });
    expect(result.success).toBe(true);
  });

  it('rejects a case without current_study', () => {
    const sample = SAMPLE_REQUEST.cases[0];
    if (!sample) throw new Error('fixture missing case');
    const { current_study: _cs, ...rest } = sample;
    const result = CaseSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });
});

describe('PredictRequestSchema', () => {
  it('parses the SPEC §5 sample', () => {
    const result = PredictRequestSchema.safeParse(SAMPLE_REQUEST);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cases).toHaveLength(1);
      expect(result.data.cases[0]?.prior_studies).toHaveLength(1);
    }
  });

  it('parses a minimal request (metadata fields omitted)', () => {
    const result = PredictRequestSchema.safeParse({ cases: SAMPLE_REQUEST.cases });
    expect(result.success).toBe(true);
  });

  it('rejects an empty cases array', () => {
    const result = PredictRequestSchema.safeParse({ cases: [] });
    expect(result.success).toBe(false);
  });

  it('rejects missing cases entirely', () => {
    const result = PredictRequestSchema.safeParse({ challenge_id: 'x' });
    expect(result.success).toBe(false);
  });
});

describe('PredictResponseSchema', () => {
  it('parses a valid response', () => {
    const result = PredictResponseSchema.safeParse({
      predictions: [
        { case_id: '1', study_id: 'a', predicted_is_relevant: true },
        { case_id: '1', study_id: 'b', predicted_is_relevant: false },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('rejects a prediction with missing predicted_is_relevant', () => {
    const result = PredictResponseSchema.safeParse({
      predictions: [{ case_id: '1', study_id: 'a' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects a prediction with string boolean (strict type contract)', () => {
    const result = PredictResponseSchema.safeParse({
      predictions: [{ case_id: '1', study_id: 'a', predicted_is_relevant: 'true' }],
    });
    expect(result.success).toBe(false);
  });
});

describe('LlmOutputSchema', () => {
  it('parses the expected LLM JSON', () => {
    const result = LlmOutputSchema.safeParse({
      predictions: [
        { study_id: 'a', relevant: true },
        { study_id: 'b', relevant: false },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('rejects predictions missing `relevant`', () => {
    const result = LlmOutputSchema.safeParse({
      predictions: [{ study_id: 'a' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects string "true"/"false" (fallback must trigger on malformed LLM output)', () => {
    const result = LlmOutputSchema.safeParse({
      predictions: [{ study_id: 'a', relevant: 'true' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects top-level shape missing predictions array', () => {
    const result = LlmOutputSchema.safeParse({ relevant: true });
    expect(result.success).toBe(false);
  });
});
