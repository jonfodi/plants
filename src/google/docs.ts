import type { Env } from '../env';
import { parseMarkdownForDocs } from '../lib/markdown';
import { googleJson } from './api';

const DOCS = 'https://docs.googleapis.com/v1/documents';

// --- Docs API document shape (the parts we read) ------------------------------

interface TextRun {
  content?: string;
  textStyle?: { bold?: boolean; italic?: boolean; link?: { url?: string } };
}
interface ParagraphElement {
  startIndex?: number;
  endIndex?: number;
  textRun?: TextRun;
}
interface Paragraph {
  elements?: ParagraphElement[];
  paragraphStyle?: { namedStyleType?: string };
  bullet?: { listId?: string; nestingLevel?: number };
}
interface TableCell {
  content?: StructuralElement[];
}
interface Table {
  tableRows?: { tableCells?: TableCell[] }[];
}
export interface StructuralElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: Paragraph;
  table?: Table;
  sectionBreak?: object;
}
export interface DocsDocument {
  documentId?: string;
  title?: string;
  body?: { content?: StructuralElement[] };
  lists?: Record<string, { listProperties?: { nestingLevels?: { glyphType?: string }[] } }>;
}

export class DocEditError extends Error {}

export function getDocument(env: Env, documentId: string): Promise<DocsDocument> {
  return googleJson<DocsDocument>(env, `${DOCS}/${encodeURIComponent(documentId)}`);
}

