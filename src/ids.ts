import { v7 as uuidv7 } from 'uuid';

/**
 * Application-generated UUIDv7: time-sortable and independent of the Postgres
 * version (portable across DB providers).
 */
export function newId(): string {
  return uuidv7();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}
