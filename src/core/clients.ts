import type { Env } from '../env';
import { GoogleApiError } from '../google/api';
import { GoogleNotConnectedError } from '../google/connection';
import { clientFolderName, createFolder, ensureClientsFolder, getFile } from '../google/drive';
import { newId, nowIso } from '../lib/http';
import { UserError } from './errors';

export const CLIENT_STATUSES = ['lead', 'active', 'past'] as const;
export type ClientStatus = (typeof CLIENT_STATUSES)[number];

export interface Client {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  status: ClientStatus;
  lead_source: string | null;
  drive_folder_id: string | null;
  drive_folder_url: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface Property {
  id: string;
  client_id: string;
  address: string;
  access_notes: string | null;
  site_notes: string | null;
  created_at: string;
}

export interface DocumentRow {
  id: string;
  client_id: string;
  title: string;
  drive_file_id: string | null;
  url: string;
  mime_type: string | null;
  added_at: string;
}

export interface Appointment {
  id: string;
  type: string;
  start_at: string;
  end_at: string;
  status: string;
  notes: string | null;
}

export interface NewClientInput {
  name: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  access_notes?: string | null;
  site_notes?: string | null;
  notes?: string | null;
  lead_source?: string | null;
  status?: ClientStatus;
}

const clean = (v: string | null | undefined) => {
  const t = v?.trim();
  return t ? t : null;
};

export async function getClientRow(env: Env, clientId: string): Promise<Client> {
  const client = await env.DB.prepare('SELECT * FROM clients WHERE id = ?').bind(clientId).first<Client>();
  if (!client) throw new UserError(`No client with id ${clientId}. Use search_clients to find the right id.`);
  return client;
}

/**
 * Makes sure the client has a Drive folder and returns it.
 * Creates "Clients/<Last, First> - <street>" when missing or when the old folder was deleted.
 */
export async function ensureClientFolder(env: Env, clientId: string): Promise<{ id: string; url: string }> {
  const client = await getClientRow(env, clientId);
  if (client.drive_folder_id && client.drive_folder_url && (await getFile(env, client.drive_folder_id))) {
    return { id: client.drive_folder_id, url: client.drive_folder_url };
  }
  const property = await env.DB.prepare('SELECT address FROM properties WHERE client_id = ? ORDER BY created_at LIMIT 1')
    .bind(clientId)
    .first<{ address: string }>();
  const root = await ensureClientsFolder(env);
  const folder = await createFolder(env, clientFolderName(client.name, property?.address), root);
  await env.DB.prepare('UPDATE clients SET drive_folder_id = ?, drive_folder_url = ?, updated_at = ? WHERE id = ?')
    .bind(folder.id, folder.webViewLink, nowIso(), clientId)
    .run();
  return { id: folder.id, url: folder.webViewLink };
}

export async function createClient(
  env: Env,
  input: NewClientInput,
): Promise<{ client: Client; property: Property | null; folder: { id: string; url: string } | null; warning?: string }> {
  const name = clean(input.name);
  if (!name) throw new UserError('A client needs a name.');
  const status = input.status ?? 'lead';
  if (!CLIENT_STATUSES.includes(status)) throw new UserError(`Status must be one of: ${CLIENT_STATUSES.join(', ')}.`);

  const now = nowIso();
  const client: Client = {
    id: newId('cl'),
    name,
    email: clean(input.email)?.toLowerCase() ?? null,
    phone: clean(input.phone),
    status,
    lead_source: clean(input.lead_source),
    drive_folder_id: null,
    drive_folder_url: null,
    notes: clean(input.notes),
    created_at: now,
    updated_at: now,
  };
  const statements = [
    env.DB.prepare(
      'INSERT INTO clients (id, name, email, phone, status, lead_source, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(client.id, client.name, client.email, client.phone, client.status, client.lead_source, client.notes, now, now),
  ];
  let property: Property | null = null;
  const address = clean(input.address);
  if (address) {
    property = { id: newId('pr'), client_id: client.id, address, access_notes: clean(input.access_notes), site_notes: clean(input.site_notes), created_at: now };
    statements.push(
      env.DB.prepare('INSERT INTO properties (id, client_id, address, access_notes, site_notes, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
        property.id,
        property.client_id,
        property.address,
        property.access_notes,
        property.site_notes,
        now,
      ),
    );
  }
  await env.DB.batch(statements);

  try {
    const folder = await ensureClientFolder(env, client.id);
    return { client: { ...client, drive_folder_id: folder.id, drive_folder_url: folder.url }, property, folder };
  } catch (error) {
    // The client is already saved; report the folder problem instead of failing (a retry would create a duplicate).
    const known = error instanceof GoogleNotConnectedError || error instanceof GoogleApiError;
    if (!known) console.error('Folder creation failed', error);
    return {
      client,
      property,
      folder: null,
      warning: `Client saved (id ${client.id}), but the Drive folder could not be created: ${known ? (error as Error).message : 'unexpected error'}. Do not create the client again; create_document will make the folder once the problem is fixed.`,
    };
  }
}

export type ClientListItem = Client & { addresses: string | null; doc_count: number };

function searchCondition(query: string | null): { sql: string; binds: unknown[] } {
  if (!query) return { sql: '', binds: [] };
  const like = `%${query.replace(/[%_]/g, (m) => `\\${m}`)}%`;
  return {
    sql: "(c.name LIKE ?1 ESCAPE '\\' OR c.email LIKE ?1 ESCAPE '\\' OR c.phone LIKE ?1 ESCAPE '\\' OR EXISTS (SELECT 1 FROM properties p WHERE p.client_id = c.id AND p.address LIKE ?1 ESCAPE '\\'))",
    binds: [like],
  };
}

/** Number of clients per status, for the filter tabs. Respects the search text. */
export async function countClientsByStatus(env: Env, query?: string | null): Promise<Record<ClientStatus | 'all', number>> {
  const cond = searchCondition(clean(query));
  const result = await env.DB.prepare(`SELECT c.status AS status, COUNT(*) AS n FROM clients c ${cond.sql ? `WHERE ${cond.sql}` : ''} GROUP BY c.status`)
    .bind(...cond.binds)
    .all<{ status: ClientStatus; n: number }>();
  const counts = { all: 0, lead: 0, active: 0, past: 0 };
  for (const row of result.results) {
    counts[row.status] = row.n;
    counts.all += row.n;
  }
  return counts;
}

export async function searchClients(env: Env, options: { query?: string | null; status?: string | null; limit?: number }): Promise<ClientListItem[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  const cond = searchCondition(clean(options.query));
  if (cond.sql) {
    where.push(cond.sql);
    binds.push(...cond.binds);
  }
  if (options.status) {
    where.push(`c.status = ?${binds.length + 1}`);
    binds.push(options.status);
  }
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 200);
  const sql = `SELECT c.*,
      (SELECT group_concat(address, ' | ') FROM properties p WHERE p.client_id = c.id) AS addresses,
      (SELECT COUNT(*) FROM documents d WHERE d.client_id = c.id) AS doc_count
    FROM clients c ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY c.updated_at DESC LIMIT ${limit}`;
  const result = await env.DB.prepare(sql)
    .bind(...binds)
    .all<ClientListItem>();
  return result.results;
}

export async function getClientDetails(
  env: Env,
  clientId: string,
): Promise<{ client: Client; properties: Property[]; documents: DocumentRow[]; appointments: Appointment[] }> {
  const client = await getClientRow(env, clientId);
  const [properties, documents, appointments] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM properties WHERE client_id = ? ORDER BY created_at').bind(clientId),
    env.DB.prepare('SELECT * FROM documents WHERE client_id = ? ORDER BY added_at DESC').bind(clientId),
    env.DB.prepare('SELECT id, type, start_at, end_at, status, notes FROM appointments WHERE client_id = ? ORDER BY start_at DESC LIMIT 20').bind(clientId),
  ]);
  return {
    client,
    properties: (properties?.results ?? []) as unknown as Property[],
    documents: (documents?.results ?? []) as unknown as DocumentRow[],
    appointments: (appointments?.results ?? []) as unknown as Appointment[],
  };
}

