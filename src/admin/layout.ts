import { esc } from '../lib/http';

/** Drive connection as shown in the top bar. */
export type DriveState = 'ok' | 'lost' | 'none';

const FONTS = [
  'https://cdn.jsdelivr.net/npm/@fontsource/nunito-sans@5/300.css',
  'https://cdn.jsdelivr.net/npm/@fontsource/nunito-sans@5/400.css',
  'https://cdn.jsdelivr.net/npm/@fontsource/nunito-sans@5/600.css',
  'https://cdn.jsdelivr.net/npm/@fontsource/fraunces@5/300.css',
  'https://cdn.jsdelivr.net/npm/@fontsource-variable/fraunces@5/full.css',
];

// Frosted-glass grain for panels.
const GRAIN =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .06 0'/%3E%3C/filter%3E%3Crect width='160' height='160' filter='url(%23n)'/%3E%3C/svg%3E\")";

const styles = `
  :root {
    --moss: #4C6B45; --moss-deep: #34492F; --sprout: #A9CF7F; --stone: #ABB3A6;
    --ink: #2B3627; --ink-soft: #4A5844; --muted: #7C8977; --hair: rgba(76,107,69,.14);
    --ok: #4FAF5E; --ok-ink: #2F6B37; --bad: #D0503F; --bad-ink: #9A2D1F;
    --display: 'Fraunces Variable', 'Fraunces', Georgia, serif;
    --display-axes: "SOFT" 100, "WONK" 0, "opsz" 72;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; }
  html { background: #D6DFD0; }
  body {
    min-height: 100vh; color: var(--ink);
    font: 400 15px/1.5 'Nunito Sans', 'Helvetica Neue', Arial, sans-serif;
    background: linear-gradient(180deg, #E9EEEC 0, #E2E9E2 280px, #DCE4D6 620px, #D6DFD0 100%);
    -webkit-font-smoothing: antialiased;
  }
  button, input, select, textarea { font: inherit; color: inherit; }
  a { color: var(--moss); }
  :focus-visible { outline: 2px solid var(--moss); outline-offset: 3px; }
  .room { position: relative; min-height: 100vh; overflow: hidden; padding: 0 clamp(16px, 4vw, 56px) 80px; isolation: isolate; }
  .room::before { content: ''; position: absolute; z-index: -1; left: -10%; right: -10%; top: -140px; height: 520px; pointer-events: none;
    background: radial-gradient(45% 55% at 28% 40%, rgba(255,255,255,.8), transparent 70%), radial-gradient(40% 50% at 76% 28%, rgba(255,255,255,.65), transparent 70%); }
  .wrap { max-width: 1080px; margin: 0 auto; }

  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 26px 0 0; }
  .brand { font-family: var(--display); font-variation-settings: var(--display-axes); font-size: 19px; font-weight: 420; color: var(--moss-deep); text-decoration: none; line-height: 1.2; }

  .status { display: inline-flex; align-items: center; gap: 9px; height: 34px; padding: 0 12px; margin-right: -12px; border-radius: 8px;
    font-size: 14px; font-weight: 600; color: var(--ok-ink); white-space: nowrap; text-decoration: none; }
  .status:hover { background: rgba(255,255,255,.5); }
  .status svg { width: 14px; height: 14px; opacity: 0; transition: opacity .2s ease; }
  .status:hover svg, .status:focus-visible svg { opacity: .75; }
  .dot { position: relative; width: 8px; height: 8px; border-radius: 50%; background: var(--ok); flex: none; }
  .dot::after { content: ''; position: absolute; inset: 0; border-radius: 50%; background: var(--ok); animation: breathe 2.8s ease-out infinite; }
  @keyframes breathe { 0% { transform: scale(1); opacity: .7; } 80%, 100% { transform: scale(3); opacity: 0; } }
  .status.lost { color: var(--bad-ink); background: rgba(253, 228, 221, .85); margin-right: 0; }
  .status.lost .dot, .status.lost .dot::after { background: var(--bad); }
  .status.lost .dot::after { animation-duration: 1.3s; }
  .status.lost svg { opacity: .75; }

  .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; padding-top: 56px; flex-wrap: wrap; }
  h1 { margin: 0; font-family: var(--display); font-variation-settings: var(--display-axes); font-size: 48px; font-weight: 330; letter-spacing: -.01em; line-height: 1.05; color: var(--moss-deep); }
  h2 { margin: 0 0 12px; font-size: 17px; font-weight: 600; color: var(--moss-deep); }
  .sub { margin: 10px 0 0; color: var(--muted); font-size: 14px; display: flex; gap: 14px; flex-wrap: wrap; align-items: center; }

  .btn { height: 40px; padding: 0 16px; border-radius: 8px; border: 0; cursor: pointer; white-space: nowrap; font-size: 15px; font-weight: 600;
    display: inline-flex; align-items: center; gap: 8px; color: #F4F8F0; background: var(--moss); text-decoration: none; }
  .btn:hover { background: var(--moss-deep); }
  .btn svg { width: 14px; height: 14px; }
  .btn.outline { color: var(--moss-deep); background: rgba(255,255,255,.35); border: 1px solid rgba(76,107,69,.4); }
  .btn.outline:hover { background: rgba(255,255,255,.75); }
  .btn.quiet { height: 32px; padding: 0 10px; font-size: 13px; font-weight: 600; color: var(--muted); background: transparent; }
  .btn.quiet:hover { color: var(--bad-ink); background: rgba(253, 228, 221, .7); }

  .tabs { display: flex; gap: 28px; flex-wrap: wrap; margin-top: 26px; border-bottom: 1px solid var(--hair); }
  .tab { padding: 0 0 12px; display: inline-flex; align-items: baseline; gap: 6px; color: var(--muted); font-size: 15px; position: relative; text-decoration: none; }
  .tab .n { font-size: 13px; font-variant-numeric: tabular-nums; }
  .tab:hover { color: var(--ink-soft); }
  .tab[aria-current="page"] { color: var(--moss-deep); }
  .tab[aria-current="page"]::after { content: ''; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: var(--moss); border-radius: 2px; }

  .search { position: relative; margin: 18px 0 14px; }
  .search svg { position: absolute; left: 14px; top: 50%; width: 16px; height: 16px; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
  .field, .search input { width: 100%; height: 44px; padding: 0 14px; font-size: 15px; border-radius: 10px;
    background: rgba(255,255,255,.55); border: 1px solid rgba(255,255,255,.9); box-shadow: inset 0 1px 2px rgba(52,73,47,.06); }
  .search input { padding-left: 40px; }
  textarea.field { height: auto; min-height: 96px; padding: 10px 14px; resize: vertical; }
  select.field { appearance: auto; }
  .field::placeholder, .search input::placeholder { color: var(--muted); }

  .panel { position: relative; border-radius: 16px; padding: 6px 10px 8px; margin-bottom: 18px;
    background: ${GRAIN}, linear-gradient(180deg, rgba(255,255,255,.72), rgba(255,255,255,.5) 40%, rgba(255,255,255,.58));
    border: 1px solid rgba(255,255,255,.75); border-top-color: rgba(255,255,255,.98); border-bottom-color: rgba(255,255,255,.5);
    box-shadow: inset 0 1px 0 rgba(255,255,255,.9), 0 1px 0 rgba(76,107,69,.06), 0 36px 60px -48px rgba(52,73,47,.5);
    backdrop-filter: blur(12px) saturate(1.1); -webkit-backdrop-filter: blur(12px) saturate(1.1); }
  .panel.pad { padding: 20px 22px; }
  .panel-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 8px 4px; }
  .panel-head h2 { margin: 0; }

  table { width: 100%; border-collapse: separate; border-spacing: 0; table-layout: fixed; }
  th { text-align: left; font-weight: 400; font-size: 13px; color: var(--muted); padding: 12px 18px 10px; }
  td { padding: 0 18px; height: 60px; vertical-align: middle; color: var(--ink-soft); border-top: 1px solid var(--hair); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  td.name { font-size: 16px; font-weight: 600; color: var(--ink); }
  td.name a, td.title a { color: inherit; text-decoration: none; }
  td.name a:hover, td.title a:hover { text-decoration: underline; text-decoration-color: var(--sprout); text-decoration-thickness: 2px; text-underline-offset: 4px; }
  td.num, td.when { font-variant-numeric: tabular-nums; }
  td.when, td.quiet { color: var(--muted); }
  td.right { text-align: right; }
  tr[data-href] { cursor: pointer; }
  tbody tr:hover td { background: rgba(255,255,255,.55); }
  tbody tr:hover td:first-child { border-radius: 10px 0 0 10px; } tbody tr:hover td:last-child { border-radius: 0 10px 10px 0; }
  .st { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; }
  .st i { width: 7px; height: 7px; border-radius: 50%; background: var(--stone); }
  .st.lead i { background: var(--sprout); } .st.active i { background: var(--moss); }
  .empty { padding: 34px 18px; color: var(--muted); margin: 0; }

  .flash + .head { padding-top: 34px; }
  .flash { margin: 22px 0 0; padding: 12px 16px; border-radius: 10px; background: rgba(255,255,255,.6); border: 1px solid rgba(255,255,255,.9); color: var(--ink-soft); }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
  form.stack { display: grid; gap: 14px; }
  form.row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  form.row .field { flex: 1; min-width: 200px; width: auto; }
  label { display: grid; gap: 6px; font-size: 13px; color: var(--muted); }
  .props { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 12px; }
  .props li { padding-bottom: 12px; border-bottom: 1px solid var(--hair); }
  .props strong { display: block; color: var(--ink); font-weight: 600; }
  .props span { display: block; color: var(--muted); font-size: 14px; }
  .muted { color: var(--muted); }
  code { font-size: .92em; background: rgba(255,255,255,.6); padding: 1px 6px; border-radius: 6px; }
  .foot { margin-top: 30px; font-size: 13px; color: var(--muted); }
  .foot a { color: inherit; }
  .card { max-width: 560px; margin: 72px auto 0; }
  .card h1 { font-size: 36px; margin-bottom: 14px; }
  .card p { color: var(--ink-soft); }

  @media (max-width: 760px) {
    .hide-sm { display: none; }
    .head { padding-top: 40px; } h1 { font-size: 38px; } .tabs { gap: 20px; }
    .grid2 { grid-template-columns: 1fr; }
    th, td { padding-left: 12px; padding-right: 12px; }
    col.c-name { width: 48% !important; } col.c-status { width: 24% !important; } col.c-when { width: 28% !important; }
  }
  @media (prefers-reduced-motion: reduce) { .dot::after { animation: none; opacity: .35; transform: scale(2); } .status svg { transition: none; } }
`;

