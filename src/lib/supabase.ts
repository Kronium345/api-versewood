import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Server-only Supabase client using the secret (service role) key. Never expose this key
 * to clients or logs. Sessions are disabled; requests have a hard timeout.
 */
export function createServerSupabase(url: string, serviceKey: string, timeoutMs = 5000): SupabaseClient {
  return createClient<unknown>(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) }),
      headers: { 'X-Client-Info': 'api-versewood' },
    },
  });
}

/** Public URL for an object in the public story-assets bucket. */
export function publicAssetUrl(origin: string, objectPath: string): string {
  return `${origin}/storage/v1/object/public/story-assets/${objectPath}`;
}

export class RpcError extends Error {
  override name = 'RepositoryError';
}

/** Calls a SQL function and returns its result as unknown; error messages carry only the code. */
export async function callRpc(db: SupabaseClient, fn: string, args?: Record<string, unknown>): Promise<unknown> {
  const res = (await db.rpc(fn, args)) as { data: unknown; error: { code?: string } | null };
  if (res.error) throw new RpcError(`${fn} failed: ${res.error.code || 'unknown'}`);
  return res.data;
}
