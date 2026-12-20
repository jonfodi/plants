import { clearSessionCookie, getSessionEmail } from '../auth/session';
import { startGoogleSignIn } from '../auth/google-signin';
import {
  CLIENT_STATUSES,
  addProperty,
  countClientsByStatus,
  createClient,
  ensureClientFolder,
  getClientDetails,
  searchClients,
  updateClient,
  type ClientListItem,
  type ClientStatus,
} from '../core/clients';
import { getDocumentRow, linkDocument, unlinkDocument } from '../core/documents';
import { UserError } from '../core/errors';
import { GoogleApiError } from '../google/api';
import { GoogleNotConnectedError, getConnection } from '../google/connection';
import { esc, html, readForm, redirect } from '../lib/http';
import type { RouteContext, Router } from '../lib/router';
import { origin } from '../oauth/server';
import { page, type DriveState } from './layout';

type Handler = (c: RouteContext, email: string) => Promise<Response>;

/** Requires the owner's session, checks POST origin, and turns known errors into a message on the page. */
function owner(handler: Handler) {
  return async (c: RouteContext): Promise<Response> => {
    const email = await getSessionEmail(c.request, c.env);
    if (!email) {
      if (c.request.method !== 'GET') return new Response('Sign in first', { status: 401 });
      return redirect(`/admin/login?next=${encodeURIComponent(c.url.pathname + c.url.search)}`);
    }
    if (c.request.method === 'POST') {
      const requestOrigin = c.request.headers.get('origin');
      if (requestOrigin && requestOrigin !== origin(c.url)) return new Response('Cross-site request blocked', { status: 403 });
    }
    try {
      return await handler(c, email);
    } catch (error) {
      if (error instanceof UserError || error instanceof GoogleNotConnectedError || error instanceof GoogleApiError) {
        const back = c.request.headers.get('referer');
        const target = back && back.startsWith(origin(c.url)) ? new URL(back) : new URL('/admin', c.url);
        target.searchParams.set('msg', error.message);
        return redirect(target.pathname + target.search);
      }
      throw error;
    }
  };
}

async function driveState(c: RouteContext): Promise<DriveState> {
  const connection = await getConnection(c.env);
  if (!connection) return 'none';
  return connection.error ? 'lost' : 'ok';
}

/** Renders an admin page with the top bar (brand + Drive status). */
async function shell(c: RouteContext, title: string, body: string): Promise<Response> {
  return html(page(title, body, { drive: await driveState(c), brand: c.env.BUSINESS_NAME, flash: c.url.searchParams.get('msg') }));
}

const withMsg = (path: string, msg: string) => `${path}${path.includes('?') ? '&' : '?'}msg=${encodeURIComponent(msg)}`;
const PLUS = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M7 2v10M2 7h10"/></svg>';
const SEARCH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.8"/><path d="M10.6 10.6 14 14"/></svg>';
const STATUS_LABEL: Record<string, string> = { lead: 'Lead', active: 'Active', past: 'Past' };

function fmtDate(iso: string): string {
  const d = new Date(iso);
  const sameYear = d.getUTCFullYear() === new Date().getUTCFullYear();
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'America/New_York' });
}

/** "Just now", "3 hours ago", "Yesterday", "4 days ago", then a date. */
function relTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return fmtDate(iso);
}

function statusDot(status: string): string {
  return `<span class="st ${esc(status)}"><i></i>${esc(STATUS_LABEL[status] ?? status)}</span>`;
}

function statusOptions(selected: string): string {
  return CLIENT_STATUSES.map((s) => `<option value="${s}"${s === selected ? ' selected' : ''}>${STATUS_LABEL[s]}</option>`).join('');
}

