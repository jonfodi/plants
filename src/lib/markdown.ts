import { marked } from 'marked';
import { esc } from './http';

/** Full Markdown → HTML, used when Google converts an upload into a Google Doc. */
export function markdownToHtml(markdown: string, title?: string): string {
  const body = marked.parse(markdown, { async: false, gfm: true }) as string;
  return `<!doctype html><html><head><meta charset="utf-8">${title ? `<title>${esc(title)}</title>` : ''}</head><body>${body}</body></html>`;
}

// ---------------------------------------------------------------------------
// A small Markdown reader for inserting into an existing Google Doc through the Docs API.
// Supports headings, bullet and numbered lists, paragraphs, **bold**, *italic* and [links](url).

export interface InlineSpan {
  start: number;
  end: number;
  bold?: boolean;
  italic?: boolean;
  link?: string;
}

export interface DocLine {
  kind: 'heading' | 'bullet' | 'numbered' | 'paragraph';
  level?: number;
  text: string;
  spans: InlineSpan[];
}

// Characters the Docs API refuses in inserted text.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function parseInline(source: string): { text: string; spans: InlineSpan[] } {
  let text = '';
  const spans: InlineSpan[] = [];
  let i = 0;

  const pushInner = (inner: string, style: Omit<InlineSpan, 'start' | 'end'>) => {
    const parsed = parseInline(inner);
    const start = text.length;
    for (const s of parsed.spans) spans.push({ ...s, start: s.start + start, end: s.end + start });
    text += parsed.text;
    if (parsed.text.length > 0) spans.push({ start, end: text.length, ...style });
  };

  while (i < source.length) {
    const ch = source[i]!;
    const rest = source.slice(i);

    if (ch === '\\' && i + 1 < source.length) {
      text += source[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      if (close > i + 1) {
        text += source.slice(i + 1, close);
        i = close + 1;
        continue;
      }
    }
    if (rest.startsWith('**') || rest.startsWith('__')) {
      const marker = rest.slice(0, 2);
      const close = source.indexOf(marker, i + 2);
      if (close > i + 2) {
        pushInner(source.slice(i + 2, close), { bold: true });
        i = close + 2;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const prev = source[i - 1] ?? ' ';
      const opensWord = ch === '*' || !/[A-Za-z0-9]/.test(prev);
      const close = source.indexOf(ch, i + 1);
      if (opensWord && close > i + 1 && source[i + 1] !== ' ' && source[close - 1] !== ' ') {
        const after = source[close + 1] ?? ' ';
        if (ch === '*' || !/[A-Za-z0-9]/.test(after)) {
          pushInner(source.slice(i + 1, close), { italic: true });
          i = close + 1;
          continue;
        }
      }
    }
    if (ch === '[') {
      const mid = source.indexOf('](', i + 1);
      const close = mid > i ? source.indexOf(')', mid + 2) : -1;
      if (mid > i && close > mid + 2) {
        const url = source.slice(mid + 2, close).trim();
        if (/^(https?:|mailto:)/i.test(url)) {
          pushInner(source.slice(i + 1, mid), { link: url });
          i = close + 1;
          continue;
        }
      }
    }
    text += ch;
    i++;
  }
  return { text, spans };
}

export function parseMarkdownForDocs(markdown: string): DocLine[] {
  const lines: DocLine[] = [];
  let inFence = false;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      const { text, spans } = parseInline(paragraph.join(' '));
      if (text.trim()) lines.push({ kind: 'paragraph', text, spans });
      paragraph = [];
    }
  };

  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.replace(CONTROL_CHARS, '').replace(/\s+$/, '');

    if (/^\s*(```|~~~)/.test(line)) {
      flushParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (line.trim()) lines.push({ kind: 'paragraph', text: line, spans: [] });
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushParagraph(); // horizontal rule
      continue;
    }
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) continue; // table separator row

    let match: RegExpExecArray | null;
    if ((match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      flushParagraph();
      const { text, spans } = parseInline(match[2]!);
      if (text.trim()) lines.push({ kind: 'heading', level: match[1]!.length, text, spans });
      continue;
    }
    if ((match = /^\s*[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line))) {
      flushParagraph();
      const { text, spans } = parseInline(match[1]!);
      if (text.trim()) lines.push({ kind: 'bullet', text, spans });
      continue;
    }
    if ((match = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      flushParagraph();
      const { text, spans } = parseInline(match[1]!);
      if (text.trim()) lines.push({ kind: 'numbered', text, spans });
      continue;
    }
    if ((match = /^\s*>\s?(.*)$/.exec(line))) {
      flushParagraph();
      const { text, spans } = parseInline(match[1]!);
      if (text.trim()) lines.push({ kind: 'paragraph', text, spans });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushParagraph();
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
      const { text, spans } = parseInline(cells.join('  |  '));
      lines.push({ kind: 'paragraph', text, spans });
      continue;
    }
    paragraph.push(line.trim());
  }
  flushParagraph();
  return lines;
}
