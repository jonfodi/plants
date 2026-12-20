import type { Env } from '../env';
import { getAccessToken, refreshAccessToken } from './connection';

export class GoogleApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Calls a Google API with the stored credentials. Retries once with a fresh token on 401. */
export async function googleFetch(env: Env, url: string, init: RequestInit = {}): Promise<Response> {
  let token = await getAccessToken(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    const response = await fetch(url, { ...init, headers });
    if (response.status === 401 && attempt === 0) {
      token = await refreshAccessToken(env);
      continue;
    }
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { error?: { message?: string } };
        if (body.error?.message) message = body.error.message;
      } catch {
        // keep status text
      }
      throw new GoogleApiError(response.status, `Google API error: ${message}`);
    }
    return response;
  }
  throw new GoogleApiError(401, 'Google API rejected the credentials');
}

export async function googleJson<T>(env: Env, url: string, init: RequestInit = {}): Promise<T> {
  const response = await googleFetch(env, url, init);
  return (await response.json()) as T;
}
