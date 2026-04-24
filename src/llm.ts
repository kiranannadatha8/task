import OpenAI from 'openai';
import { LlmOutputSchema } from './schemas';
import type { LlmPrediction, Study } from './types';
import { buildSystemPrompt, buildUserPrompt, type PromptVersion } from './prompt';

// Structural type for the only OpenAI surface llm.ts uses. Declaring our own
// interface (instead of `Pick<OpenAI, 'chat'>`) keeps the test fake trivial
// and isolates us from private fields OpenAI's class type carries.
export type ChatCompletionCreateParams = {
  model: string;
  temperature: number;
  seed: number;
  response_format: { type: 'json_object' };
  messages: Array<{ role: 'system' | 'user'; content: string }>;
};

export type ChatCompletion = {
  choices: Array<{ message: { content: string | null } }>;
};

export type ChatClient = {
  chat: {
    completions: {
      create(params: ChatCompletionCreateParams): Promise<ChatCompletion>;
    };
  };
};

export type LlmClient = {
  classifyCase(current: Study, priors: Study[]): Promise<LlmPrediction[]>;
};

export type LlmConfig = {
  // Injected for testability. In production this is `new OpenAI(...)`.
  openai: ChatClient;
  model: string;
  timeoutMs?: number;
  // Which system-prompt version to send. Default 'v3' (latest). A/B
  // experiments flip this via PROMPT_VERSION env without touching src/.
  promptVersion?: PromptVersion;
};

// 45 s — matches the SPEC budget. A tuning attempt at 25 s produced 11×
// more fallbacks (432 → 4752) because cases with many priors (50+) take
// 20–30 s of pure generation time; cutting them off mid-response did not
// help throughput. Override via LLM_TIMEOUT_MS env if OpenAI latency
// regresses, but the value came from measured data — don't lower blindly.
const DEFAULT_TIMEOUT_MS = 45_000;

export function envTimeoutMs(): number | undefined {
  const raw = process.env.LLM_TIMEOUT_MS;
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

// A failure is retryable if (a) it never got a well-formed response from the
// model (parse / schema) or (b) the transport signalled transient server
// trouble (5xx / aborted / network). 4xx is the caller's fault and retrying
// it just wastes budget.
function isTransient(err: unknown): boolean {
  if (err instanceof MalformedLlmOutputError) return true;
  if (err instanceof LlmTimeoutError) return true;
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status >= 500;
    // Network / abort / unknown — treat as transient; one retry is cheap.
    return true;
  }
  return false;
}

export class MalformedLlmOutputError extends Error {
  constructor(reason: string) {
    super(`LLM output malformed: ${reason}`);
    this.name = 'MalformedLlmOutputError';
  }
}

export class LlmTimeoutError extends Error {
  constructor() {
    super('LLM call timed out');
    this.name = 'LlmTimeoutError';
  }
}

// Small jitter (0–150 ms) so concurrent failing cases don't all retry in lockstep.
async function jitter(): Promise<void> {
  const ms = Math.floor(Math.random() * 150);
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new LlmTimeoutError()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createLlmClient(config: LlmConfig): LlmClient {
  const timeoutMs = config.timeoutMs ?? envTimeoutMs() ?? DEFAULT_TIMEOUT_MS;
  const systemPrompt = buildSystemPrompt(config.promptVersion);

  async function callOnce(current: Study, priors: Study[]): Promise<LlmPrediction[]> {
    const completion = await withTimeout(
      config.openai.chat.completions.create({
        model: config.model,
        temperature: 0,
        seed: 7,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: buildUserPrompt(current, priors) },
        ],
      }),
      timeoutMs,
    );

    const content = completion.choices[0]?.message?.content ?? '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new MalformedLlmOutputError('not JSON');
    }
    const result = LlmOutputSchema.safeParse(parsed);
    if (!result.success) {
      throw new MalformedLlmOutputError(result.error.message);
    }
    return result.data.predictions;
  }

  async function classifyCase(current: Study, priors: Study[]): Promise<LlmPrediction[]> {
    try {
      return await callOnce(current, priors);
    } catch (err) {
      if (!isTransient(err)) throw err;
      await jitter();
      return await callOnce(current, priors);
    }
  }

  return { classifyCase };
}

// Boot-time factory for the real OpenAI SDK. Kept separate from
// `createLlmClient` so unit tests don't need `OPENAI_API_KEY` in env.
export function createDefaultLlmClient(): LlmClient {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not set — refusing to start the LLM path.');
  }
  // Default: gpt-5.4-nano — measured winner on public split (0.9328 / 265 s /
  // 0 fallbacks). Override via MODEL env for experiments; see experiments.md.
  const model = process.env.MODEL ?? 'gpt-5.4-nano';
  const envVersion = process.env.PROMPT_VERSION;
  const promptVersion: PromptVersion | undefined =
    envVersion === 'v1' || envVersion === 'v2' || envVersion === 'v3' || envVersion === 'v4'
      ? envVersion
      : undefined;
  const client = new OpenAI({ apiKey });
  return createLlmClient({ openai: client, model, promptVersion });
}
