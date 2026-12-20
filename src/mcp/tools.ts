import type { Env } from '../env';
import { CLIENT_STATUSES, addProperty, createClient, getClientDetails, searchClients, updateClient, type ClientStatus } from '../core/clients';
import { createDocument, editDocument, linkDocument, listDocuments, readDocument, unlinkDocument, type EditMode } from '../core/documents';
import { getConnection } from '../google/connection';
import type { ObjectSchema } from './schema';

export interface ToolAnnotations {
  title: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
  annotations: ToolAnnotations;
  run: (env: Env, args: Record<string, unknown>) => Promise<unknown>;
}

const str = (description: string, maxLength = 2000) => ({ type: 'string' as const, description, maxLength });
const s = (v: unknown) => (typeof v === 'string' ? v : undefined);

const clientId = str('Client id, like cl_abc123. Find it with search_clients.', 40);
const documentId = str('Document id, like doc_abc123. Find it with get_client or list_documents.', 40);

export const tools: ToolDefinition[] = [
  // --- Clients -----------------------------------------------------------------
  {
    name: 'search_clients',
    description: 'Finds clients by name, email, phone or property address. Leave query empty to list the most recently updated clients.',
    inputSchema: {
      type: 'object',
      properties: {
        query: str('Text to search for. Partial matches work.', 200),
        status: { type: 'string', description: 'Only clients with this status.', enum: CLIENT_STATUSES },
        limit: { type: 'integer', description: 'Maximum results, 1 to 100. Default 25.', minimum: 1, maximum: 100 },
      },
    },
    annotations: { title: 'Search clients', readOnlyHint: true, openWorldHint: false },
    run: async (env, a) => {
      const clients = await searchClients(env, { query: s(a.query), status: s(a.status), limit: a.limit as number | undefined });
      return { count: clients.length, clients };
    },
  },
  {
    name: 'get_client',
    description: "Returns one client's details, properties, linked documents and appointments.",
    inputSchema: { type: 'object', properties: { client_id: clientId }, required: ['client_id'] },
    annotations: { title: 'Get client', readOnlyHint: true, openWorldHint: false },
    run: (env, a) => getClientDetails(env, a.client_id as string),
  },
  {
    name: 'create_client',
    description:
      'Adds a new client and creates their Google Drive folder ("Clients/<Last, First> - <street>"). Returns the client id and folder link. ' +
      'Search first with search_clients so you do not create duplicates. Only name is required.',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('Full name, or the business name.', 200),
        email: str('Email address.', 200),
        phone: str('Phone number.', 50),
        address: str('Street address of the property where the work happens.', 300),
        access_notes: str('Gate code, pets, parking and similar.', 1000),
        site_notes: str('Sun, soil, irrigation and similar.', 2000),
        notes: str('Anything else about the client.', 4000),
        lead_source: str('How they found you, e.g. referral, Google, Instagram.', 100),
        status: { type: 'string', description: 'lead (default), active or past.', enum: CLIENT_STATUSES },
      },
      required: ['name'],
    },
    annotations: { title: 'Create client', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (env, a) =>
      createClient(env, {
        name: a.name as string,
        email: s(a.email),
        phone: s(a.phone),
        address: s(a.address),
        access_notes: s(a.access_notes),
        site_notes: s(a.site_notes),
        notes: s(a.notes),
        lead_source: s(a.lead_source),
        status: s(a.status) as ClientStatus | undefined,
      }),
  },
  {
    name: 'update_client',
    description: "Changes a client's details. Only the fields you pass are changed.",
    inputSchema: {
      type: 'object',
      properties: {
        client_id: clientId,
        name: str('New name.', 200),
        email: str('New email.', 200),
        phone: str('New phone.', 50),
        status: { type: 'string', description: 'lead, active or past.', enum: CLIENT_STATUSES },
        lead_source: str('How they found you.', 100),
        notes: str('Replaces the client notes.', 4000),
      },
      required: ['client_id'],
    },
    annotations: { title: 'Update client', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (env, a) => {
      const { client_id, ...changes } = a;
      return { client: await updateClient(env, client_id as string, changes as never) };
    },
  },
  {
    name: 'add_property',
    description: 'Adds another property (site address) to a client.',
    inputSchema: {
      type: 'object',
      properties: {
        client_id: clientId,
        address: str('Street address.', 300),
        access_notes: str('Gate code, pets, parking and similar.', 1000),
        site_notes: str('Sun, soil, irrigation and similar.', 2000),
      },
      required: ['client_id', 'address'],
    },
    annotations: { title: 'Add property', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (env, a) => ({ property: await addProperty(env, a.client_id as string, { address: a.address as string, access_notes: s(a.access_notes), site_notes: s(a.site_notes) }) }),
  },

  // --- Documents -----------------------------------------------------------------
  {
    name: 'list_documents',
    description: "Lists the documents linked to a client, newest first, with their links.",
    inputSchema: { type: 'object', properties: { client_id: clientId }, required: ['client_id'] },
    annotations: { title: 'List documents', readOnlyHint: true, openWorldHint: false },
    run: async (env, a) => ({ documents: await listDocuments(env, a.client_id as string) }),
  },
  {
    name: 'create_document',
    description:
      "Creates a Google Doc in the client's Drive folder and links it to the client. Write the content as Markdown: " +
      '# headings, - bullet lists, 1. numbered lists, **bold**, *italic*, [links](https://...) and | tables | all come through as real Google Docs formatting. ' +
      'Creates the client folder first if it is missing. Returns the document id and its link.',
    inputSchema: {
      type: 'object',
      properties: {
        client_id: clientId,
        title: str('Document title, e.g. "Henderson - site notes".', 200),
        content_markdown: str('The document content in Markdown. Can be empty for a blank doc.', 200_000),
      },
      required: ['client_id', 'title'],
    },
    annotations: { title: 'Create document', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async (env, a) => ({ document: await createDocument(env, { client_id: a.client_id as string, title: a.title as string, content_markdown: s(a.content_markdown) ?? '' }) }),
  },
  {
    name: 'read_document',
    description: 'Returns a Google Doc as Markdown, plus the list of its headings. Read a document before editing it.',
    inputSchema: { type: 'object', properties: { document_id: documentId }, required: ['document_id'] },
    annotations: { title: 'Read document', readOnlyHint: true, openWorldHint: true },
    run: (env, a) => readDocument(env, a.document_id as string),
  },
  {
    name: 'edit_document',
    description:
      'Edits a Google Doc. Modes:\n' +
      '- append: adds content_markdown at the end.\n' +
      '- insert_after_heading: adds content_markdown at the end of the section under `heading` (use a heading from read_document).\n' +
      '- replace_text: replaces every occurrence of `find` with `replace` and keeps all formatting.\n' +
      '- rewrite: replaces the WHOLE document with content_markdown. Loses comments and manual formatting; use only when asked to rewrite. Older versions stay in Google version history.\n' +
      'append and insert_after_heading support headings, bullet and numbered lists, **bold**, *italic* and links (not tables).',
    inputSchema: {
      type: 'object',
      properties: {
        document_id: documentId,
        mode: { type: 'string', description: 'append, insert_after_heading, replace_text or rewrite.', enum: ['append', 'insert_after_heading', 'replace_text', 'rewrite'] },
        content_markdown: str('New content in Markdown (append, insert_after_heading, rewrite).', 200_000),
        heading: str('Exact heading text whose section gets the new content (insert_after_heading).', 300),
        find: str('Text to find (replace_text).', 2000),
        replace: str('Replacement text (replace_text). Empty string deletes the found text.', 10_000),
        match_case: { type: 'boolean', description: 'replace_text only. Default true.' },
      },
      required: ['document_id', 'mode'],
    },
    annotations: { title: 'Edit document', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: (env, a) =>
      editDocument(env, {
        document_id: a.document_id as string,
        mode: a.mode as EditMode,
        content_markdown: s(a.content_markdown),
        heading: s(a.heading),
        find: s(a.find),
        replace: s(a.replace),
        match_case: a.match_case as boolean | undefined,
      }),
  },
  {
    name: 'link_document',
    description:
      'Links an existing file to a client by its Google Drive, Docs or Sheets link (or any web link). ' +
      'Files this app did not create are saved as links only; they cannot be read or edited from here yet.',
    inputSchema: {
      type: 'object',
      properties: { client_id: clientId, url: str('The file link.', 2000), title: str('Optional title. Defaults to the file name.', 200) },
      required: ['client_id', 'url'],
    },
    annotations: { title: 'Link document', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (env, a) => linkDocument(env, { client_id: a.client_id as string, url: a.url as string, title: s(a.title) }),
  },
  {
    name: 'unlink_document',
    description: 'Removes a document link from a client. The file itself stays in Google Drive.',
    inputSchema: { type: 'object', properties: { document_id: documentId }, required: ['document_id'] },
    annotations: { title: 'Unlink document', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (env, a) => ({ unlinked: await unlinkDocument(env, a.document_id as string), note: 'The file is still in Google Drive.' }),
  },

  // --- Status -----------------------------------------------------------------
  {
    name: 'connection_status',
    description: 'Shows whether Google Drive is connected and which account is used.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Connection status', readOnlyHint: true, openWorldHint: false },
    run: async (env) => {
      const connection = await getConnection(env);
      if (!connection) return { google: 'not connected', fix: 'Open the admin screen and choose "Connect Google".' };
      if (connection.error) return { google: 'needs reconnecting', account: connection.email, reason: connection.error };
      return { google: 'connected', account: connection.email, since: connection.connectedAt };
    },
  },
];
