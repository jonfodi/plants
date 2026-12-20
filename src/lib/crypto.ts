const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function randomToken(byteLength = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return toBase64Url(new Uint8Array(digest));
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// Keys are derived from APP_SECRET with HKDF, one per purpose.
const keyCache = new Map<string, Promise<CryptoKey>>();

function deriveKey(secret: string, info: string, kind: 'hmac' | 'aes'): Promise<CryptoKey> {
  const cacheKey = `${kind}:${info}:${secret}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    key = (async () => {
      if (!secret || secret.length < 32) throw new Error('APP_SECRET must be at least 32 characters');
      const base = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
      const params = { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('planting-backoffice'), info: encoder.encode(info) };
      return kind === 'hmac'
        ? crypto.subtle.deriveKey(params, base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify'])
        : crypto.subtle.deriveKey(params, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    })();
    keyCache.set(cacheKey, key);
  }
  return key;
}

export async function hmac(secret: string, purpose: string, data: string): Promise<string> {
  const key = await deriveKey(secret, `hmac:${purpose}`, 'hmac');
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

/** Signs a JSON payload with an expiry. Returns `<payload>.<signature>`. */
export async function signPayload(secret: string, purpose: string, payload: object, ttlSeconds: number): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })));
  return `${body}.${await hmac(secret, purpose, body)}`;
}

export async function verifyPayload<T extends object>(secret: string, purpose: string, token: string | null | undefined): Promise<T | null> {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!safeEqual(sig, await hmac(secret, purpose, body))) return null;
  try {
    const payload = JSON.parse(decoder.decode(fromBase64Url(body))) as T & { exp?: number };
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function encryptJson(secret: string, value: unknown): Promise<string> {
  const key = await deriveKey(secret, 'aes:storage', 'aes');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(value)));
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(data))}`;
}

export async function decryptJson<T>(secret: string, text: string): Promise<T> {
  const [version, iv, data] = text.split('.');
  if (version !== 'v1' || !iv || !data) throw new Error('Unrecognised encrypted value');
  const key = await deriveKey(secret, 'aes:storage', 'aes');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(iv) }, key, fromBase64Url(data));
  return JSON.parse(decoder.decode(plain)) as T;
}
