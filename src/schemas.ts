import { z } from 'zod';

// A single imaging study — either the current one or a prior.
export const StudySchema = z.object({
  study_id: z.string().min(1),
  study_description: z.string(),
  study_date: z.string(),
});

// One patient case: the current examination plus every prior we must score.
// patient_id / patient_name are accepted but deliberately not used at inference
// (PII isolation + cache key stability — see SPEC §10).
export const CaseSchema = z.object({
  case_id: z.string().min(1),
  patient_id: z.string().optional(),
  patient_name: z.string().optional(),
  current_study: StudySchema,
  prior_studies: z.array(StudySchema),
});

// Inbound request to /predict. Metadata fields are optional and ignored;
// only `cases` is load-bearing.
export const PredictRequestSchema = z.object({
  challenge_id: z.string().optional(),
  schema_version: z.number().optional(),
  generated_at: z.string().optional(),
  cases: z.array(CaseSchema).min(1),
});

// One element of the response contract.
export const PredictionSchema = z.object({
  case_id: z.string(),
  study_id: z.string(),
  predicted_is_relevant: z.boolean(),
});

// The /predict response body.
export const PredictResponseSchema = z.object({
  predictions: z.array(PredictionSchema),
});

// What we require the LLM to emit (JSON-mode output). Kept narrow so malformed
// responses fail fast and trigger the fallback path in predict.ts.
// `reason` is optional and only populated by V4+ (per-prior CoT); predict.ts
// ignores it to keep the downstream response contract untouched.
export const LlmPredictionSchema = z.object({
  study_id: z.string(),
  reason: z.string().optional(),
  relevant: z.boolean(),
});

// `thoughts` is the top-level CoT scratchpad introduced in V4. Making it
// optional keeps V1/V2/V3 responses valid and lets us flip versions without
// a schema migration.
export const LlmOutputSchema = z.object({
  thoughts: z.string().optional(),
  predictions: z.array(LlmPredictionSchema),
});
