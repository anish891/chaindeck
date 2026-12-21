// The only network code in the app: every call goes to /api/paper on this origin with the session cookie.
// A 401 SIGNED_OUT answer tells the page to show the sign-in form again.

import type { ApiError, ApiResult } from './types';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

let onSignedOut: (() => void) | null = null;
export function setSignedOutHandler(fn: (() => void) | null): void {
  onSignedOut = fn;
}

export async function api<T = Record<string, never>>(path: string, opts: { method?: Method; body?: unknown; idempotencyKey?: string } = {}): Promise<ApiResult<T>> {
  const method = opts.method || 'GET';
  const init: RequestInit = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) (init.headers as Record<string, string>)['Idempotency-Key'] = opts.idempotencyKey;
    init.body = JSON.stringify(opts.body || {});
  }
  let res: Response;
  let json: Record<string, unknown>;
  try {
    res = await fetch(`/api/paper${path}`, init);
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, status: 0, error: 'Could not reach the server.' };
  }
  if (res.status === 401 && json.code === 'SIGNED_OUT' && onSignedOut) onSignedOut();
  if (json.ok === true) return { ...(json as T), ok: true, status: res.status };
  // Most errors are { error: 'text', code }, but the order preview answers { error: { code, message } }.
  const e = json.error;
  const obj = e && typeof e === 'object' ? (e as { message?: unknown; code?: unknown }) : null;
  const error = typeof e === 'string' ? e : obj && typeof obj.message === 'string' ? obj.message : 'Request failed.';
  const code = typeof json.code === 'string' ? json.code : obj && typeof obj.code === 'string' ? obj.code : undefined;
  return { ok: false, status: res.status, error, code };
}

const newKey = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const UNKNOWN_FOR_MS = 2 * 60 * 1000;
const unknown = new Map<string, { key: string; at: number }>();

/**
 * POST an order so that trying again can never place it twice. While the answer to an attempt is unknown (sent but no
 * reply, or a server error), sending the same order again reuses its Idempotency-Key and gets the first one back.
 * Once there is an answer, the next press is a new order.
 */
export async function postOrder<T>(path: string, body: unknown): Promise<ApiResult<T>> {
  const id = `${path} ${JSON.stringify(body)}`;
  const seen = unknown.get(id);
  const key = seen && Date.now() - seen.at < UNKNOWN_FOR_MS ? seen.key : newKey();
  unknown.set(id, { key, at: Date.now() });
  const r = await api<T>(path, { method: 'POST', body, idempotencyKey: key });
  if (r.ok || (r.status > 0 && r.status < 500)) unknown.delete(id);
  return r;
}

export const isOk = <T>(r: ApiResult<T>): r is T & { ok: true; status: number } => r.ok === true;
export const errorText = (r: ApiError, fallback: string): string => r.error || fallback;