function clientTable(clients: ClientListItem[], emptyText: string): string {
  if (!clients.length) return `<p class="empty">${emptyText}</p>`;
  const rows = clients
    .map(
      (cl) => `<tr data-href="/admin/clients/${esc(cl.id)}">
        <td class="name"><a href="/admin/clients/${esc(cl.id)}">${esc(cl.name)}</a></td>
        <td>${statusDot(cl.status)}</td>
        <td class="hide-sm">${esc((cl.addresses ?? '').split(' | ')[0] ?? '')}</td>
        <td class="num hide-sm">${cl.doc_count}</td>
        <td class="when">${relTime(cl.updated_at)}</td></tr>`,
    )
    .join('');
  return `<table>
    <colgroup><col class="c-name" style="width:30%"><col class="c-status" style="width:14%"><col class="hide-sm" style="width:32%"><col class="hide-sm" style="width:10%"><col class="c-when" style="width:14%"></colgroup>
    <thead><tr><th>Client</th><th>Status</th><th class="hide-sm">Property</th><th class="hide-sm">Docs</th><th>Last updated</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

export function registerAdminRoutes(router: Router): void {
  router.get('/admin/login', async (c) => {
    const next = c.url.searchParams.get('next') ?? '/admin';
    return startGoogleSignIn(c, { kind: 'admin', returnTo: next.startsWith('/admin') ? next : '/admin' });
  });

  router.get('/admin/logout', (c) =>
    html(
      page('Signed out', '<div class="card panel pad"><h1>Signed out</h1><p><a href="/admin">Sign in again</a></p></div>', { brand: c.env.BUSINESS_NAME }),
      200,
      { 'set-cookie': clearSessionCookie() },
    ),
  );

  router.get(
    '/admin/connect-google',
    owner(async (c) => startGoogleSignIn(c, { kind: 'connect', returnTo: '/admin' })),
  );

  // Clients: the main screen.
  router.get(
    '/admin',
    owner(async (c) => {
      const q = (c.url.searchParams.get('q') ?? '').trim();
      const statusParam = c.url.searchParams.get('status') ?? '';
      const status = (CLIENT_STATUSES as readonly string[]).includes(statusParam) ? statusParam : '';
      const [clients, counts] = await Promise.all([searchClients(c.env, { query: q, status: status || null, limit: 200 }), countClientsByStatus(c.env, q)]);

      const tabLink = (key: string) => {
        const params = new URLSearchParams();
        if (key) params.set('status', key);
        if (q) params.set('q', q);
        const qs = params.toString();
        return `/admin${qs ? `?${qs}` : ''}`;
      };
      const tabs = [
        ['', 'All', counts.all],
        ['lead', 'Leads', counts.lead],
        ['active', 'Active', counts.active],
        ['past', 'Past', counts.past],
      ] as const;
      const tabHtml = tabs
        .map(([key, label, n]) => `<a class="tab" href="${tabLink(key)}"${key === status ? ' aria-current="page"' : ''}>${label} <span class="n">${n}</span></a>`)
        .join('');

      const emptyText = q
        ? `No clients match “${esc(q)}”. Try another name, email or address.`
        : counts.all === 0
          ? 'No clients yet. Add your first one, or ask Claude to create one.'
          : `No ${esc(STATUS_LABEL[status]?.toLowerCase() ?? '')} clients right now.`;

      return shell(
        c,
        'Clients',
        `<div class="head"><h1>Clients</h1><a class="btn" href="/admin/clients/new">${PLUS}Add client</a></div>
        <nav class="tabs" aria-label="Filter by status">${tabHtml}</nav>
        <form class="search" method="get" action="/admin" role="search">
          ${SEARCH}
          ${status ? `<input type="hidden" name="status" value="${esc(status)}">` : ''}
          <input type="search" name="q" value="${esc(q)}" placeholder="Search by name, email or address" aria-label="Search clients">
        </form>
        <div class="panel">${clientTable(clients, emptyText)}</div>`,
      );
    }),
  );

  router.get('/admin/clients', (c) => redirect(`/admin${c.url.search}`));

  router.get(
    '/admin/clients/new',
    owner(async (c) =>
      shell(
        c,
        'Add client',
        `<div class="head"><h1>Add client</h1></div>
        <div class="panel pad" style="margin-top:26px;max-width:640px">
          <form class="stack" method="post" action="/admin/clients">
            <label>Name <input class="field" name="name" required autofocus></label>
            <div class="grid2">
              <label>Email <input class="field" name="email" type="email"></label>
              <label>Phone <input class="field" name="phone"></label>
            </div>
            <label>Property address <input class="field" name="address"></label>
            <label>Lead source <input class="field" name="lead_source" placeholder="Referral, Google, Instagram"></label>
            <label>Notes <textarea class="field" name="notes"></textarea></label>
            <div class="row" style="display:flex;gap:10px;align-items:center"><button class="btn">Add client</button><a class="muted" href="/admin">Cancel</a></div>
          </form>
          <p class="muted" style="margin:16px 0 0;font-size:14px">A folder for this client is created in your Google Drive.</p>
        </div>`,
      ),
    ),
  );

  router.post(
    '/admin/clients',
    owner(async (c) => {
      const f = await readForm(c.request);
      const result = await createClient(c.env, { name: f.name ?? '', email: f.email, phone: f.phone, address: f.address, lead_source: f.lead_source, notes: f.notes });
      return redirect(withMsg(`/admin/clients/${result.client.id}`, result.warning ?? 'Client added and Drive folder created.'));
    }),
  );

  router.get(
    '/admin/clients/:id',
    owner(async (c) => {
      const { client, properties, documents, appointments } = await getClientDetails(c.env, c.params.id!);
      const folder = client.drive_folder_url
        ? `<a class="btn outline" href="${esc(client.drive_folder_url)}" target="_blank" rel="noopener">Open Drive folder</a>`
        : `<form method="post" action="/admin/clients/${esc(client.id)}/folder"><button class="btn outline">Create Drive folder</button></form>`;

      const docRows = documents
        .map(
          (d) => `<tr>
            <td class="title name"><a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.title)}</a></td>
            <td class="quiet hide-sm">${esc((d.mime_type ?? 'Link').replace('application/vnd.google-apps.', 'Google ').replace(/^Google document$/, 'Google Doc'))}</td>
            <td class="when">${relTime(d.added_at)}</td>
            <td class="right"><form method="post" action="/admin/documents/${esc(d.id)}/unlink"><button class="btn quiet" title="Removes the link. The file stays in Drive.">Unlink</button></form></td></tr>`,
        )
        .join('');
      const docs = documents.length
        ? `<table><colgroup><col style="width:52%"><col class="hide-sm" style="width:20%"><col style="width:16%"><col style="width:12%"></colgroup>
            <thead><tr><th>Title</th><th class="hide-sm">Type</th><th>Added</th><th></th></tr></thead><tbody>${docRows}</tbody></table>`
        : '<p class="empty">No documents yet. Ask Claude to write one, or paste a Drive link below.</p>';

      const props = properties.length
        ? `<ul class="props">${properties
            .map(
              (p) =>
                `<li><strong>${esc(p.address)}</strong>${p.access_notes ? `<span>Access: ${esc(p.access_notes)}</span>` : ''}${p.site_notes ? `<span>Site: ${esc(p.site_notes)}</span>` : ''}</li>`,
            )
            .join('')}</ul>`
        : '<p class="muted" style="margin:0 0 16px">No properties yet.</p>';

      const visits = appointments.length
        ? `<ul class="props">${appointments
            .map((a) => `<li><strong>${esc(a.type)}</strong><span>${esc(new Date(a.start_at).toLocaleString('en-US', { timeZone: 'America/New_York' }))} · ${esc(a.status)}</span></li>`)
            .join('')}</ul>`
        : '<p class="muted" style="margin:0">Visits will appear here once booking is set up.</p>';

      const contact = [client.email ? `<a href="mailto:${esc(client.email)}">${esc(client.email)}</a>` : '', client.phone ? esc(client.phone) : '']
        .filter(Boolean)
        .join('<span aria-hidden="true">·</span>');

      return shell(
        c,
        client.name,
        `<div class="head"><div><h1>${esc(client.name)}</h1><p class="sub">${statusDot(client.status)}${contact ? `<span>${contact}</span>` : ''}<span>Added ${fmtDate(client.created_at)}</span></p></div>${folder}</div>

        <div class="panel" style="margin-top:28px">
          <div class="panel-head"><h2>Documents</h2></div>
          ${docs}
          <form class="row" method="post" action="/admin/clients/${esc(client.id)}/documents" style="padding:12px 8px 8px;border-top:1px solid var(--hair)">
            <input class="field" name="url" placeholder="Paste a Google Drive or Docs link" required>
            <input class="field" name="title" placeholder="Title (optional)" style="flex:0 1 220px;min-width:160px">
            <button class="btn outline">Link</button>
          </form>
        </div>

        <div class="grid2">
          <div class="panel pad"><h2>Properties</h2>${props}
            <form class="stack" method="post" action="/admin/clients/${esc(client.id)}/properties">
              <label>Address <input class="field" name="address" required></label>
              <label>Access notes <input class="field" name="access_notes" placeholder="Gate code, pets, parking"></label>
              <label>Site notes <textarea class="field" name="site_notes" placeholder="Sun, soil, irrigation"></textarea></label>
              <div><button class="btn outline">Add property</button></div>
            </form>
          </div>
          <div>
            <div class="panel pad"><h2>Details</h2>
              <form class="stack" method="post" action="/admin/clients/${esc(client.id)}">
                <label>Name <input class="field" name="name" value="${esc(client.name)}" required></label>
                <div class="grid2">
                  <label>Email <input class="field" name="email" type="email" value="${esc(client.email ?? '')}"></label>
                  <label>Phone <input class="field" name="phone" value="${esc(client.phone ?? '')}"></label>
                </div>
                <div class="grid2">
                  <label>Status <select class="field" name="status">${statusOptions(client.status)}</select></label>
                  <label>Lead source <input class="field" name="lead_source" value="${esc(client.lead_source ?? '')}"></label>
                </div>
                <label>Notes <textarea class="field" name="notes">${esc(client.notes ?? '')}</textarea></label>
                <div><button class="btn">Save</button></div>
              </form>
            </div>
            <div class="panel pad"><h2>Visits</h2>${visits}</div>
          </div>
        </div>`,
      );
    }),
  );

  router.post(
    '/admin/clients/:id',
    owner(async (c) => {
      const f = await readForm(c.request);
      await updateClient(c.env, c.params.id!, {
        name: f.name,
        email: f.email ?? null,
        phone: f.phone ?? null,
        status: f.status as ClientStatus,
        lead_source: f.lead_source ?? null,
        notes: f.notes ?? null,
      });
      return redirect(withMsg(`/admin/clients/${c.params.id}`, 'Saved.'));
    }),
  );

  router.post(
    '/admin/clients/:id/properties',
    owner(async (c) => {
      const f = await readForm(c.request);
      await addProperty(c.env, c.params.id!, { address: f.address ?? '', access_notes: f.access_notes, site_notes: f.site_notes });
      return redirect(withMsg(`/admin/clients/${c.params.id}`, 'Property added.'));
    }),
  );

  router.post(
    '/admin/clients/:id/folder',
    owner(async (c) => {
      await ensureClientFolder(c.env, c.params.id!);
      return redirect(withMsg(`/admin/clients/${c.params.id}`, 'Drive folder ready.'));
    }),
  );

  router.post(
    '/admin/clients/:id/documents',
    owner(async (c) => {
      const f = await readForm(c.request);
      const result = await linkDocument(c.env, { client_id: c.params.id!, url: f.url ?? '', title: f.title });
      return redirect(withMsg(`/admin/clients/${c.params.id}`, result.note ?? 'Document linked.'));
    }),
  );

  router.post(
    '/admin/documents/:id/unlink',
    owner(async (c) => {
      const doc = await getDocumentRow(c.env, c.params.id!);
      await unlinkDocument(c.env, doc.id);
      return redirect(withMsg(`/admin/clients/${doc.client_id}`, `Unlinked "${doc.title}". The file is still in Drive.`));
    }),
  );
}
