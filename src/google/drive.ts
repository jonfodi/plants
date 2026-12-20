import type { Env } from '../env';
import { randomToken } from '../lib/crypto';
import { markdownToHtml } from '../lib/markdown';
import { getState, setState } from '../lib/state';
import { GoogleApiError, googleFetch, googleJson } from './api';

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FIELDS = 'id,name,mimeType,webViewLink,trashed';

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const ROOT_FOLDER_KEY = 'drive:clients_folder';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  webViewLink: string;
  trashed?: boolean;
}

/** Returns file metadata, or null if the file is missing, trashed or not visible to this app. */
export async function getFile(env: Env, fileId: string): Promise<DriveFile | null> {
  try {
    const file = await googleJson<DriveFile>(env, `${DRIVE}/${encodeURIComponent(fileId)}?fields=${FIELDS}&supportsAllDrives=true`);
    return file.trashed ? null : file;
  } catch (error) {
    if (error instanceof GoogleApiError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

export async function createFolder(env: Env, name: string, parentId?: string): Promise<DriveFile> {
  return googleJson<DriveFile>(env, `${DRIVE}?fields=${FIELDS}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) }),
  });
}

/** The top-level "Clients" folder this app creates in your Drive. */
export async function ensureClientsFolder(env: Env): Promise<string> {
  const existing = await getState(env, ROOT_FOLDER_KEY);
  if (existing && (await getFile(env, existing))) return existing;
  const folder = await createFolder(env, 'Clients');
  await setState(env, ROOT_FOLDER_KEY, folder.id);
  return folder.id;
}

function multipart(metadata: object, contentType: string, content: string): { body: string; contentType: string } {
  const boundary = `bo_${randomToken(12)}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n${content}\r\n--${boundary}--`;
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

/** Creates a Google Doc from Markdown. Google converts the HTML, so headings, lists and tables come through. */
export async function createDocFromMarkdown(env: Env, title: string, markdown: string, parentId: string): Promise<DriveFile> {
  const upload = multipart({ name: title, mimeType: GOOGLE_DOC_MIME, parents: [parentId] }, 'text/html; charset=UTF-8', markdownToHtml(markdown, title));
  return googleJson<DriveFile>(env, `${UPLOAD}?uploadType=multipart&fields=${FIELDS}`, {
    method: 'POST',
    headers: { 'content-type': upload.contentType },
    body: upload.body,
  });
}

/** Replaces a Google Doc's whole content with Markdown. Earlier versions stay in the doc's version history. */
export async function replaceDocContent(env: Env, fileId: string, markdown: string): Promise<DriveFile> {
  return googleJson<DriveFile>(env, `${UPLOAD}/${encodeURIComponent(fileId)}?uploadType=media&fields=${FIELDS}`, {
    method: 'PATCH',
    headers: { 'content-type': 'text/html; charset=UTF-8' },
    body: markdownToHtml(markdown),
  });
}

export async function renameFile(env: Env, fileId: string, name: string): Promise<void> {
  await googleFetch(env, `${DRIVE}/${encodeURIComponent(fileId)}?fields=id`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

/** Pulls a Drive file ID out of a Google Docs / Sheets / Drive link, or accepts a bare ID. */
export function parseDriveFileId(input: string): string | null {
  const value = input.trim();
  const patterns = [/\/d\/([A-Za-z0-9_-]{10,})/, /\/folders\/([A-Za-z0-9_-]{10,})/, /[?&]id=([A-Za-z0-9_-]{10,})/];
  for (const pattern of patterns) {
    const match = pattern.exec(value);
    if (match) return match[1]!;
  }
  return /^[A-Za-z0-9_-]{20,}$/.test(value) ? value : null;
}

/** "Jane Henderson" + "12 Oak St, Rye NY" → "Henderson, Jane - 12 Oak St". */
export function clientFolderName(name: string, address?: string | null): string {
  const parts = name.trim().split(/\s+/);
  const businessLike = /\b(llc|inc|co|corp|ltd|association|hoa|church|school)\b\.?$/i.test(name.trim());
  const base = parts.length >= 2 && !businessLike ? `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(' ')}` : name.trim();
  const street = address?.split(',')[0]?.trim();
  return street ? `${base} - ${street}` : base;
}
