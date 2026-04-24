import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyError } from 'fastify';
import { loadCache, type Cache } from './cache';
import { createDefaultLlmClient, type LlmClient } from './llm';
import { logger } from './logger';
import { FALLBACK_LLM, predict } from './predict';
import { PredictRequestSchema } from './schemas';
import { SERVICE_NAME, SERVICE_VERSION } from './version';

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';
const DEFAULT_CACHE_PATH = 'data/cache/predictions.jsonl';
// Public-split body is ~7.4 MB; cap at 50 MB for headroom + private-split growth.
const BODY_LIMIT_BYTES = 50 * 1024 * 1024;

// Without OPENAI_API_KEY we serve the 76.2 % baseline (FALLBACK_LLM) — this
// keeps the build/tests runnable in CI and preserves the stub contract in
// test/predict.test.ts. Production sets the key and gets the real pipeline.
function resolveLlm(): LlmClient {
  if (process.env.OPENAI_API_KEY) {
    try {
      return createDefaultLlmClient();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'OpenAI client init failed — serving fallback baseline',
      );
    }
  }
  return FALLBACK_LLM;
}

async function resolveCache(): Promise<Cache | undefined> {
  // Opt-out knob: set CACHE_PATH=off (or CACHE_DISABLED=1) to skip persistence.
  // Useful for evaluator runs where determinism is wanted but disk writes aren't.
  if (process.env.CACHE_DISABLED === '1' || process.env.CACHE_PATH === 'off') {
    return undefined;
  }
  const path = process.env.CACHE_PATH ?? DEFAULT_CACHE_PATH;
  try {
    const cache = await loadCache({ path });
    logger.info({ event: 'cache_loaded', path, size: cache.size() }, 'prediction cache ready');
    return cache;
  } catch (err) {
    logger.warn(
      { event: 'cache_load_failed', err: err instanceof Error ? err.message : String(err), path },
      'cache load failed — continuing without cache',
    );
    return undefined;
  }
}

export async function buildServer() {
  const llm = resolveLlm();
  const cache = await resolveCache();
  const app = Fastify({
    loggerInstance: logger,
    genReqId: () => randomUUID(),
    requestIdLogLabel: 'request_id',
    requestIdHeader: 'x-request-id',
    bodyLimit: BODY_LIMIT_BYTES,
    // We emit our own structured per-request log in the /predict handler.
    // Default Fastify access logs still fire for 4xx/5xx and non-/predict routes.
    disableRequestLogging: false,
  });

  app.get('/healthz', async () => ({
    ok: true,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
  }));

  app.post('/predict', async (request, reply) => {
    const started = performance.now();

    const parsed = PredictRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      request.log.warn(
        { event: 'bad_request', issues: parsed.error.issues.slice(0, 3) },
        'invalid /predict body',
      );
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Request body failed schema validation.',
        issues: parsed.error.issues,
      });
    }

    const { response, metrics } = await predict(parsed.data, { llm, cache });

    const duration_ms = Math.round(performance.now() - started);
    request.log.info(
      {
        event: 'predict',
        ...metrics,
        duration_ms,
      },
      'predict ok',
    );

    return response;
  });

  // Error trap — preserves Fastify's own 4xx codes (e.g. malformed JSON body),
  // collapses everything else to an internal 500 without leaking stack traces.
  app.setErrorHandler((err: FastifyError, request, reply) => {
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 500;
    const isClientError = statusCode >= 400 && statusCode < 500;
    if (isClientError) {
      request.log.warn({ err, event: 'client_error', statusCode }, 'client error');
      return reply.code(statusCode).send({
        error: err.code ?? 'request_error',
        message: err.message,
      });
    }
    request.log.error({ err, event: 'handler_error' }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error' });
  });

  return app;
}

async function start(): Promise<void> {
  const app = await buildServer();
  try {
    await app.listen({ port: PORT, host: HOST });
  } catch (err) {
    logger.error({ err }, 'server failed to start');
    process.exit(1);
  }
}

// Run only when invoked as the entry point (not when imported by tests / tsup).
const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entryUrl) {
  void start();
}
