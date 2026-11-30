/**
 * Discovers Bible ids and attribution from YOUR API.Bible account (opt-in; uses quota).
 * Each run reserves one call against the shared monthly budget before calling.
 *   npm run scripture:discover -- [ABBREVIATION=BSB]
 *
 * It never writes rights configuration. After verifying terms with API.Bible in writing,
 * insert/enable the translation explicitly (template printed below).
 */
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/lib/logger.js';
import { createServerSupabase } from '../src/lib/supabase.js';
import { ApiBibleClient } from '../src/modules/scripture/provider.js';
import { QuotaGuard, SupabaseQuotaStore } from '../src/modules/scripture/quota.js';

const abbreviation = (process.argv[2] ?? 'BSB').toUpperCase();
if (!/^[A-Z0-9]{2,12}$/.test(abbreviation)) throw new Error('invalid abbreviation');

const config = loadConfig({ ...process.env, DATA_MODE: 'live' });
if (!config.bible.apiKey) throw new Error('BIBLE_API_KEY is required');
const db = createServerSupabase(config.supabase!.url, config.supabase!.serviceKey);
const quota = new QuotaGuard(new SupabaseQuotaStore(db), config.bible.monthlyBudget);
const client = new ApiBibleClient({ baseUrl: config.bible.baseUrl, apiKey: config.bible.apiKey }, quota, createLogger('warn'));

const body = (await client.listBibles({ abbreviation, 'include-full-details': 'true' })) as {
  data?: { id: string; abbreviation: string; name: string; language?: { id: string }; copyright?: string; info?: string; audioBibles?: { id: string; name: string }[] }[];
};
const bibles = body.data ?? [];
if (!bibles.length) console.log(`No Bibles with abbreviation ${abbreviation} are available to this account.`);
for (const b of bibles) {
  console.log(
    JSON.stringify(
      { id: b.id, abbreviation: b.abbreviation, name: b.name, language: b.language?.id, copyright: b.copyright, audioBibles: b.audioBibles?.map((a) => ({ id: a.id, name: a.name })) },
      null,
      2,
    ),
  );
}
console.log(`
-- After confirming rights/terms with API.Bible in writing, register explicitly, e.g.:
-- insert into public.scripture_translations
--   (code, provider_bible_id, provider_audio_bible_id, name, copyright, attribution_url,
--    enabled, policy_verified_at, policy_notes_ref)
-- values ('${abbreviation}', '<id from above>', null, '<name>', '<exact copyright>', 'https://<attribution page>',
--    true, now(), '<private policy doc reference>');
-- Then set BIBLE_${abbreviation}_ID in the server environment to pin it.`);
