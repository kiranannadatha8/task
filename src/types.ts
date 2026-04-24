import type { z } from 'zod';
import type {
  CaseSchema,
  LlmOutputSchema,
  LlmPredictionSchema,
  PredictRequestSchema,
  PredictResponseSchema,
  PredictionSchema,
  StudySchema,
} from './schemas';

export type Study = z.infer<typeof StudySchema>;
export type Case = z.infer<typeof CaseSchema>;
export type PredictRequest = z.infer<typeof PredictRequestSchema>;
export type Prediction = z.infer<typeof PredictionSchema>;
export type PredictResponse = z.infer<typeof PredictResponseSchema>;
export type LlmPrediction = z.infer<typeof LlmPredictionSchema>;
export type LlmOutput = z.infer<typeof LlmOutputSchema>;