const REFRESH_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>';

function driveStatus(state: DriveState): string {
  const label = state === 'ok' ? 'Connected to Drive' : state === 'lost' ? 'Reconnect to Drive' : 'Connect to Drive';
  const title = state === 'ok' ? 'Reconnect Google Drive' : 'Connect Google Drive';
  return `<a class="status${state === 'ok' ? '' : ' lost'}" href="/admin/connect-google" title="${title}"><span class="dot" aria-hidden="true"></span>${label}${REFRESH_ICON}</a>`;
}

export interface PageOptions {
  /** Show the admin top bar with this Drive state. */
  drive?: DriveState;
  brand?: string;
  flash?: string | null;
}

export function page(title: string, body: string, options: PageOptions = {}): string {
  const brand = esc(options.brand ?? 'Back office');
  const top =
    options.drive !== undefined
      ? `<header class="topbar"><a class="brand" href="/admin">${brand}</a>${driveStatus(options.drive)}</header>`
      : `<header class="topbar"><span class="brand">${brand}</span></header>`;
  const flash = options.flash ? `<div class="flash" role="status">${esc(options.flash)}</div>` : '';
  const foot = options.drive !== undefined ? `<p class="foot"><a href="/admin/logout">Sign out</a></p>` : '';
  const fonts = FONTS.map((href) => `<link rel="stylesheet" href="${href}">`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>${fonts}<style>${styles}</style></head><body><div class="room"><div class="wrap">${top}${flash}${body}${foot}</div></div><script>document.addEventListener('click',function(e){var r=e.target.closest('tr[data-href]');if(r&&!e.target.closest('a,button,form'))location.href=r.dataset.href;});</script></body></html>`;
}

export function messagePage(title: string, message: string, status = 400): Response {
  return new Response(page(title, `<div class="card panel pad"><h1>${esc(title)}</h1><p>${esc(message)}</p></div>`), {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' },
  });
}
