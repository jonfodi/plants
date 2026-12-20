import type { Env } from '../env';

/** Tiny key-value store on top of D1 (strongly consistent, unlike Workers KV). */
export async function getState(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value, expires_at FROM app_state WHERE key = ?').bind(key).first<{ value: string; expires_at: number | null }>();
  if (!row) return null;
  if (row.expires_at !== null && row.expires_at < Math.floor(Date.now() / 1000)) return null;
  return row.value;
}

export async function setState(env: Env, key: string, value: string, ttlSeconds?: number): Promise<void> {
  const expiresAt = ttlSeconds ? Math.floor(Date.now() / 1000) + ttlSeconds : null;
  await env.DB.prepare(
    'INSERT INTO app_state (key, value, expires_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = excluded.updated_at',
  )
    .bind(key, value, expiresAt, new Date().toISOString())
    .run();
}

export async function deleteState(env: Env, key: string): Promise<void> {
  await env.DB.prepare('DELETE FROM app_state WHERE key = ?').bind(key).run();
}
