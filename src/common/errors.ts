import { HttpException, HttpStatus } from '@nestjs/common';
import { newId } from '../ids.ts';
import { log } from '../log.ts';

const TITLE: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
}

/** RFC-7807 problem body for an HTTP exception. */
export function problemFor(err: HttpException): ProblemDetails {
  const status = err.getStatus();
  // Nest prefixes built-in exceptions with e.g. "Cannot POST /api/x"; these are
  // not client-facing details.
  const builtin = /^(Cannot (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) |Http Exception)/.test(err.message);
  let detail = err.message && err.message !== TITLE[status] && !builtin ? err.message : undefined;
  if (status === 500) {
    // Internal errors are logged, never leaked.
    const incident = newId();
    log.error({ incident, err: err.cause ?? err }, 'internal error');
    detail = `incident ${incident}`;
  }
  return { type: 'about:blank', title: TITLE[status] ?? HttpStatus[status] ?? 'Error', status, detail };
}

/** True when the exception is our own domain/validation error (safe to expose). */
export function isDomainError(err: unknown): err is HttpException {
  return err instanceof HttpException;
}