export async function updateClient(
  env: Env,
  clientId: string,
  changes: Partial<Pick<Client, 'name' | 'email' | 'phone' | 'status' | 'lead_source' | 'notes'>>,
): Promise<Client> {
  await getClientRow(env, clientId);
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const key of ['name', 'email', 'phone', 'status', 'lead_source', 'notes'] as const) {
    if (changes[key] === undefined) continue;
    let value = changes[key] === null ? null : clean(String(changes[key]));
    if (key === 'name' && !value) throw new UserError('Name cannot be empty.');
    if (key === 'status' && !CLIENT_STATUSES.includes(value as ClientStatus)) throw new UserError(`Status must be one of: ${CLIENT_STATUSES.join(', ')}.`);
    if (key === 'email' && value) value = value.toLowerCase();
    sets.push(`${key} = ?`);
    binds.push(value);
  }
  if (!sets.length) throw new UserError('Nothing to change.');
  sets.push('updated_at = ?');
  binds.push(nowIso(), clientId);
  await env.DB.prepare(`UPDATE clients SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds)
    .run();
  return getClientRow(env, clientId);
}

export async function addProperty(
  env: Env,
  clientId: string,
  input: { address: string; access_notes?: string | null; site_notes?: string | null },
): Promise<Property> {
  await getClientRow(env, clientId);
  const address = clean(input.address);
  if (!address) throw new UserError('A property needs an address.');
  const property: Property = {
    id: newId('pr'),
    client_id: clientId,
    address,
    access_notes: clean(input.access_notes),
    site_notes: clean(input.site_notes),
    created_at: nowIso(),
  };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO properties (id, client_id, address, access_notes, site_notes, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
      property.id,
      clientId,
      property.address,
      property.access_notes,
      property.site_notes,
      property.created_at,
    ),
    env.DB.prepare('UPDATE clients SET updated_at = ? WHERE id = ?').bind(property.created_at, clientId),
  ]);
  return property;
}
