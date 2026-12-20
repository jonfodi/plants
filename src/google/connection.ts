import type { Env } from '../env';
import { decryptJson, encryptJson } from '../lib/crypto';
import { deleteState, getState, setState } from '../lib/state';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

/**
 * drive.file: the app can only see and edit files it created or that you picked for it.
 * Calendar scopes are added in Phase 3; you will be asked to reconnect once then.
 */
export const GOOGLE_SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.file'];

const CONNECTION_KEY = 'google:connection';
const ACCESS_KEY = 'google:access';

export interface GoogleConnection {
  email: string;
  refreshToken: string;
  scope: string;
  connectedAt: string;
  /** Set when Google rejected the refresh token; cleared on reconnect. */
  error?: string;
}

interface CachedAccess {
  accessToken: string;
  expiresAt: number;
}

export class GoogleNotConnectedError extends Error {
  constructor(message = 'Google is not connected. Open the admin screen and choose "Connect Google".') {
    super(message);
  }
}

export interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  token_type?: string;
}

export async function getConnection(env: Env): Promise<GoogleConnection | null> {
  const raw = await getState(env, CONNECTION_KEY);
  if (!raw) return null;
  try {
    return await decryptJson<GoogleConnection>(env.APP_SECRET, raw);
  } catch {
    return null;
  }
}

async function putConnection(env: Env, connection: GoogleConnection): Promise<void> {
  await setState(env, CONNECTION_KEY, await encryptJson(env.APP_SECRET, connection));
}

async function cacheAccessToken(env: Env, accessToken: string, expiresIn: number): Promise<void> {
  const ttl = Math.max(60, expiresIn - 120);
  const value: CachedAccess = { accessToken, expiresAt: Date.now() + ttl * 1000 };
  await setState(env, ACCESS_KEY, await encryptJson(env.APP_SECRET, value), ttl);
}

/** Stores tokens from a completed Google sign-in. Keeps the old refresh token if Google didn't send a new one. */
export async function saveConnection(env: Env, email: string, tokens: GoogleTokenResponse): Promise<void> {
  const existing = await getConnection(env);
  const refreshToken = tokens.refresh_token ?? (existing?.email === email ? existing.refreshToken : undefined);
  if (refreshToken) {
    await putConnection(env, {
      email,
      refreshToken,
      scope: tokens.scope ?? existing?.scope ?? GOOGLE_SCOPES.join(' '),
      connectedAt: new Date().toISOString(),
    });
  }
  await cacheAccessToken(env, tokens.access_token, tokens.expires_in);
}

export async function disconnect(env: Env): Promise<void> {
  await deleteState(env, CONNECTION_KEY);
  await deleteState(env, ACCESS_KEY);
}

export async function exchangeCode(env: Env, code: string, redirectUri: string): Promise<GoogleTokenResponse> {
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!response.ok) throw new Error(`Google sign-in failed (${response.status}): ${await response.text()}`);
  return (await response.json()) as GoogleTokenResponse;
}

export async function fetchGoogleIdentity(accessToken: string): Promise<{ email: string; emailVerified: boolean }> {
  const response = await fetch(GOOGLE_USERINFO_URL, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error(`Could not read your Google identity (${response.status})`);
  const info = (await response.json()) as { email?: string; email_verified?: boolean | string };
  return {
    email: (info.email ?? '').toLowerCase(),
    emailVerified: info.email_verified === true || info.email_verified === 'true',
  };
}

/** Returns a valid Google access token, refreshing it when needed. */
export async function getAccessToken(env: Env): Promise<string> {
  const cached = await getState(env, ACCESS_KEY);
  if (cached) {
    try {
      const value = await decryptJson<CachedAccess>(env.APP_SECRET, cached);
      if (value.expiresAt > Date.now() + 30_000) return value.accessToken;
    } catch {
      // fall through to refresh
    }
  }
  return refreshAccessToken(env);
}

export async function refreshAccessToken(env: Env): Promise<string> {
  const connection = await getConnection(env);
  if (!connection) throw new GoogleNotConnectedError();
  if (connection.error) throw new GoogleNotConnectedError(`Google needs reconnecting: ${connection.error}`);

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: connection.refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    if (response.status === 400 || response.status === 401) {
      await putConnection(env, { ...connection, error: body.includes('invalid_grant') ? 'access was revoked or expired' : body.slice(0, 200) });
      throw new GoogleNotConnectedError('Google access was revoked or expired. Reconnect Google from the admin screen.');
    }
    throw new Error(`Google token refresh failed (${response.status})`);
  }

  const tokens = (await response.json()) as GoogleTokenResponse;
  await cacheAccessToken(env, tokens.access_token, tokens.expires_in);
  return tokens.access_token;
}
