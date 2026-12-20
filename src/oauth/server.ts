/**
 * A small OAuth 2.1 authorization server for the Claude connector:
 * metadata discovery (RFC 8414, RFC 9728), dynamic client registration (RFC 7591),
 * authorization code + PKCE S256, and rotating refresh tokens.
 *
 * Who may sign in is decided by Google: only OWNER_EMAIL completes the flow.
 */
import type { Env } from '../env';
import { page, messagePage } from '../admin/layout';
import { startGoogleSignIn } from '../auth/google-signin';
import { randomToken, safeEqual, sha256, signPayload, verifyPayload } from '../lib/crypto';
import { esc, html, json, readForm, redirect } from '../lib/http';
import type { RouteContext } from '../lib/router';

const ACCESS_TTL = 3600; // 1 hour
const REFRESH_TTL = 60 * 24 * 3600; // 60 days
const CODE_TTL = 120; // 2 minutes
export const SCOPE = 'backoffice';

export interface AuthRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope: string;
}

interface OAuthClientRow {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string | null;
  redirect_uris: string;
  token_endpoint_auth_method: string;
}

export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id',
  'access-control-max-age': '86400',
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function origin(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

// ---------------------------------------------------------------------------
// Discovery

export function protectedResourceMetadata(c: RouteContext): Response {
  const base = origin(c.url);
  return json(
    {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE],
      resource_name: `${c.env.BUSINESS_NAME ?? 'Planting'} back office`,
    },
    200,
    CORS_HEADERS,
  );
}

export function authorizationServerMetadata(c: RouteContext): Response {
  const base = origin(c.url);
  return json(
    {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [SCOPE],
    },
    200,
    CORS_HEADERS,
  );
}

// ---------------------------------------------------------------------------
// Dynamic client registration

function isAllowedRedirect(env: Env, value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (loopback) return url.protocol === 'http:' || url.protocol === 'https:';
  if (url.protocol !== 'https:') return false;
  const allowed = (env.ALLOWED_REDIRECT_HOSTS ?? 'claude.ai,claude.com')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(url.hostname.toLowerCase());
}

function registrationError(description: string, status = 400): Response {
  return json({ error: 'invalid_client_metadata', error_description: description }, status, CORS_HEADERS);
}

