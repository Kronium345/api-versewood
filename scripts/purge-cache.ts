/**
 * Deletes expired Scripture cache rows. Schedule this (e.g. daily) once caching is approved.
 * Rights revocation purges immediately via a database trigger; this handles expiry.
 *   npm run scripture:purge-cache
 */
import { callRpc, createServerSupabase } from '../src/lib/supabase.js';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  process.exit(1);
}
const deleted = await callRpc(createServerSupabase(url, key), 'purge_expired_scripture_cache');
console.log(`purged ${String(deleted)} expired cache row(s)`);
