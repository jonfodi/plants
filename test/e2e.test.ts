// End-to-end: Claude registers, signs in through Google, then creates a client and edits documents over MCP.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import worker from '../src/index';
import { sha256, randomToken } from '../src/lib/crypto';
import { FakeGoogle, createD1 } from './helpers';

const BASE = 'https://bo.example.workers.dev';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const google = new FakeGoogle();
let restore: () => void;

const env = {
  DB: createD1(),
  OWNER_EMAIL: 'Owner@gmail.com',
  BUSINESS_NAME: 'Green Thumb',
  GOOGLE_CLIENT_ID: 'gid',
  GOOGLE_CLIENT_SECRET: 'gsecret',
  APP_SECRET: 'test-secret-'.padEnd(48, 'x'),
  ALLOWED_REDIRECT_HOSTS: 'claude.ai,claude.com',
} as any;
const ctx = { waitUntil() {}, passThroughOnException() {} } as any;

function call(path: string, init: RequestInit = {}) {
  return worker.fetch(new Request(BASE + path, { redirect: 'manual', ...init }), env, ctx);
}

const state: { clientId?: string; accessToken?: string; refreshToken?: string; bocClient?: string; docId?: string; adminCookie?: string } = {};
let rpcId = 0;

async function mcp(method: string, params?: object, token = state.accessToken) {
  const res = await call('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function tool(name: string, args: object) {
  const { body } = await mcp('tools/call', { name, arguments: args });
  const result = body.result;
  const text = result.content[0].text as string;
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { isError: Boolean(result.isError), data, text };
}

/** Walks a Google sign-in through the fake Google and returns the callback response. */
async function googleRoundTrip(startResponse: Response) {
  expect(startResponse.status).toBe(302);
  const googleUrl = new URL(startResponse.headers.get('location')!);
  expect(googleUrl.host).toBe('accounts.google.com');
  expect(googleUrl.searchParams.get('scope')).toContain('drive.file');
  const nonceCookie = startResponse.headers.get('set-cookie')!.split(';')[0]!;
  return call(`/auth/google/callback?code=gcode&state=${encodeURIComponent(googleUrl.searchParams.get('state')!)}`, { headers: { cookie: nonceCookie } });
}

beforeAll(() => {
  restore = google.install();
});
afterAll(() => restore());

describe('OAuth for the Claude connector', () => {
  test('MCP without a token asks for sign-in and points to metadata', async () => {
    const res = await call('/mcp', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  });

  test('discovery documents', async () => {
    const pr = (await (await call('/.well-known/oauth-protected-resource')).json()) as any;
    expect(pr.authorization_servers).toEqual([BASE]);
    expect(pr.resource).toBe(`${BASE}/mcp`);
    const as = (await (await call('/.well-known/oauth-authorization-server')).json()) as any;
    expect(as.registration_endpoint).toBe(`${BASE}/register`);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
  });

  test('registration rejects redirects outside Claude', async () => {
    const res = await call('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) });
    expect(res.status).toBe(400);
  });

  test('full sign-in: register, consent, Google, code, token', async () => {
    const reg = await call('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Claude', token_endpoint_auth_method: 'none' }),
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json()) as any;
    state.bocClient = client.client_id;
    expect(client.client_secret).toBeUndefined();

    const verifier = randomToken(32);
    const challenge = await sha256(verifier);
    const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'claude-state', scope: 'backoffice', resource: `${BASE}/mcp` });
    const consent = await call(`/authorize?${q}`);
    expect(consent.status).toBe(200);
    const page = await consent.text();
    expect(page).toContain('Allow Claude to connect?');
    const signed = /name="request" value="([^"]+)"/.exec(page)![1]!;

    const approve = await call('/authorize', { method: 'POST', body: new URLSearchParams({ request: signed.replace(/&amp;/g, '&'), action: 'approve' }) });
    const back = await googleRoundTrip(approve);
    expect(back.status).toBe(302);
    const redirectTo = new URL(back.headers.get('location')!);
    expect(redirectTo.origin + redirectTo.pathname).toBe(REDIRECT);
    expect(redirectTo.searchParams.get('state')).toBe('claude-state');
    const code = redirectTo.searchParams.get('code')!;

    const badVerifier = await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: 'wrong' }) });
    expect(badVerifier.status).toBe(400);
    // The failed attempt used up the code: codes are single use.
    const reused = await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }) });
    expect(reused.status).toBe(400);

    // Second pass, done properly.
    const consent2 = await call(`/authorize?${q}`);
    const signed2 = /name="request" value="([^"]+)"/.exec(await consent2.text())![1]!;
    const back2 = await googleRoundTrip(await call('/authorize', { method: 'POST', body: new URLSearchParams({ request: signed2.replace(/&amp;/g, '&'), action: 'approve' }) }));
    const code2 = new URL(back2.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }) });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as any;
    expect(tokens.token_type).toBe('Bearer');
    state.accessToken = tokens.access_token;
    state.refreshToken = tokens.refresh_token;
  });

  test('a different Google account is refused', async () => {
    google.email = 'someone@else.com';
    const res = await googleRoundTrip(await call('/admin/login'));
    expect(res.status).toBe(403);
    google.email = 'owner@gmail.com';
  });
});