export async function register(c: RouteContext): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await c.request.json()) as Record<string, unknown>;
  } catch {
    return registrationError('Body must be JSON');
  }
  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
    return registrationError('redirect_uris must list 1 to 10 URLs');
  }
  for (const uri of redirectUris) {
    if (typeof uri !== 'string' || !isAllowedRedirect(c.env, uri)) {
      return json({ error: 'invalid_redirect_uri', error_description: `Redirect URI not allowed: ${String(uri)}` }, 400, CORS_HEADERS);
    }
  }
  const method = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'client_secret_basic';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
    return registrationError('Unsupported token_endpoint_auth_method');
  }
  const clientName = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : null;
  const clientId = randomToken(16);
  const clientSecret = method === 'none' ? null : randomToken(32);

  await c.env.DB.prepare(
    'INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(clientId, clientSecret ? await sha256(clientSecret) : null, clientName, JSON.stringify(redirectUris), method, new Date().toISOString())
    .run();

  return json(
    {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: nowSeconds(),
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    201,
    CORS_HEADERS,
  );
}

async function getClient(env: Env, clientId: string | null): Promise<OAuthClientRow | null> {
  if (!clientId) return null;
  return env.DB.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').bind(clientId).first<OAuthClientRow>();
}

// ---------------------------------------------------------------------------
// Authorization

function errorRedirect(redirectUri: string, error: string, description: string, state?: string): Response {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  return redirect(url.toString());
}

export async function authorizeGet(c: RouteContext): Promise<Response> {
  const p = c.url.searchParams;
  const client = await getClient(c.env, p.get('client_id'));
  if (!client) return messagePage('Unknown app', 'This connection request came from an app that is not registered. Start again from Claude.');

  const redirectUri = p.get('redirect_uri') ?? '';
  const registered = JSON.parse(client.redirect_uris) as string[];
  if (!registered.includes(redirectUri)) {
    return messagePage('Redirect not allowed', 'The return address in this request does not match the registered app.');
  }

  const state = p.get('state') ?? undefined;
  if (p.get('response_type') !== 'code') return errorRedirect(redirectUri, 'unsupported_response_type', 'Only response_type=code is supported', state);
  const codeChallenge = p.get('code_challenge');
  if (!codeChallenge || p.get('code_challenge_method') !== 'S256') {
    return errorRedirect(redirectUri, 'invalid_request', 'PKCE with S256 is required', state);
  }

  const authRequest: AuthRequest = { clientId: client.client_id, redirectUri, codeChallenge, state, scope: SCOPE };
  const signed = await signPayload(c.env.APP_SECRET, 'authreq', authRequest, 900);
  const appName = client.client_name ?? 'An app';
  const host = new URL(redirectUri).host;
  const business = c.env.BUSINESS_NAME ?? 'your';

  return html(
    page(
      'Connect to your back office',
      `<div class="card panel pad">
        <h1>Allow ${esc(appName)} to connect?</h1>
        <p><strong>${esc(appName)}</strong> (returning to <strong>${esc(host)}</strong>) wants access to the ${esc(business)} back office.
        It will be able to read and change clients and documents, and create and edit Google Docs in your client folders.</p>
        <p class="muted">Next you'll sign in with Google as ${esc(c.env.OWNER_EMAIL)}.</p>
        <form method="post" action="/authorize" class="row">
          <input type="hidden" name="request" value="${esc(signed)}">
          <button class="btn" name="action" value="approve">Allow and sign in with Google</button>
          <button class="btn outline" name="action" value="deny">Deny</button>
        </form>
      </div>`,
      { brand: c.env.BUSINESS_NAME },
    ),
  );
}

export async function authorizePost(c: RouteContext): Promise<Response> {
  const form = await readForm(c.request);
  const authRequest = await verifyPayload<AuthRequest>(c.env.APP_SECRET, 'authreq', form.request);
  if (!authRequest) return messagePage('Request expired', 'This connection request has expired. Start again from Claude.');
  if (form.action !== 'approve') return errorRedirect(authRequest.redirectUri, 'access_denied', 'The owner denied access', authRequest.state);
  return startGoogleSignIn(c, { kind: 'mcp', authRequest: { ...authRequest } });
}

/** Called after Google confirms the owner. Issues a one-time code and sends the browser back to the app. */
export async function completeAuthorization(env: Env, issuer: string, authRequest: AuthRequest, subject: string): Promise<Response> {
  const code = randomToken(32);
  await env.DB.prepare(
    'INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, subject, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(await sha256(code), authRequest.clientId, authRequest.redirectUri, authRequest.codeChallenge, authRequest.scope, subject, nowSeconds() + CODE_TTL)
    .run();
  const url = new URL(authRequest.redirectUri);
  url.searchParams.set('code', code);
  if (authRequest.state) url.searchParams.set('state', authRequest.state);
  url.searchParams.set('iss', issuer);
  return redirect(url.toString());
}

// ---------------------------------------------------------------------------
// Token endpoint

function tokenError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status, CORS_HEADERS);
}

async function authenticateClient(c: RouteContext, form: Record<string, string>): Promise<OAuthClientRow | Response> {
  let clientId = form.client_id ?? null;
  let clientSecret = form.client_secret ?? null;
  const auth = c.request.headers.get('authorization');
  if (auth?.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = atob(auth.slice(6).trim());
      const sep = decoded.indexOf(':');
      clientId = decodeURIComponent(decoded.slice(0, sep));
      clientSecret = decodeURIComponent(decoded.slice(sep + 1));
    } catch {
      return tokenError('invalid_client', 'Malformed client credentials', 401);
    }
  }
  const client = await getClient(c.env, clientId);
  if (!client) return tokenError('invalid_client', 'Unknown client', 401);
  if (client.client_secret_hash) {
    if (!clientSecret || !safeEqual(await sha256(clientSecret), client.client_secret_hash)) {
      return tokenError('invalid_client', 'Client authentication failed', 401);
    }
  }
  return client;
}

