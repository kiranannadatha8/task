import pino, { type Logger } from 'pino';
import { SERVICE_NAME, SERVICE_VERSION } from './version';

const LOG_LEVEL = process.env.LOG_LEVEL ?? 'info';
const LOG_MODE = process.env.LOG_MODE ?? 'json';

const transport =
  LOG_MODE === 'pretty'
    ? {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'HH:MM:ss.l',
          ignore: 'pid,hostname',
        },
      }
    : undefined;

export const logger: Logger = pino({
  level: LOG_LEVEL,
  base: {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  ...(transport ? { transport } : {}),
});

// Child logger scoped to a single request. Fastify will use this via its
// `loggerInstance` option so every request log carries the request_id.
export function childLogger(bindings: Record<string, unknown>): Logger {
  return logger.child(bindings);
}
