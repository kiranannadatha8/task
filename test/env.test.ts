import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { envTimeoutMs } from '../src/llm';
import { envConcurrency } from '../src/predict';

// Save + restore the two env vars around each test so parallel test files
// don't see pollution from these assignments.
const SAVED_CONCURRENCY = process.env.LLM_CONCURRENCY;
const SAVED_TIMEOUT = process.env.LLM_TIMEOUT_MS;

beforeEach(() => {
  delete process.env.LLM_CONCURRENCY;
  delete process.env.LLM_TIMEOUT_MS;
});
afterEach(() => {
  if (SAVED_CONCURRENCY === undefined) delete process.env.LLM_CONCURRENCY;
  else process.env.LLM_CONCURRENCY = SAVED_CONCURRENCY;
  if (SAVED_TIMEOUT === undefined) delete process.env.LLM_TIMEOUT_MS;
  else process.env.LLM_TIMEOUT_MS = SAVED_TIMEOUT;
});

describe('envConcurrency (LLM_CONCURRENCY)', () => {
  it('returns undefined when unset', () => {
    expect(envConcurrency()).toBeUndefined();
  });

  it('parses a positive integer', () => {
    process.env.LLM_CONCURRENCY = '24';
    expect(envConcurrency()).toBe(24);
  });

  it('floors a float', () => {
    process.env.LLM_CONCURRENCY = '12.9';
    expect(envConcurrency()).toBe(12);
  });

  it('ignores non-numeric garbage', () => {
    process.env.LLM_CONCURRENCY = 'twenty';
    expect(envConcurrency()).toBeUndefined();
  });

  it('ignores zero and negatives (would stall execution)', () => {
    process.env.LLM_CONCURRENCY = '0';
    expect(envConcurrency()).toBeUndefined();
    process.env.LLM_CONCURRENCY = '-4';
    expect(envConcurrency()).toBeUndefined();
  });

  it('ignores empty string', () => {
    process.env.LLM_CONCURRENCY = '';
    expect(envConcurrency()).toBeUndefined();
  });
});

describe('envTimeoutMs (LLM_TIMEOUT_MS)', () => {
  it('returns undefined when unset', () => {
    expect(envTimeoutMs()).toBeUndefined();
  });

  it('parses a positive integer in ms', () => {
    process.env.LLM_TIMEOUT_MS = '30000';
    expect(envTimeoutMs()).toBe(30000);
  });

  it('rejects zero and negatives (would fire immediately)', () => {
    process.env.LLM_TIMEOUT_MS = '0';
    expect(envTimeoutMs()).toBeUndefined();
    process.env.LLM_TIMEOUT_MS = '-1';
    expect(envTimeoutMs()).toBeUndefined();
  });

  it('rejects garbage', () => {
    process.env.LLM_TIMEOUT_MS = 'soon';
    expect(envTimeoutMs()).toBeUndefined();
  });
});