async function issueTokens(env: Env, clientId: string, subject: string, scope: string | null): Promise<Response> {
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const now = nowSeconds();
  const insert = 'INSERT INTO oauth_tokens (token_hash, kind, client_id, subject, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)';
  await env.DB.batch([
    env.DB.prepare(insert).bind(await sha256(accessToken), 'access', clientId, subject, scope, now + ACCESS_TTL, now),
    env.DB.prepare(insert).bind(await sha256(refreshToken), 'refresh', clientId, subject, scope, now + REFRESH_TTL, now),
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(now),
  ]);
  return json(
    { access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refreshToken, scope: scope ?? SCOPE },
    200,
    CORS_HEADERS,
  );
}

export async function token(c: RouteContext): Promise<Response> {
  let form: Record<string, string>;
  try {
    form = await readForm(c.request);
  } catch {
    return tokenError('invalid_request', 'Body must be application/x-www-form-urlencoded');
  }
  const client = await authenticateClient(c, form);
  if (client instanceof Response) return client;

  if (form.grant_type === 'authorization_code') {
    if (!form.code || !form.redirect_uri || !form.code_verifier) return tokenError('invalid_request', 'code, redirect_uri and code_verifier are required');
    const row = await c.env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *')
      .bind(await sha256(form.code))
      .first<{ client_id: string; redirect_uri: string; code_challenge: string; scope: string | null; subject: string; expires_at: number }>();
    if (!row || row.expires_at < nowSeconds()) return tokenError('invalid_grant', 'Code is invalid or expired');
    if (row.client_id !== client.client_id) return tokenError('invalid_grant', 'Code was issued to another client');
    if (row.redirect_uri !== form.redirect_uri) return tokenError('invalid_grant', 'redirect_uri does not match');
    if (!safeEqual(await sha256(form.code_verifier), row.code_challenge)) return tokenError('invalid_grant', 'PKCE verification failed');
    return issueTokens(c.env, client.client_id, row.subject, row.scope);
  }

  if (form.grant_type === 'refresh_token') {
    if (!form.refresh_token) return tokenError('invalid_request', 'refresh_token is required');
    const row = await c.env.DB.prepare("DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh' RETURNING *")
      .bind(await sha256(form.refresh_token))
      .first<{ client_id: string; subject: string; scope: string | null; expires_at: number }>();
    if (!row || row.expires_at < nowSeconds()) return tokenError('invalid_grant', 'Refresh token is invalid or expired');
    if (row.client_id !== client.client_id) return tokenError('invalid_grant', 'Refresh token was issued to another client');
    if (row.subject !== c.env.OWNER_EMAIL.trim().toLowerCase()) return tokenError('invalid_grant', 'Owner changed; sign in again');
    return issueTokens(c.env, client.client_id, row.subject, row.scope);
  }

  return tokenError('unsupported_grant_type', 'Use authorization_code or refresh_token');
}

// ---------------------------------------------------------------------------
// Bearer tokens on the MCP endpoint

export interface TokenInfo {
  subject: string;
  clientId: string;
  scope: string | null;
}

export async function authenticateBearer(request: Request, env: Env): Promise<TokenInfo | null> {
  const header = request.headers.get('authorization');
  if (!header?.toLowerCase().startsWith('bearer ')) return null;
  const tokenValue = header.slice(7).trim();
  if (!tokenValue) return null;
  const row = await env.DB.prepare("SELECT client_id, subject, scope, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'")
    .bind(await sha256(tokenValue))
    .first<{ client_id: string; subject: string; scope: string | null; expires_at: number }>();
  if (!row || row.expires_at < nowSeconds()) return null;
  if (row.subject !== env.OWNER_EMAIL.trim().toLowerCase()) return null;
  return { subject: row.subject, clientId: row.client_id, scope: row.scope };
}

export function unauthorized(url: URL, hadToken: boolean): Response {
  const metadata = `${origin(url)}/.well-known/oauth-protected-resource`;
  const challenge = hadToken
    ? `Bearer realm="mcp", error="invalid_token", error_description="The access token is invalid or expired", resource_metadata="${metadata}"`
    : `Bearer realm="mcp", resource_metadata="${metadata}"`;
  return json({ error: hadToken ? 'invalid_token' : 'unauthorized', error_description: 'Sign in through Claude to use this connector' }, 401, {
    ...CORS_HEADERS,
    'www-authenticate': challenge,
  });
}
