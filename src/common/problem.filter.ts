import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { problemFor } from './errors.ts';

/** Render every error as RFC-7807 `application/problem+json` (+ `Retry-After`). */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Error');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;

    const httpErr =
      exception instanceof HttpException
        ? exception
        : new HttpException('Internal Server Error', 500, { cause: exception });

    const body = problemFor(httpErr);
    if (body.status === 500) this.logger.error(exception);

    res.status(body.status).type('application/problem+json').send(JSON.stringify(body));
  }
}

/** Multer's file-size limit (and express's body limit) mean Payload Too Large. */
export function isPayloadTooLarge(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: string; type?: string };
  return e.code === 'LIMIT_FILE_SIZE' || e.type === 'entity.too.large';
}
