export interface R2Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface Config {
  /** `host:port` listen address for `see api`. */
  bind: string;
  databaseUrl: string;
  /** Local directory backing the `media` PVC. */
  mediaRoot: string;
  publicBaseUrl: string;
  webOrigin: string;
  /** Set the cookie `Secure` flag (true whenever the public URL is https). */
  cookieSecure: boolean;
  sessionTtlDays: number;
  inviteTtlHours: number;
  /** Present only when replication to S3-compatible storage is configured. */
  r2: R2Config | null;
}

/** Parse `host:port`, accepting `[::1]:8080` for IPv6. */
export function parseBind(bind: string): { host: string; port: number } {
  const idx = bind.lastIndexOf(':');
  if (idx <= 0) throw new Error('BIND must be host:port');
  let host = bind.slice(0, idx);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const port = Number(bind.slice(idx + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('BIND must be host:port');
  }
  return { host, port };
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const bind = env.BIND || '0.0.0.0:8080';
  parseBind(bind); // validate eagerly

  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL must be set');

  const mediaRoot = env.MEDIA_ROOT || '/data/media';
  const publicBaseUrl = env.PUBLIC_BASE_URL || 'http://localhost:3000';
  const webOrigin = env.WEB_ORIGIN || 'http://localhost:3000';

  let r2: R2Config | null = null;
  const { R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = env;
  if (R2_ENDPOINT && R2_BUCKET && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY) {
    r2 = {
      endpoint: R2_ENDPOINT,
      bucket: R2_BUCKET,
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    };
  }

  return {
    bind,
    databaseUrl,
    mediaRoot,
    publicBaseUrl,
    webOrigin,
    cookieSecure: publicBaseUrl.startsWith('https://'),
    sessionTtlDays: intEnv(env, 'SESSION_TTL_DAYS', 30),
    inviteTtlHours: intEnv(env, 'INVITE_TTL_HOURS', 168),
    r2,
  };
}
