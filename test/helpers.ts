// Local stand-ins for Cloudflare D1 and the Google APIs, used only by tests.
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// D1 on top of bun:sqlite

class Statement {
  constructor(
    private db: Database,
    private sql: string,
    private values: unknown[] = [],
  ) {}
  bind(...values: unknown[]) {
    return new Statement(this.db, this.sql, values.map((v) => (v === undefined ? null : v)));
  }
  private exec() {
    const q = this.db.query(this.sql);
    return q.all(...(this.values as never[])) as Record<string, unknown>[];
  }
  async first<T>() {
    return ((this.exec()[0] ?? null) as T) ?? null;
  }
  async all<T>() {
    return { results: this.exec() as T[], success: true, meta: {} };
  }
  async run<T>() {
    const q = this.db.query(this.sql);
    const info = q.run(...(this.values as never[]));
    return { results: [] as T[], success: true, meta: { changes: info.changes } };
  }
  runSync() {
    return this.exec();
  }
}

export function createD1() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  const dir = join(import.meta.dir, '..', 'migrations');
  for (const file of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, file), 'utf8'));
  return {
    raw: db,
    prepare: (sql: string) => new Statement(db, sql),
    async batch(statements: Statement[]) {
      const results: unknown[] = [];
      db.transaction(() => {
        for (const s of statements) results.push({ results: s.runSync(), success: true, meta: {} });
      })();
      return results;
    },
  };
}

// ---------------------------------------------------------------------------
// Fake Google: OAuth, Drive and Docs

interface FakeParagraph {
  text: string;
  style: string;
  bullet: string | null;
}
interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  html?: string;
  paragraphs?: FakeParagraph[];
}

function htmlToParagraphs(html: string): FakeParagraph[] {
  const out: FakeParagraph[] = [];
  const body = html.replace(/[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*/, '');
  const re = /<(h[1-6]|p|li)>([\s\S]*?)<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const tag = m[1]!;
    const text = m[2]!.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    out.push({ text, style: tag.startsWith('h') ? `HEADING_${tag[1]}` : 'NORMAL_TEXT', bullet: tag === 'li' ? 'BULLET' : null });
  }
  return out.length ? out : [{ text: '', style: 'NORMAL_TEXT', bullet: null }];
}

export class FakeGoogle {
  files = new Map<string, FakeFile>();
  boldTexts: string[] = [];
  linkTexts: string[] = [];
  calls: string[] = [];
  email = 'owner@gmail.com';
  grantDrive = true;
  failFolders = false;
  private n = 0;

  private id(prefix: string) {
    return `${prefix}${String(++this.n).padStart(24, '0')}`;
  }

  private fileJson(f: FakeFile) {
    return { id: f.id, name: f.name, mimeType: f.mimeType, webViewLink: `https://drive.google.com/fake/${f.id}`, trashed: f.trashed };
  }

  private flat(f: FakeFile) {
    return f.paragraphs!.map((p) => p.text).join('\n') + '\n';
  }

  /** Index (1-based like the Docs API) → paragraph number. */
  private paragraphAt(f: FakeFile, index: number) {
    let pos = 1;
    for (let i = 0; i < f.paragraphs!.length; i++) {
      const end = pos + f.paragraphs![i]!.text.length + 1;
      if (index < end) return i;
      pos = end;
    }
    return f.paragraphs!.length - 1;
  }

  private paragraphsInRange(f: FakeFile, start: number, end: number) {
    const out: number[] = [];
    let pos = 1;
    f.paragraphs!.forEach((p, i) => {
      const pEnd = pos + p.text.length + 1;
      if (pos < end && pEnd > start) out.push(i);
      pos = pEnd;
    });
    return out;
  }