describe('MCP tools', () => {
  test('initialize and list tools', async () => {
    const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude', version: '1' } });
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    expect(init.body.result.capabilities.tools).toBeDefined();
    const note = await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${state.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    expect(note.status).toBe(202);
    const list = await mcp('tools/list');
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toContain('create_client');
    expect(names).toContain('create_document');
    expect(names).toContain('edit_document');
  });

  test('create a client makes the Drive folder', async () => {
    const empty = await tool('search_clients', { query: 'Henderson' });
    expect(empty.data.count).toBe(0);
    const created = await tool('create_client', { name: 'Jane Henderson', email: 'JANE@example.com', address: '12 Oak St, Rye NY 10580', access_notes: 'Gate code 4411' });
    expect(created.isError).toBe(false);
    state.clientId = created.data.client.id;
    expect(created.data.client.email).toBe('jane@example.com');
    const folder = google.files.get(created.data.folder.id)!;
    expect(folder.name).toBe('Henderson, Jane - 12 Oak St');
    const root = google.files.get(folder.parents[0]!)!;
    expect(root.name).toBe('Clients');
    const found = await tool('search_clients', { query: 'oak st' });
    expect(found.data.count).toBe(1);
  });

  test('create a document from Markdown in the client folder', async () => {
    const md = '# Site notes\n\n## Existing plants\n\n- Boxwood\n- Hydrangea\n\n## Ideas\n\nPollinator border along the fence.';
    const res = await tool('create_document', { client_id: state.clientId, title: 'Henderson - site notes', content_markdown: md });
    expect(res.isError).toBe(false);
    state.docId = res.data.document.id;
    const file = google.files.get(res.data.document.drive_file_id)!;
    expect(file.mimeType).toBe('application/vnd.google-apps.document');
    const client = (await tool('get_client', { client_id: state.clientId })).data.client;
    expect(file.parents).toEqual([client.drive_folder_id]);
    expect(file.html).toContain('<h2>Existing plants</h2>');
    expect(file.html).toContain('<li>Boxwood</li>');
  });

  test('read a document as Markdown', async () => {
    const res = await tool('read_document', { document_id: state.docId });
    expect(res.data.markdown).toBe('# Site notes\n\n## Existing plants\n\n- Boxwood\n- Hydrangea\n\n## Ideas\n\nPollinator border along the fence.');
    expect(res.data.headings).toEqual(['Site notes', 'Existing plants', 'Ideas']);
  });

  test('append a styled section', async () => {
    const res = await tool('edit_document', { document_id: state.docId, mode: 'append', content_markdown: '## Plant list\n\n- **Echinacea** purpurea\n- Salvia [info](https://example.com/salvia)\n\nPlant in spring.' });
    expect(res.isError).toBe(false);
    const after = await tool('read_document', { document_id: state.docId });
    expect(after.data.markdown).toBe(
      '# Site notes\n\n## Existing plants\n\n- Boxwood\n- Hydrangea\n\n## Ideas\n\nPollinator border along the fence.\n\n## Plant list\n\n- Echinacea purpurea\n- Salvia info\n\nPlant in spring.',
    );
    expect(google.boldTexts).toContain('Echinacea');
    expect(google.linkTexts).toContain('info');
  });

  test('insert at the end of a section', async () => {
    const res = await tool('edit_document', { document_id: state.docId, mode: 'insert_after_heading', heading: 'existing plants', content_markdown: '- Lilac' });
    expect(res.isError).toBe(false);
    const md = (await tool('read_document', { document_id: state.docId })).data.markdown as string;
    expect(md).toContain('## Existing plants\n\n- Boxwood\n- Hydrangea\n- Lilac\n\n## Ideas');
  });

  test('insert into a section that ends the document', async () => {
    await tool('edit_document', { document_id: state.docId, mode: 'insert_after_heading', heading: 'Plant list', content_markdown: '### Shade\n\n1. Hosta\n2. Fern' });
    const md = (await tool('read_document', { document_id: state.docId })).data.markdown as string;
    expect(md.endsWith('Plant in spring.\n\n### Shade\n\n1. Hosta\n1. Fern')).toBe(true);
  });

  test('replace text and report unknown headings', async () => {
    const replaced = await tool('edit_document', { document_id: state.docId, mode: 'replace_text', find: 'Pollinator border', replace: 'Native pollinator border' });
    expect(replaced.data.summary).toContain('Replaced 1 occurrence');
    const missing = await tool('edit_document', { document_id: state.docId, mode: 'insert_after_heading', heading: 'Budget', content_markdown: 'x' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('Headings: "Site notes"');
  });

  test('rewrite the whole document', async () => {
    await tool('edit_document', { document_id: state.docId, mode: 'rewrite', content_markdown: '# Fresh start\n\nNew plan.' });
    const md = (await tool('read_document', { document_id: state.docId })).data.markdown;
    expect(md).toBe('# Fresh start\n\nNew plan.');
  });

  test('link and unlink documents', async () => {
    const linked = await tool('link_document', { client_id: state.clientId, url: 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit', title: 'Old survey' });
    expect(linked.data.note).toContain('cannot open');
    const docs = (await tool('list_documents', { client_id: state.clientId })).data.documents;
    expect(docs.length).toBe(2);
    const unreadable = await tool('read_document', { document_id: linked.data.document.id });
    expect(unreadable.isError).toBe(true);
    const removed = await tool('unlink_document', { document_id: linked.data.document.id });
    expect(removed.data.note).toContain('still in Google Drive');
  });

  test('a Drive failure still saves the client once, with a clear warning', async () => {
    google.failFolders = true;
    const res = await tool('create_client', { name: 'Sam Rivera' });
    google.failFolders = false;
    expect(res.isError).toBe(false);
    expect(res.data.folder).toBeNull();
    expect(res.data.warning).toContain('Do not create the client again');
    expect(res.data.warning).toContain('has not been used in project');
    const doc = await tool('create_document', { client_id: res.data.client.id, title: 'Rivera notes', content_markdown: 'Hello' });
    expect(doc.isError).toBe(false);
    const client = (await tool('get_client', { client_id: res.data.client.id })).data.client;
    expect(client.drive_folder_id).toBeTruthy();
  });

  test('only web links can be saved', async () => {
    const res = await tool('link_document', { client_id: state.clientId, url: 'javascript:alert(1)' });
    expect(res.isError).toBe(true);
  });

  test('bad arguments come back as tool errors', async () => {
    const res = await tool('create_client', {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain('"name"');
    const unknown = await mcp('tools/call', { name: 'nope', arguments: {} });
    expect(unknown.body.error.code).toBe(-32602);
  });

  test('refresh token rotates', async () => {
    const res = await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: state.refreshToken!, client_id: state.bocClient! }) });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as any;
    const again = await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: state.refreshToken!, client_id: state.bocClient! }) });
    expect(again.status).toBe(400);
    state.accessToken = tokens.access_token;
    expect((await tool('connection_status', {})).data.google).toBe('connected');
  });

  test('expired Google access token is refreshed automatically', async () => {
    env.DB.raw.exec("DELETE FROM app_state WHERE key = 'google:access'");
    const res = await tool('get_client', { client_id: state.clientId });
    expect(res.isError).toBe(false);
    const doc = await tool('read_document', { document_id: state.docId });
    expect(doc.isError).toBe(false);
  });
});

