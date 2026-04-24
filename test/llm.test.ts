import { describe, expect, it, vi } from 'vitest';
import { createLlmClient, type ChatClient, type ChatCompletion } from '../src/llm';
import type { Study } from '../src/types';

// Minimal stand-in for openai.chat.completions.create — we only exercise the
// fields llm.ts actually reads. Keeping this narrow makes the test double
// impossible to silently diverge from the real SDK contract.
type FakeCreate = ReturnType<typeof vi.fn>;

function makeClient(create: FakeCreate): ChatClient {
  return { chat: { completions: { create: create as ChatClient['chat']['completions']['create'] } } };
}

function response(content: string): ChatCompletion {
  return { choices: [{ message: { content } }] };
}

const CURRENT: Study = {
  study_id: 'c1',
  study_description: 'CHEST 2 VIEW',
  study_date: '2026-04-01',
};

const PRIORS: Study[] = [
  { study_id: 'p1', study_description: 'CHEST 2 VIEW', study_date: '2025-10-14' },
  { study_id: 'p2', study_description: 'CT ABD/PEL WITH CNTRST', study_date: '2024-06-03' },
];

// Use real timers everywhere: jitter is ≤150 ms and the 45 s call timeout
// never fires (fakes cause the timeout-race promise to reject with nobody
// listening → unhandled-rejection noise in vitest).
describe('createLlmClient.classifyCase', () => {

  it('returns one Prediction per prior, preserving prior order', async () => {
    const create: FakeCreate = vi.fn().mockResolvedValue(
      response(
        JSON.stringify({
          predictions: [
            { study_id: 'p1', relevant: true },
            { study_id: 'p2', relevant: false },
          ],
        }),
      ),
    );
    const llm = createLlmClient({ openai: makeClient(create), model: 'test-model' });

    const out = await llm.classifyCase(CURRENT, PRIORS);

    expect(out).toEqual([
      { study_id: 'p1', relevant: true },
      { study_id: 'p2', relevant: false },
    ]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('sends JSON mode + temperature 0 + seed 7 + the configured model', async () => {
    const create: FakeCreate = vi.fn().mockResolvedValue(
      response(JSON.stringify({ predictions: [{ study_id: 'p1', relevant: false }, { study_id: 'p2', relevant: false }] })),
    );
    const llm = createLlmClient({ openai: makeClient(create), model: 'gpt-4o-mini' });

    await llm.classifyCase(CURRENT, PRIORS);

    const call = create.mock.calls[0]?.[0];
    expect(call.model).toBe('gpt-4o-mini');
    expect(call.temperature).toBe(0);
    expect(call.seed).toBe(7);
    expect(call.response_format).toEqual({ type: 'json_object' });
  });

  it('retries exactly once on a 5xx-style error then succeeds', async () => {
    const create: FakeCreate = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('bad gateway'), { status: 502 }))
      .mockResolvedValueOnce(
        response(JSON.stringify({ predictions: [{ study_id: 'p1', relevant: true }, { study_id: 'p2', relevant: false }] })),
      );
    const llm = createLlmClient({ openai: makeClient(create), model: 'test-model' });

    const out = await llm.classifyCase(CURRENT, PRIORS);

    expect(create).toHaveBeenCalledTimes(2);
    expect(out[0]).toEqual({ study_id: 'p1', relevant: true });
  });

  it('retries once on malformed JSON output, then throws if still bad', async () => {
    const create: FakeCreate = vi
      .fn()
      .mockResolvedValueOnce(response('not json at all'))
      .mockResolvedValueOnce(response('still not json'));
    const llm = createLlmClient({ openai: makeClient(create), model: 'test-model' });

    await expect(llm.classifyCase(CURRENT, PRIORS)).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not retry on 4xx errors (client bug, not transient)', async () => {
    const create: FakeCreate = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }));
    const llm = createLlmClient({ openai: makeClient(create), model: 'test-model' });

    await expect(llm.classifyCase(CURRENT, PRIORS)).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('throws when the LLM returns schema-valid JSON but wrong shape', async () => {
    // valid JSON, but predictions entries missing `relevant`
    const create: FakeCreate = vi.fn().mockResolvedValue(
      response(JSON.stringify({ predictions: [{ study_id: 'p1' }, { study_id: 'p2' }] })),
    );
    const llm = createLlmClient({ openai: makeClient(create), model: 'test-model' });

    await expect(llm.classifyCase(CURRENT, PRIORS)).rejects.toThrow();
    // Shape errors use the same retry path as parse errors → 2 total calls.
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('sends the V1 system prompt by default (measured winner — see experiments.md)', async () => {
    const create: FakeCreate = vi.fn().mockResolvedValue(
      response(JSON.stringify({ predictions: [{ study_id: 'p1', relevant: false }, { study_id: 'p2', relevant: false }] })),
    );
    const llm = createLlmClient({ openai: makeClient(create), model: 'test-model' });

    await llm.classifyCase(CURRENT, PRIORS);

    const messages = create.mock.calls[0]?.[0].messages;
    const system = messages?.find((m: { role: string }) => m.role === 'system');
    // V1 is the zero-shot rubric — no exemplars, no body-region taxonomy.
    expect(system?.content).toMatch(/radiology relevance classifier/i);
    expect(system?.content).not.toMatch(/Examples \(for calibration/i);
    expect(system?.content).not.toMatch(/Body regions/i);
  });

  it('honors a promptVersion override for A/B experiments', async () => {
    const create: FakeCreate = vi.fn().mockResolvedValue(
      response(JSON.stringify({ predictions: [{ study_id: 'p1', relevant: false }, { study_id: 'p2', relevant: false }] })),
    );
    const llm = createLlmClient({
      openai: makeClient(create),
      model: 'test-model',
      promptVersion: 'v1',
    });

    await llm.classifyCase(CURRENT, PRIORS);
    const system = create.mock.calls[0]?.[0].messages.find(
      (m: { role: string }) => m.role === 'system',
    );
    // V1 has no exemplars and no taxonomy block.
    expect(system?.content).not.toMatch(/Body regions/i);
    expect(system?.content).not.toMatch(/Examples \(for calibration/i);
  });
});
