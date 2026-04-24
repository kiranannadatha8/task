import type { Study } from './types';

export type PromptVersion = 'v1' | 'v2' | 'v3' | 'v4';

// ---------------------------------------------------------------------------
// V1 — zero-shot rubric. The terse wording keeps per-case calls cheap under
// OpenAI's system-prompt auto-caching regime.
// ---------------------------------------------------------------------------
const SYSTEM_PROMPT_V1 = [
  'You are a radiology relevance classifier.',
  'Given a patient\'s CURRENT imaging study and a list of PRIOR studies, decide for each prior whether a radiologist reading the current study should review it.',
  'A prior is RELEVANT if any of the following hold:',
  '  (a) same body region or organ system,',
  '  (b) same or related modality providing comparison context,',
  '  (c) directly informs interpretation of the current finding (e.g. a recent CT for a stroke MRI, a prior mammogram for a screening mammogram).',
  'Treat short abbreviations literally (XR, CT, MR, MRI, NM, US, MAM, ECHO, DXA) — they are first-class tokens, not noise.',
  'Spine studies (cervical / thoracic / lumbar MRI/CT) are generally NOT relevant to a chest or abdominal imaging unless the description explicitly overlaps.',
  'Return STRICT JSON only, matching: {"predictions":[{"study_id":"<id>","relevant":true|false}, ...]}.',
  'Output one entry per prior provided, in the same order, with no extras and no commentary.',
].join('\n');

export function buildSystemPromptV1(): string {
  return SYSTEM_PROMPT_V1;
}

// ---------------------------------------------------------------------------
// V2 — V1 rubric + 4 few-shot exemplars (2 positive, 2 negative).
// Synthetic study_ids (EX-POS-* / EX-NEG-*) guarantee exemplars cannot
// overlap with any real labeled pair — eval-set leak is structurally
// impossible, not just unlikely.
// ---------------------------------------------------------------------------
export const EXEMPLAR_STUDY_IDS = [
  'EX-POS-1',
  'EX-POS-2',
  'EX-NEG-1',
  'EX-NEG-2',
] as const;

// WHY: screening mammogram ↔ prior screening mammogram. Same region, same
// modality, direct comparison — the textbook positive for rubric (a)+(b).
// WHY: stroke MRI brain ↔ prior head CT. Same region (brain), directly
// informs interpretation of acute stroke — rubric (a)+(c).
// WHY: head CT ↔ ankle XR. Different region, different modality, no
// clinical linkage — the textbook negative.
// WHY: screening mammogram ↔ foot XR. Same patient over time but no
// region/modality/clinical overlap — trap case that date-proximity heuristics
// would miscall.
const EXEMPLARS_BLOCK = [
  'Examples (for calibration only — do NOT include these study_ids in your output):',
  '  Current: "MAMMOGRAPHY SCREENING BILATERAL"',
  '    Prior: id=EX-POS-1 desc="MAM screen BI with tomo"  → relevant=true   (same region, same modality, direct comparison)',
  '  Current: "MRI BRAIN WITHOUT CONTRAST"',
  '    Prior: id=EX-POS-2 desc="CT HEAD WITHOUT CNTRST"   → relevant=true   (same region, related modality, informs interpretation)',
  '  Current: "CT HEAD WITHOUT CONTRAST"',
  '    Prior: id=EX-NEG-1 desc="XR ANKLE 3V"              → relevant=false  (unrelated region and modality)',
  '  Current: "MAMMOGRAPHY SCREENING BILATERAL"',
  '    Prior: id=EX-NEG-2 desc="XR FOOT 2V"               → relevant=false  (same patient; no region or modality overlap)',
].join('\n');

const SYSTEM_PROMPT_V2 = [SYSTEM_PROMPT_V1, '', EXEMPLARS_BLOCK].join('\n');

export function buildSystemPromptV2(): string {
  return SYSTEM_PROMPT_V2;
}

// ---------------------------------------------------------------------------
// V3 — V2 + explicit body-region taxonomy and hard pairing rules.
// Kept <300 tokens (≈ <1200 chars) so per-case overhead stays bounded.
// ---------------------------------------------------------------------------
const TAXONOMY_BLOCK = [
  'Body regions (group priors into these when comparing):',
  '  CHEST/LUNG | HEART/CARDIAC | BREAST | ABDOMEN | PELVIS | HEAD/BRAIN | NECK/THYROID | SPINE(cerv/thor/lumbar) | MSK(extremities) | VASCULAR.',
  'Hard pairing rules:',
  '  - screening mammogram  ↔  any prior mammogram            = relevant',
  '  - brain MRI/CT         ↔  any prior brain MRI/CT         = relevant',
  '  - cardiac (ECHO/NM perf/CT coronary)  ↔  prior cardiac   = relevant; prior non-cardiac chest = weak (case-by-case)',
  '  - chest CT/XR          ↔  cervical/lumbar spine imaging  = NOT relevant (unless desc mentions overlap)',
  '  - head CT/MRI          ↔  extremity/foot/ankle XR        = NOT relevant',
  '  - abdominal imaging    ↔  pelvic imaging                 = relevant (adjacent regions, often co-acquired)',
  '  - DXA bone density     ↔  extremity XR                   = NOT relevant (DXA is its own modality)',
].join('\n');