describe('Admin screens', () => {
  test('admin requires the owner to sign in', async () => {
    const res = await call('/admin');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/login?next=%2Fadmin');
    const back = await googleRoundTrip(await call('/admin/login?next=/admin/clients'));
    expect(back.headers.get('location')).toBe('/admin/clients');
    const cookies = back.headers.getSetCookie?.() ?? [back.headers.get('set-cookie')!];
    state.adminCookie = cookies.find((c) => c.startsWith('bo_session='))!.split(';')[0];
  });

  test('dashboard and client pages', async () => {
    const dash = await (await call('/admin', { headers: { cookie: state.adminCookie! } })).text();
    expect(dash).toContain('Connected to Drive');
    expect(dash).toContain('Jane Henderson');
    expect(dash).toContain('All <span class="n">');
    const filtered = await (await call('/admin?status=past', { headers: { cookie: state.adminCookie! } })).text();
    expect(filtered).not.toContain('Jane Henderson');
    const searched = await (await call('/admin?q=oak', { headers: { cookie: state.adminCookie! } })).text();
    expect(searched).toContain('Jane Henderson');
    const detail = await (await call(`/admin/clients/${state.clientId}`, { headers: { cookie: state.adminCookie! } })).text();
    expect(detail).toContain('Henderson - site notes');
    expect(detail).toContain('Gate code 4411');
  });

  test('add a client from the admin form', async () => {
    const res = await call('/admin/clients', {
      method: 'POST',
      headers: { cookie: state.adminCookie!, origin: BASE },
      body: new URLSearchParams({ name: 'Oakwood HOA', address: '1 Main St, Rye NY' }),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('msg=Client%20added');
    const folderNames = [...google.files.values()].map((f) => f.name);
    expect(folderNames).toContain('Oakwood HOA - 1 Main St');
  });

  test('cross-site form posts are blocked', async () => {
    const res = await call('/admin/clients', { method: 'POST', headers: { cookie: state.adminCookie!, origin: 'https://evil.example' }, body: new URLSearchParams({ name: 'x' }) });
    expect(res.status).toBe(403);
  });
});
