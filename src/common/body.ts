import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/** Validate a request body against a zod schema; invalid input is a 400. */
export function parseBody<T extends z.ZodType>(body: unknown, schema: T): z.infer<T> {
  if (body === undefined || body === null || typeof body !== 'object') {
    throw new BadRequestException('invalid body: expected a JSON object');
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new BadRequestException(`invalid body: ${where}${issue?.message ?? 'invalid'}`);
  }
  return parsed.data;
}

export const uuid = z.uuid();

export const HANDLE_RE = /^[a-z0-9_-]{3,32}$/;

/** Codepoint length (JS `.length` counts UTF-16 units). */
export function charCount(s: string): number {
  return [...s].length;
}
