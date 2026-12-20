import type { Env } from '../env';
import { messagePage } from '../admin/layout';
import { GOOGLE_AUTH_URL, GOOGLE_SCOPES, exchangeCode, fetchGoogleIdentity, getConnection, saveConnection } from '../google/connection';
import { randomToken, safeEqual, signPayload, verifyPayload } from '../lib/crypto';
import { clearCookie, getCookie, redirect, setCookie } from '../lib/http';
import type { RouteContext } from '../lib/router';
import { completeAuthorization, origin, type AuthRequest } from '../oauth/server';
import { createSessionCookie } from './session';

/** Why we're sending the owner to Google. */
export type SignInPurpose =
  | { kind: 'admin'; returnTo: string }
  | { kind: 'connect'; returnTo: string }
  | { kind: 'mcp'; authRequest: AuthRequest };

const NONCE_COOKIE = 'bo_google_nonce';

function callbackUrl(url: URL): string {
  return `${origin(url)}/auth/google/callback`;
}

export function ownerEmail(env: Env): string {
  return env.OWNER_EMAIL.trim().toLowerCase();
}

export async function startGoogleSignIn(c: RouteContext, purpose: SignInPurpose): Promise<Response> {
  const nonce = randomToken(16);
  const state = await signPayload(c.env.APP_SECRET, 'google-state', { nonce, purpose }, 600);
  const connection = await getConnection(c.env);
  // Ask for consent (which returns a refresh token) when there is no healthy connection yet.
  const needConsent = purpose.kind === 'connect' || !connection || Boolean(connection.error);

  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set('client_id', c.env.GOOGLE_CLIENT_ID);
  url.searchParams.set('redirect_uri', callbackUrl(c.url));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('login_hint', ownerEmail(c.env));
  url.searchParams.set('prompt', needConsent ? 'consent' : 'select_account');
  url.searchParams.set('state', state);

  return redirect(url.toString(), { 'set-cookie': setCookie(NONCE_COOKIE, nonce, 600, '/auth/google') });
}

export async function googleCallback(c: RouteContext): Promise<Response> {
  const p = c.url.searchParams;
  const state = await verifyPayload<{ nonce: string; purpose: SignInPurpose }>(c.env.APP_SECRET, 'google-state', p.get('state'));
  const nonce = getCookie(c.request, NONCE_COOKIE);
  if (!state || !nonce || !safeEqual(state.nonce, nonce)) {
    return messagePage('Sign-in expired', 'This Google sign-in has expired or was started in another browser. Please start again.');
  }
  if (p.get('error')) {
    return messagePage('Google sign-in cancelled', `Google returned: ${p.get('error')}. Nothing was changed.`);
  }
  const code = p.get('code');
  if (!code) return messagePage('Google sign-in failed', 'Google did not return a sign-in code.');

  const tokens = await exchangeCode(c.env, code, callbackUrl(c.url));
  const identity = await fetchGoogleIdentity(tokens.access_token);
  if (!identity.emailVerified || identity.email !== ownerEmail(c.env)) {
    return messagePage('Not allowed', `Only ${ownerEmail(c.env)} can sign in to this back office. You signed in as ${identity.email || 'an unknown account'}.`, 403);
  }

  if (!tokens.scope || GOOGLE_SCOPES.some((s) => s.startsWith('https://') && !tokens.scope!.split(' ').includes(s))) {
    return messagePage(
      'Drive access was not granted',
      'Google sign-in worked, but access to Drive files was not allowed. Start again and tick every permission on the Google screen.',
    );
  }

  await saveConnection(c.env, identity.email, tokens);
  const purpose = state.purpose;
  const clearNonce = clearCookie(NONCE_COOKIE, '/auth/google');

  if (purpose.kind === 'mcp') {
    const response = await completeAuthorization(c.env, origin(c.url), purpose.authRequest, identity.email);
    response.headers.append('set-cookie', clearNonce);
    return response;
  }

  const returnTo = purpose.returnTo.startsWith('/admin') ? purpose.returnTo : '/admin';
  const response = redirect(returnTo);
  response.headers.append('set-cookie', clearNonce);
  response.headers.append('set-cookie', await createSessionCookie(c.env, identity.email));
  return response;
}
