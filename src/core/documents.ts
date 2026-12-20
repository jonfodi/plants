import type { Env } from '../env';
import { DocEditError, docToMarkdown, getDocument, insertMarkdown, listHeadings, replaceText } from '../google/docs';
import { GOOGLE_DOC_MIME, createDocFromMarkdown, getFile, parseDriveFileId, replaceDocContent } from '../google/drive';
import { newId, nowIso } from '../lib/http';
import { ensureClientFolder, getClientRow, type DocumentRow } from './clients';
import { UserError } from './errors';

export async function getDocumentRow(env: Env, documentId: string): Promise<DocumentRow> {
  const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(documentId).first<DocumentRow>();
  if (!row) throw new UserError(`No document with id ${documentId}. Use list_documents or get_client to find it.`);
  return row;
}

export async function listDocuments(env: Env, clientId: string): Promise<DocumentRow[]> {
  await getClientRow(env, clientId);
  const result = await env.DB.prepare('SELECT * FROM documents WHERE client_id = ? ORDER BY added_at DESC').bind(clientId).all<DocumentRow>();
  return result.results;
}

async function insertDocumentRow(env: Env, row: Omit<DocumentRow, 'id' | 'added_at'>): Promise<DocumentRow> {
  const doc: DocumentRow = { ...row, id: newId('doc'), added_at: nowIso() };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO documents (id, client_id, title, drive_file_id, url, mime_type, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
      doc.id,
      doc.client_id,
      doc.title,
      doc.drive_file_id,
      doc.url,
      doc.mime_type,
      doc.added_at,
    ),
    env.DB.prepare('UPDATE clients SET updated_at = ? WHERE id = ?').bind(doc.added_at, doc.client_id),
  ]);
  return doc;
}

/** Creates a Google Doc in the client's folder (making the folder if needed) and links it. */
export async function createDocument(env: Env, input: { client_id: string; title: string; content_markdown: string }): Promise<DocumentRow> {
  const title = input.title.trim();
  if (!title) throw new UserError('A document needs a title.');
  const folder = await ensureClientFolder(env, input.client_id);
  const file = await createDocFromMarkdown(env, title, input.content_markdown ?? '', folder.id);
  return insertDocumentRow(env, { client_id: input.client_id, title: file.name, drive_file_id: file.id, url: file.webViewLink, mime_type: file.mimeType });
}

function requireGoogleDoc(row: DocumentRow): string {
  if (!row.drive_file_id) throw new UserError('This document is a plain link, so it cannot be opened from here.');
  if (row.mime_type && row.mime_type !== GOOGLE_DOC_MIME) {
    throw new UserError(`"${row.title}" is not a Google Doc (${row.mime_type}). Only Google Docs can be read or edited.`);
  }
  return row.drive_file_id;
}

function notVisible(row: DocumentRow): UserError {
  return new UserError(
    `The app can't open "${row.title}". Right now only files this app created can be read or edited. Picking existing Drive files comes in the next build.`,
  );
}

export async function readDocument(env: Env, documentId: string): Promise<{ document: DocumentRow; markdown: string; headings: string[] }> {
  const row = await getDocumentRow(env, documentId);
  const fileId = requireGoogleDoc(row);
  const file = await getFile(env, fileId);
  if (!file) throw notVisible(row);
  const doc = await getDocument(env, fileId);
  return { document: row, markdown: docToMarkdown(doc), headings: listHeadings(doc) };
}

export type EditMode = 'append' | 'insert_after_heading' | 'replace_text' | 'rewrite';

export interface EditInput {
  document_id: string;
  mode: EditMode;
  content_markdown?: string;
  heading?: string;
  find?: string;
  replace?: string;
  match_case?: boolean;
}

export async function editDocument(env: Env, input: EditInput): Promise<{ document: DocumentRow; summary: string }> {
  const row = await getDocumentRow(env, input.document_id);
  const fileId = requireGoogleDoc(row);
  const file = await getFile(env, fileId);
  if (!file) throw notVisible(row);

  try {
    switch (input.mode) {
      case 'append': {
        if (!input.content_markdown?.trim()) throw new UserError('content_markdown is required to append.');
        await insertMarkdown(env, fileId, input.content_markdown, { type: 'end' });
        return { document: row, summary: `Added the new content at the end of "${row.title}".` };
      }
      case 'insert_after_heading': {
        if (!input.heading?.trim()) throw new UserError('heading is required for insert_after_heading.');
        if (!input.content_markdown?.trim()) throw new UserError('content_markdown is required.');
        await insertMarkdown(env, fileId, input.content_markdown, { type: 'after_heading', heading: input.heading });
        return { document: row, summary: `Added the new content at the end of the "${input.heading}" section of "${row.title}".` };
      }
      case 'replace_text': {
        if (!input.find) throw new UserError('find is required for replace_text.');
        const count = await replaceText(env, fileId, input.find, input.replace ?? '', input.match_case ?? true);
        return {
          document: row,
          summary: count ? `Replaced ${count} occurrence${count === 1 ? '' : 's'} in "${row.title}".` : `No text matching "${input.find}" was found in "${row.title}". Nothing changed.`,
        };
      }
      case 'rewrite': {
        if (input.content_markdown === undefined) throw new UserError('content_markdown is required to rewrite.');
        await replaceDocContent(env, fileId, input.content_markdown);
        return { document: row, summary: `Replaced the whole content of "${row.title}". The previous version is in the doc's version history.` };
      }
      default:
        throw new UserError('mode must be append, insert_after_heading, replace_text or rewrite.');
    }
  } catch (error) {
    if (error instanceof DocEditError) throw new UserError(error.message);
    throw error;
  }
}

/** Links an existing Drive file to a client. Files the app can't see are saved as plain links. */
export async function linkDocument(env: Env, input: { client_id: string; url: string; title?: string }): Promise<{ document: DocumentRow; note?: string }> {
  await getClientRow(env, input.client_id);
  const fileId = parseDriveFileId(input.url);
  const file = fileId ? await getFile(env, fileId) : null;
  if (file) {
    const doc = await insertDocumentRow(env, {
      client_id: input.client_id,
      title: input.title?.trim() || file.name,
      drive_file_id: file.id,
      url: file.webViewLink,
      mime_type: file.mimeType,
    });
    return { document: doc };
  }
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new UserError('That is not a valid link.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UserError('Only http and https links can be saved.');
  const doc = await insertDocumentRow(env, {
    client_id: input.client_id,
    title: input.title?.trim() || 'Linked file',
    drive_file_id: fileId,
    url: url.toString(),
    mime_type: null,
  });
  return {
    document: doc,
    note: fileId
      ? 'Saved as a link. The app cannot open or edit this file because it did not create it (picking existing Drive files comes in the next build).'
      : 'Saved as a plain link (not a Google Drive file).',
  };
}

export async function unlinkDocument(env: Env, documentId: string): Promise<DocumentRow> {
  const row = await getDocumentRow(env, documentId);
  await env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(documentId).run();
  return row;
}
