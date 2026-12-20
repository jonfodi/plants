import type { Env } from '../env';
import { signPayload, verifyPayload } from '../lib/crypto';
import { clearCookie, getCookie, setCookie } from '../lib/http';

const COOKIE = 'bo_session';
const TTL_SECONDS = 7 * 24 * 3600;

export async function createSessionCookie(env: Env, email: string): Promise<string> {
  return setCookie(COOKIE, await signPayload(env.APP_SECRET, 'session', { email }, TTL_SECONDS), TTL_SECONDS);
}

export function clearSessionCookie(): string {
  return clearCookie(COOKIE);
}

/** Returns the signed-in owner's email, or null. */
export async function getSessionEmail(request: Request, env: Env): Promise<string | null> {
  const payload = await verifyPayload<{ email: string }>(env.APP_SECRET, 'session', getCookie(request, COOKIE));
  if (!payload || payload.email !== env.OWNER_EMAIL.trim().toLowerCase()) return null;
  return payload.email;
}