  documentJson(f: FakeFile) {
    const content: object[] = [{ startIndex: 0, endIndex: 1, sectionBreak: {} }];
    let pos = 1;
    for (const p of f.paragraphs!) {
      const end = pos + p.text.length + 1;
      content.push({
        startIndex: pos,
        endIndex: end,
        paragraph: {
          elements: [{ startIndex: pos, endIndex: end, textRun: { content: `${p.text}\n` } }],
          paragraphStyle: { namedStyleType: p.style },
          ...(p.bullet ? { bullet: { listId: p.bullet, nestingLevel: 0 } } : {}),
        },
      });
      pos = end;
    }
    return {
      documentId: f.id,
      title: f.name,
      body: { content },
      lists: { BULLET: { listProperties: { nestingLevels: [{ glyphType: 'GLYPH_TYPE_UNSPECIFIED' }] } }, NUMBERED: { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }] } } },
    };
  }

  private applyRequest(f: FakeFile, r: Record<string, any>): object {
    if (r.insertText) {
      const index = r.insertText.location.index as number;
      const text = r.insertText.text as string;
      const flat = this.flat(f);
      const offset = index - 1;
      if (offset < 0 || offset > flat.length - 1) throw new Error(`insertText index ${index} out of range`);
      const p = this.paragraphAt(f, index);
      const next = flat.slice(0, offset) + text + flat.slice(offset);
      const texts = next.slice(0, -1).split('\n');
      const added = texts.length - f.paragraphs!.length;
      const template = f.paragraphs![p]!;
      const paragraphs = [...f.paragraphs!];
      paragraphs.splice(p + 1, 0, ...Array.from({ length: added }, () => ({ ...template })));
      f.paragraphs = paragraphs.map((para, i) => ({ ...para, text: texts[i]! }));
      return {};
    }
    if (r.updateParagraphStyle) {
      const { startIndex, endIndex } = r.updateParagraphStyle.range;
      for (const i of this.paragraphsInRange(f, startIndex, endIndex)) f.paragraphs![i]!.style = r.updateParagraphStyle.paragraphStyle.namedStyleType;
      return {};
    }
    if (r.deleteParagraphBullets) {
      const { startIndex, endIndex } = r.deleteParagraphBullets.range;
      for (const i of this.paragraphsInRange(f, startIndex, endIndex)) f.paragraphs![i]!.bullet = null;
      return {};
    }
    if (r.createParagraphBullets) {
      const { startIndex, endIndex } = r.createParagraphBullets.range;
      const kind = String(r.createParagraphBullets.bulletPreset).startsWith('NUMBERED') ? 'NUMBERED' : 'BULLET';
      for (const i of this.paragraphsInRange(f, startIndex, endIndex)) f.paragraphs![i]!.bullet = kind;
      return {};
    }
    if (r.updateTextStyle) {
      const { startIndex, endIndex } = r.updateTextStyle.range;
      const text = this.flat(f).slice(startIndex - 1, endIndex - 1);
      if (r.updateTextStyle.textStyle.bold) this.boldTexts.push(text);
      if (r.updateTextStyle.textStyle.link) this.linkTexts.push(text);
      return {};
    }
    if (r.replaceAllText) {
      const find = r.replaceAllText.containsText.text as string;
      let count = 0;
      f.paragraphs = f.paragraphs!.map((p) => {
        const parts = p.text.split(find);
        count += parts.length - 1;
        return { ...p, text: parts.join(r.replaceAllText.replaceText) };
      });
      return { replaceAllText: { occurrencesChanged: count } };
    }
    throw new Error(`Unsupported request ${Object.keys(r)[0]}`);
  }

  install() {
    const original = globalThis.fetch;
    const self = this;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      const method = request.method;
      self.calls.push(`${method} ${url.host}${url.pathname}`);
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

      if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
        const form = new URLSearchParams(await request.text());
        if (form.get('client_secret') !== 'gsecret') return json({ error: 'invalid_client' }, 401);
        const scope = `openid https://www.googleapis.com/auth/userinfo.email${self.grantDrive ? ' https://www.googleapis.com/auth/drive.file' : ''}`;
        if (form.get('grant_type') === 'authorization_code') return json({ access_token: `ga_${++self.n}`, expires_in: 3599, refresh_token: 'gr_refresh', scope, token_type: 'Bearer' });
        if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'gr_refresh') return json({ access_token: `ga_${++self.n}`, expires_in: 3599, scope });
        return json({ error: 'invalid_grant' }, 400);
      }
      if (url.host === 'openidconnect.googleapis.com') return json({ email: self.email, email_verified: true });

      const auth = request.headers.get('authorization') ?? '';
      if (!auth.startsWith('Bearer ga_')) return json({ error: { message: 'Invalid Credentials' } }, 401);

      if (url.host === 'www.googleapis.com' && url.pathname === '/drive/v3/files' && method === 'POST') {
        if (self.failFolders) return json({ error: { message: 'Google Drive API has not been used in project 123 before or it is disabled.' } }, 403);
        const body = (await request.json()) as { name: string; mimeType: string; parents?: string[] };
        const f: FakeFile = { id: self.id('fold'), name: body.name, mimeType: body.mimeType, parents: body.parents ?? ['root'], trashed: false };
        self.files.set(f.id, f);
        return json(self.fileJson(f));
      }
      let m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (url.host === 'www.googleapis.com' && m) {
        const f = self.files.get(decodeURIComponent(m[1]!));
        if (!f) return json({ error: { message: 'File not found' } }, 404);
        if (method === 'PATCH') {
          const body = (await request.json()) as { name?: string };
          if (body.name) f.name = body.name;
        }
        return json(self.fileJson(f));
      }
      if (url.host === 'www.googleapis.com' && url.pathname === '/upload/drive/v3/files' && method === 'POST') {
        const text = await request.text();
        const boundary = /boundary=(.+)$/.exec(request.headers.get('content-type') ?? '')![1]!;
        const parts = text.split(`--${boundary}`).filter((p) => p.includes('\r\n\r\n'));
        const meta = JSON.parse(parts[0]!.split('\r\n\r\n')[1]!.trim());
        const htmlBody = parts[1]!.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
        const f: FakeFile = { id: self.id('doc'), name: meta.name, mimeType: meta.mimeType, parents: meta.parents, trashed: false, html: htmlBody, paragraphs: htmlToParagraphs(htmlBody) };
        self.files.set(f.id, f);
        return json(self.fileJson(f));
      }
      m = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (url.host === 'www.googleapis.com' && m && method === 'PATCH') {
        const f = self.files.get(m[1]!)!;
        f.html = await request.text();
        f.paragraphs = htmlToParagraphs(f.html);
        return json(self.fileJson(f));
      }
      m = /^\/v1\/documents\/([^/:]+)(:batchUpdate)?$/.exec(url.pathname);
      if (url.host === 'docs.googleapis.com' && m) {
        const f = self.files.get(m[1]!);
        if (!f) return json({ error: { message: 'Requested entity was not found.' } }, 404);
        if (!m[2]) return json(self.documentJson(f));
        const body = (await request.json()) as { requests: Record<string, unknown>[] };
        const replies = body.requests.map((r) => self.applyRequest(f, r));
        return json({ documentId: f.id, replies });
      }
      return original(input, init);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }
}
