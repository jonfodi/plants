import type { Env } from './env';
import { registerAdminRoutes } from './admin/routes';
import { page } from './admin/layout';
import { googleCallback } from './auth/google-signin';
import { esc, html } from './lib/http';
import { Router } from './lib/router';
import { handleMcp } from './mcp/server';
import {
  CORS_HEADERS,
  authenticateBearer,
  authorizationServerMetadata,
  authorizeGet,
  authorizePost,
  protectedResourceMetadata,
  register,
  token,
  unauthorized,
} from './oauth/server';

const router = new Router();

// OAuth discovery for the Claude connector
for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) router.get(path, protectedResourceMetadata);
for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration']) {
  router.get(path, authorizationServerMetadata);
}
router.post('/register', register);
router.get('/authorize', authorizeGet);
router.post('/authorize', authorizePost);
router.post('/token', token);
router.get('/auth/google/callback', googleCallback);

// MCP endpoint
router.on('POST', '/mcp', async (c) => {
  const info = await authenticateBearer(c.request, c.env);
  if (!info) return unauthorized(c.url, c.request.headers.has('authorization'));
  return handleMcp(c.request, c.env, info);
});
router.get('/mcp', async (c) => {
  const info = await authenticateBearer(c.request, c.env);
  if (!info) return unauthorized(c.url, c.request.headers.has('authorization'));
  return handleMcp(c.request, c.env, info);
});

registerAdminRoutes(router);

// Public pages (the booking page arrives in Phase 3)
router.get('/', (c) => {
  const name = esc(c.env.BUSINESS_NAME ?? 'Planting');
  return html(
    page(
      c.env.BUSINESS_NAME ?? 'Planting',
      `<div class="card panel pad"><h1>${name}</h1>
        <p>${name} designs, plants and looks after gardens, from a first consultation through to regular maintenance.</p>
        <p>Online consultation booking is coming soon. In the meantime, email <a href="mailto:${esc(c.env.OWNER_EMAIL)}">${esc(c.env.OWNER_EMAIL)}</a>.</p>
        <p class="muted"><a href="/privacy">Privacy policy</a></p></div>`,
      { brand: c.env.BUSINESS_NAME },
    ),
  );
});

router.get('/privacy', (c) => {
  const name = esc(c.env.BUSINESS_NAME ?? 'Planting');
  const email = esc(c.env.OWNER_EMAIL);
  return html(
    page(
      `Privacy policy | ${c.env.BUSINESS_NAME ?? 'Planting'}`,
      `<div class="card panel pad" style="max-width:720px">
      <h1>Privacy policy</h1>
      <p class="muted">Effective December 19, 2026</p>

      <h2>Who we are</h2>
      <p>${name} is a planting and garden care business. This website and its back office are run by ${name}. Contact: <a href="mailto:${email}">${email}</a>.</p>

      <h2>What we collect</h2>
      <p>When you ask us for a consultation or become a client, we keep your name, email address, phone number, property address, notes about your site (such as access details, sun and soil), and the documents we prepare for you, such as site notes and plans.</p>

      <h2>How we use it</h2>
      <p>Only to provide our services: arranging visits, preparing designs and proposals, carrying out and maintaining planting work, and contacting you about it. We do not sell your information or use it for advertising.</p>

      <h2>Google account data</h2>
      <p>The back office signs in with Google only for ${name}'s own account. It uses your Google email address to confirm it is the business owner signing in, and the Google Drive permission <code>drive.file</code> to create and edit the client folders and documents it makes in the owner's Drive. It cannot see any other files. Google sign-in tokens are stored encrypted and used for nothing else.</p>
      <p>Use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

      <h2>Who processes it for us</h2>
      <p>We use a small number of service providers to run our business: Google (Drive and Docs, where client documents are stored), Cloudflare (website hosting and database), and Anthropic's Claude (an AI assistant we may use to draft and update client documents). They process information only to provide those services.</p>

      <h2>How long we keep it</h2>
      <p>We keep client information while we work together and for as long as we reasonably need it for our records afterwards. You can ask us to see, correct or delete your information at any time by emailing <a href="mailto:${email}">${email}</a>.</p>

      <h2>Security</h2>
      <p>Information is sent over encrypted connections, and only ${name} can sign in to the back office.</p>

      <h2>Changes</h2>
      <p>If this policy changes, we will update this page and its effective date.</p>
      </div>`,
      { brand: c.env.BUSINESS_NAME },
    ),
  );
});
router.get('/robots.txt', () => new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain' } }));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    try {
      const response = await router.handle(request, env, ctx);
      return response ?? new Response('Not found', { status: 404 });
    } catch (error) {
      console.error('Unhandled error', error);
      const wantsJson = new URL(request.url).pathname.startsWith('/mcp') || request.headers.get('accept')?.includes('application/json');
      return wantsJson
        ? new Response(JSON.stringify({ error: 'server_error', error_description: 'Something went wrong' }), { status: 500, headers: { 'content-type': 'application/json', ...CORS_HEADERS } })
        : html(page('Something went wrong', '<div class="card panel pad"><h1>Something went wrong</h1><p>Check the Worker logs (<code>npm run logs</code>) for details.</p></div>'), 500);
    }
  },
};