export async function batchUpdate(env: Env, documentId: string, requests: object[]): Promise<{ replies?: Record<string, unknown>[] }> {
  return googleJson(env, `${DOCS}/${encodeURIComponent(documentId)}:batchUpdate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requests }),
  });
}

// --- Reading -------------------------------------------------------------------

function headingLevel(paragraph: Paragraph | undefined): number | null {
  const style = paragraph?.paragraphStyle?.namedStyleType ?? '';
  if (style === 'TITLE') return 0;
  const match = /^HEADING_([1-6])$/.exec(style);
  return match ? Number(match[1]) : null;
}

function paragraphPlainText(paragraph: Paragraph): string {
  return (paragraph.elements ?? []).map((e) => e.textRun?.content ?? '').join('').replace(/\n$/, '');
}

function paragraphMarkdown(paragraph: Paragraph): string {
  let out = '';
  for (const element of paragraph.elements ?? []) {
    const run = element.textRun;
    if (!run?.content) continue;
    const raw = run.content.replace(/\n$/, '');
    if (!raw.trim()) {
      out += raw;
      continue;
    }
    const lead = raw.match(/^\s*/)![0];
    const trail = raw.match(/\s*$/)![0];
    let core = raw.trim();
    if (run.textStyle?.link?.url) core = `[${core}](${run.textStyle.link.url})`;
    if (run.textStyle?.bold) core = `**${core}**`;
    if (run.textStyle?.italic) core = `*${core}*`;
    out += lead + core + trail;
  }
  return out;
}

const ORDERED_GLYPHS = new Set(['DECIMAL', 'ZERO_DECIMAL', 'ALPHA', 'UPPER_ALPHA', 'ROMAN', 'UPPER_ROMAN']);

/** Renders a Google Doc as Markdown so Claude can read its structure. */
export function docToMarkdown(doc: DocsDocument): string {
  const blocks: { text: string; list: boolean }[] = [];
  for (const element of doc.body?.content ?? []) {
    if (element.paragraph) {
      const p = element.paragraph;
      const text = paragraphMarkdown(p);
      const level = headingLevel(p);
      if (p.bullet) {
        const nesting = p.bullet.nestingLevel ?? 0;
        const glyph = doc.lists?.[p.bullet.listId ?? '']?.listProperties?.nestingLevels?.[nesting]?.glyphType;
        const marker = glyph && ORDERED_GLYPHS.has(glyph) ? '1.' : '-';
        blocks.push({ text: `${'  '.repeat(nesting)}${marker} ${text}`, list: true });
      } else if (level !== null && text.trim()) {
        blocks.push({ text: `${'#'.repeat(Math.max(1, level))} ${text.trim()}`, list: false });
      } else if (text.trim()) {
        blocks.push({ text, list: false });
      }
    } else if (element.table) {
      const rows = (element.table.tableRows ?? []).map((row) =>
        (row.tableCells ?? []).map((cell) =>
          (cell.content ?? [])
            .map((c) => (c.paragraph ? paragraphPlainText(c.paragraph) : ''))
            .filter(Boolean)
            .join(' ')
            .replace(/\|/g, '\\|'),
        ),
      );
      if (rows.length) {
        const width = Math.max(...rows.map((r) => r.length));
        const fmt = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
        const lines = [fmt(rows[0]!), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...rows.slice(1).map(fmt)];
        blocks.push({ text: lines.join('\n'), list: false });
      }
    }
  }
  let out = '';
  blocks.forEach((block, i) => {
    if (i > 0) out += block.list && blocks[i - 1]!.list ? '\n' : '\n\n';
    out += block.text;
  });
  return out;
}

export function listHeadings(doc: DocsDocument): string[] {
  return (doc.body?.content ?? [])
    .filter((e) => e.paragraph && headingLevel(e.paragraph) !== null)
    .map((e) => paragraphPlainText(e.paragraph!).trim())
    .filter(Boolean);
}

// --- Writing -------------------------------------------------------------------

export type InsertionPoint = { strategy: 'after'; index: number } | { strategy: 'before'; index: number };

const normalise = (s: string) => s.replace(/^#+\s*/, '').replace(/[:\s]+$/, '').trim().toLowerCase();

/** Where new paragraphs go: at the end of the doc, or at the end of a heading's section. */
export function findInsertionPoint(doc: DocsDocument, target: { type: 'end' } | { type: 'after_heading'; heading: string }): InsertionPoint {
  const elements = doc.body?.content ?? [];
  const last = elements[elements.length - 1];
  if (!last?.paragraph || last.endIndex === undefined) throw new DocEditError('The document has an unexpected structure.');
  const atEnd: InsertionPoint = { strategy: 'after', index: last.endIndex - 1 };
  if (target.type === 'end') return atEnd;

  const wanted = normalise(target.heading);
  const idx = elements.findIndex((e) => e.paragraph && headingLevel(e.paragraph) !== null && normalise(paragraphPlainText(e.paragraph)) === wanted);
  if (idx === -1) {
    const headings = listHeadings(doc);
    throw new DocEditError(
      `No heading called "${target.heading}" in this document.${headings.length ? ` Headings: ${headings.map((h) => `"${h}"`).join(', ')}.` : ' It has no headings.'}`,
    );
  }
  const level = headingLevel(elements[idx]!.paragraph)!;
  for (let j = idx + 1; j < elements.length; j++) {
    const next = elements[j]!;
    const nextLevel = next.paragraph ? headingLevel(next.paragraph) : null;
    if (nextLevel !== null && nextLevel <= level) {
      const prev = elements[j - 1]!;
      if (prev.paragraph && prev.endIndex !== undefined) return { strategy: 'after', index: prev.endIndex - 1 };
      if (next.startIndex === undefined) throw new DocEditError('The document has an unexpected structure.');
      return { strategy: 'before', index: next.startIndex };
    }
  }
  return atEnd;
}

const BULLET_PRESETS = { bullet: 'BULLET_DISC_CIRCLE_SQUARE', numbered: 'NUMBERED_DECIMAL_ALPHA_ROMAN' } as const;

/** Builds Docs API requests that insert Markdown as styled paragraphs at the given point. */
export function buildInsertRequests(markdown: string, point: InsertionPoint): object[] {
  const lines = parseMarkdownForDocs(markdown);
  if (!lines.length) throw new DocEditError('There is no text to add.');
  const text = lines.map((l) => l.text).join('\n');

  const base = point.strategy === 'after' ? point.index + 1 : point.index;
  const requests: object[] = [
    { insertText: { location: { index: point.index }, text: point.strategy === 'after' ? `\n${text}` : `${text}\n` } },
  ];
  const all = { startIndex: base, endIndex: base + text.length };
  // New paragraphs inherit the style of where they were inserted, so reset them first.
  requests.push(
    { updateParagraphStyle: { range: all, paragraphStyle: { namedStyleType: 'NORMAL_TEXT' }, fields: 'namedStyleType' } },
    { deleteParagraphBullets: { range: all } },
    { updateTextStyle: { range: all, textStyle: {}, fields: 'bold,italic,link' } },
  );

  let offset = 0;
  let group: { kind: 'bullet' | 'numbered'; start: number; end: number } | null = null;
  const closeGroup = () => {
    if (group) {
      requests.push({ createParagraphBullets: { range: { startIndex: group.start, endIndex: group.end }, bulletPreset: BULLET_PRESETS[group.kind] } });
      group = null;
    }
  };

  for (const line of lines) {
    const start = base + offset;
    const end = start + line.text.length;
    if (line.kind === 'heading') {
      requests.push({
        updateParagraphStyle: { range: { startIndex: start, endIndex: end }, paragraphStyle: { namedStyleType: `HEADING_${line.level}` }, fields: 'namedStyleType' },
      });
    }
    if (line.kind === 'bullet' || line.kind === 'numbered') {
      if (group && group.kind === line.kind) group.end = end;
      else {
        closeGroup();
        group = { kind: line.kind, start, end };
      }
    } else {
      closeGroup();
    }
    for (const span of line.spans) {
      const range = { startIndex: start + span.start, endIndex: start + span.end };
      if (span.bold) requests.push({ updateTextStyle: { range, textStyle: { bold: true }, fields: 'bold' } });
      if (span.italic) requests.push({ updateTextStyle: { range, textStyle: { italic: true }, fields: 'italic' } });
      if (span.link) requests.push({ updateTextStyle: { range, textStyle: { link: { url: span.link } }, fields: 'link' } });
    }
    offset += line.text.length + 1;
  }
  closeGroup();
  return requests;
}

export async function insertMarkdown(env: Env, documentId: string, markdown: string, target: { type: 'end' } | { type: 'after_heading'; heading: string }): Promise<void> {
  const doc = await getDocument(env, documentId);
  const point = findInsertionPoint(doc, target);
  await batchUpdate(env, documentId, buildInsertRequests(markdown, point));
}

export async function replaceText(env: Env, documentId: string, find: string, replace: string, matchCase: boolean): Promise<number> {
  const result = await batchUpdate(env, documentId, [{ replaceAllText: { containsText: { text: find, matchCase }, replaceText: replace } }]);
  const reply = result.replies?.[0] as { replaceAllText?: { occurrencesChanged?: number } } | undefined;
  return reply?.replaceAllText?.occurrencesChanged ?? 0;
}