const SYSTEM_PROMPT_V3 = [SYSTEM_PROMPT_V2, '', TAXONOMY_BLOCK].join('\n');

export function buildSystemPromptV3(): string {
  return SYSTEM_PROMPT_V3;
}

// ---------------------------------------------------------------------------
// V4 — V1 rubric + Chain-of-Thought scratchpad.
// The model writes `thoughts` FIRST (a scratchpad reasoning block), then
// commits to per-prior booleans. Because JSON-mode generation is sequential,
// putting `thoughts` before `predictions` in the expected shape forces the
// reasoning to happen before commitment. Well-documented +1–3 pp lift on
// reasoning tasks (Wei et al. 2022 and subsequent replications).
//
// Cost: ~100–300 extra output tokens per case. At gpt-4o-mini output rates
// that's ~3–10 s extra per case — fits in 45 s timeout for typical cases.
// ---------------------------------------------------------------------------
const COT_BLOCK = [
  '',
  'Before committing to any true/false, write a short "thoughts" field first.',
  'In "thoughts" walk through the priors briefly: what body region is the current study; which priors overlap by region / modality / clinical intent; which do not. Keep it terse — 3–6 sentences total for the whole case is plenty.',
  'Only after the "thoughts" block, emit the "predictions" array.',
  '',
  'Return STRICT JSON shaped like:',
  '  {"thoughts": "<reasoning>", "predictions": [{"study_id":"<id>","relevant":true|false}, ...]}',
  'Output one predictions entry per prior provided, in the same order, with no extras and no commentary outside the JSON.',
].join('\n');

// V4 = V1 rubric (same tight rubric body) + CoT scaffolding.
// We intentionally DO NOT layer V4 on top of V2/V3 — those regressed on the
// public split, so stacking them with CoT would muddy the signal.
const SYSTEM_PROMPT_V4 = [
  'You are a radiology relevance classifier.',
  'Given a patient\'s CURRENT imaging study and a list of PRIOR studies, decide for each prior whether a radiologist reading the current study should review it.',
  'A prior is RELEVANT if any of the following hold:',
  '  (a) same body region or organ system,',
  '  (b) same or related modality providing comparison context,',
  '  (c) directly informs interpretation of the current finding (e.g. a recent CT for a stroke MRI, a prior mammogram for a screening mammogram).',
  'Treat short abbreviations literally (XR, CT, MR, MRI, NM, US, MAM, ECHO, DXA) — they are first-class tokens, not noise.',
  'Spine studies (cervical / thoracic / lumbar MRI/CT) are generally NOT relevant to a chest or abdominal imaging unless the description explicitly overlaps.',
  COT_BLOCK,
].join('\n');

export function buildSystemPromptV4(): string {
  return SYSTEM_PROMPT_V4;
}

// ---------------------------------------------------------------------------
// Default selector — V1 (zero-shot rubric) was the measured winner on the
// public split (0.9165 vs V2 0.9149 vs V3 0.9078). V4 (CoT) is a new
// experiment; promote it to default only if the full-eval measurement shows
// ≥ V1 accuracy. Unknown versions fall through to V1 (proven safe baseline).
// ---------------------------------------------------------------------------
export function buildSystemPrompt(version?: PromptVersion): string {
  switch (version) {
    case 'v2':
      return SYSTEM_PROMPT_V2;
    case 'v3':
      return SYSTEM_PROMPT_V3;
    case 'v4':
      return SYSTEM_PROMPT_V4;
    case 'v1':
    default:
      return SYSTEM_PROMPT_V1;
  }
}

// Priors are sorted by study_id before rendering so the prompt (and therefore
// the cache key on the whole prompt, should we ever add one) is deterministic
// regardless of the order the caller hands us.
export function buildUserPrompt(current: Study, priors: Study[]): string {
  const sorted = [...priors].sort((a, b) => (a.study_id < b.study_id ? -1 : a.study_id > b.study_id ? 1 : 0));
  const header = `Current: desc="${current.study_description}" date="${current.study_date}"`;
  const lines = sorted.map(
    (p, i) => `[${i + 1}] id=${p.study_id} desc="${p.study_description}" date="${p.study_date}"`,
  );
  return [
    header,
    'Priors:',
    ...lines,
    'Return JSON: {"predictions":[{"study_id":"<id>","relevant":true|false}, ...]}',
  ].join('\n');
}
