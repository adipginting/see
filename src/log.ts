import pino from 'pino';

/** Structured JSON logging to stdout; the container runtime collects it. */
export const log = pino({
  level: process.env.LOG_LEVEL || 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
});
