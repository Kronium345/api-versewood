-- Versewood initial schema.
-- Access model: only the server (service_role / secret key) touches these objects.
-- RLS is enabled on every table with NO policies, and grants to anon/authenticated/PUBLIC
-- are revoked, so publishable/anon keys can neither read drafts nor write anything.
-- The service role bypasses RLS: all published-only filtering is enforced in the
-- functions below and in the server repositories, never by RLS.

begin;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

create or replace function public.is_story_slug(p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(p) between 1 and 64
$$;

-- USFM-style passage id: BOOK.C.V or BOOK.C.V-BOOK.C.V (same book). Book codes are
-- validated against the canonical list in the application layer as well.
create or replace function public.is_passage_id(p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p ~ '^([1-4A-Z]{3})\.[0-9]{1,3}\.[0-9]{1,3}(-\1\.[0-9]{1,3}\.[0-9]{1,3})?$'
$$;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Stories and immutable versions
-- ---------------------------------------------------------------------------

create table public.stories (
  id text primary key check (public.is_story_slug(id)),
  published_version integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger stories_touch before update on public.stories
  for each row execute function public.touch_updated_at();

create table public.story_versions (
  story_id text not null references public.stories(id) on delete restrict,
  content_version integer not null check (content_version >= 1),
  schema_version integer not null check (schema_version = 1),
  status text not null default 'draft'
    check (status in ('draft', 'reviewed', 'published', 'retired')),
  manifest jsonb not null check (jsonb_typeof(manifest) = 'object'
    and octet_length(manifest::text) <= 524288),
  title text not null check (length(title) between 1 and 120),
  description text not null check (length(description) between 1 and 600),
  testament text not null check (testament in ('old', 'new')),
  themes text[] not null default '{}',
  reviewed_by text,
  reviewed_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (story_id, content_version),
  -- Summary columns must be derived from the manifest snapshot.
  constraint story_versions_manifest_consistent check (
    manifest->>'id' = story_id
    and (manifest->>'contentVersion')::int = content_version
    and (manifest->>'schemaVersion')::int = schema_version
    and manifest->>'title' = title
    and manifest->>'description' = description
    and manifest->>'testament' = testament
  ),
  constraint story_versions_published_at check (
    (status in ('published', 'retired')) = (published_at is not null)
  )
);

create index story_versions_published_order
  on public.story_versions (published_at desc, story_id asc)
  where status = 'published';

-- published_version must point at a version of the same story that is published.
alter table public.stories
  add constraint stories_published_version_fk
  foreign key (id, published_version)
  references public.story_versions (story_id, content_version)
  deferrable initially deferred;

-- Snapshots are immutable once they leave draft. Only status transitions
-- (and review metadata) are allowed afterwards.
create or replace function public.guard_story_version_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status <> 'draft' and (
       new.manifest is distinct from old.manifest
    or new.title is distinct from old.title
    or new.description is distinct from old.description
    or new.testament is distinct from old.testament
    or new.themes is distinct from old.themes
    or new.schema_version is distinct from old.schema_version
  ) then
    raise exception 'story_versions % v% is immutable once reviewed', old.story_id, old.content_version
      using errcode = 'check_violation';
  end if;

  if not (
       new.status = old.status
    or (old.status = 'draft' and new.status = 'reviewed')
    or (old.status = 'reviewed' and new.status in ('published', 'draft'))
    or (old.status = 'published' and new.status = 'retired')
    or (old.status = 'retired' and new.status = 'published')
  ) then
    raise exception 'invalid status transition % -> %', old.status, new.status
      using errcode = 'check_violation';
  end if;

  if old.published_at is not null and new.published_at is distinct from old.published_at
     and not (old.status = 'retired' and new.status = 'published') then
    raise exception 'published_at is immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger story_versions_guard before update on public.story_versions
  for each row execute function public.guard_story_version_update();

create or replace function public.guard_story_version_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status <> 'draft' then
    raise exception 'only draft story versions can be deleted' using errcode = 'check_violation';
  end if;
  return old;
end;
$$;

create trigger story_versions_guard_delete before delete on public.story_versions
  for each row execute function public.guard_story_version_delete();

-- ---------------------------------------------------------------------------
-- Asset rights registry
-- ---------------------------------------------------------------------------

create table public.assets (
  id text primary key check (id ~ '^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$'),
  storage_path text not null unique,
  kind text not null check (kind in ('image', 'lottie', 'rive', 'audio')),
  mime text not null check (mime in (
    'image/png', 'image/jpeg', 'image/webp', 'application/json',
    'application/octet-stream', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg')),
  bytes bigint not null check (bytes > 0 and bytes <= 52428800),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  license_type text not null check (length(license_type) between 1 and 80),
  source_url text,
  creator text,
  attribution text,
  rights_approved boolean not null default false,
  rights_approved_by text,
  rights_approved_at timestamptz,
  rights_expires_at timestamptz,
  created_at timestamptz not null default now()
);

create or replace function public.guard_asset_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id
     or new.storage_path is distinct from old.storage_path
     or new.sha256 is distinct from old.sha256
     or new.bytes is distinct from old.bytes
     or new.mime is distinct from old.mime
     or new.kind is distinct from old.kind then
    raise exception 'asset % identity is immutable', old.id using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger assets_guard before update on public.assets
  for each row execute function public.guard_asset_update();

create table public.story_version_assets (
  story_id text not null,
  content_version integer not null,
  asset_id text not null references public.assets(id) on delete restrict,
  primary key (story_id, content_version, asset_id),
  foreign key (story_id, content_version)
    references public.story_versions (story_id, content_version) on delete cascade
);

create index story_version_assets_asset on public.story_version_assets (asset_id);

-- Passage allowlist: every passage id a version references (story, scenes, memory verse).
create table public.story_version_passages (
  story_id text not null,
  content_version integer not null,
  passage_id text not null check (public.is_passage_id(passage_id)),
  primary key (story_id, content_version, passage_id),
  foreign key (story_id, content_version)
    references public.story_versions (story_id, content_version) on delete cascade
);

create index story_version_passages_passage on public.story_version_passages (passage_id);

-- ---------------------------------------------------------------------------
-- Scripture rights, cache and quota
-- ---------------------------------------------------------------------------

create table public.scripture_translations (
  code text primary key check (code ~ '^[A-Z0-9]{2,12}$'),
  provider_bible_id text not null unique,
  provider_audio_bible_id text,
  name text not null,
  copyright text not null,
  attribution_url text not null check (attribution_url ~ '^https://'),
  enabled boolean not null default false,
  cache_allowed boolean not null default false,
  max_cache_days integer check (max_cache_days is null or max_cache_days between 1 and 90),
  audio_allowed boolean not null default false,
  audio_download_allowed boolean not null default false,
  commercial_allowed boolean not null default false,
  policy_verified_at timestamptz,
  policy_notes_ref text, -- pointer to private policy record; never exposed publicly
  updated_at timestamptz not null default now(),
  constraint cache_requires_max_days check (not cache_allowed or max_cache_days is not null),
  constraint rights_require_verification check (
    not (enabled or cache_allowed or audio_allowed or commercial_allowed)
    or policy_verified_at is not null)
);

create trigger scripture_translations_touch before update on public.scripture_translations
  for each row execute function public.touch_updated_at();

create table public.scripture_cache (
  translation_code text not null references public.scripture_translations(code) on delete cascade,
  passage_id text not null check (public.is_passage_id(passage_id)),
  format_version integer not null,
  payload jsonb not null,
  fetched_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (translation_code, passage_id, format_version),
  check (expires_at > fetched_at)
);

create index scripture_cache_expires on public.scripture_cache (expires_at);

-- Revoke cached text immediately when rights change.
create or replace function public.purge_cache_on_rights_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not new.enabled or not new.cache_allowed then
    delete from public.scripture_cache where translation_code = new.code;
  elsif new.max_cache_days is distinct from old.max_cache_days then
    delete from public.scripture_cache
      where translation_code = new.code
        and expires_at > fetched_at + make_interval(days => new.max_cache_days);
  end if;
  return new;
end;
$$;

create trigger scripture_translations_revoke after update on public.scripture_translations
  for each row execute function public.purge_cache_on_rights_change();

create table public.provider_quota (
  period_start date primary key,
  request_count integer not null default 0 check (request_count >= 0),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- RPC functions (service_role only)
-- ---------------------------------------------------------------------------

-- Atomically reserve p_count upstream calls against the period budget.
-- Returns the new count, or null when the reservation would exceed p_limit.
create or replace function public.reserve_provider_quota(
  p_period_start date, p_limit integer, p_count integer default 1)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_count < 1 or p_limit < 0 then
    raise exception 'invalid quota arguments' using errcode = 'invalid_parameter_value';
  end if;
  insert into public.provider_quota (period_start, request_count, updated_at)
    values (p_period_start, 0, now())
    on conflict (period_start) do nothing;
  update public.provider_quota
    set request_count = request_count + p_count, updated_at = now()
    where period_start = p_period_start and request_count + p_count <= p_limit
    returning request_count into v_count;
  return v_count;
end;
$$;

-- Keyset-paginated published story summaries, ordered by publication time then id.
create or replace function public.list_published_stories(
  p_limit integer, p_after_published_at timestamptz default null, p_after_id text default null)
returns table (story_id text, content_version integer, published_at timestamptz, manifest jsonb)
language sql
stable
set search_path = ''
as $$
  select v.story_id, v.content_version, v.published_at, v.manifest
  from public.stories s
  join public.story_versions v
    on v.story_id = s.id and v.content_version = s.published_version
  where v.status = 'published'
    and (p_after_published_at is null
         or v.published_at < p_after_published_at
         or (v.published_at = p_after_published_at and v.story_id > p_after_id))
  order by v.published_at desc, v.story_id asc
  limit least(greatest(p_limit, 1), 51)
$$;

create or replace function public.get_published_story(p_story_id text)
returns table (story_id text, content_version integer, published_at timestamptz, manifest jsonb)
language sql
stable
set search_path = ''
as $$
  select v.story_id, v.content_version, v.published_at, v.manifest
  from public.stories s
  join public.story_versions v
    on v.story_id = s.id and v.content_version = s.published_version
  where s.id = p_story_id and v.status = 'published'
$$;

create or replace function public.is_passage_published(p_passage_id text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.stories s
    join public.story_versions v
      on v.story_id = s.id and v.content_version = s.published_version and v.status = 'published'
    join public.story_version_passages p
      on p.story_id = v.story_id and p.content_version = v.content_version
    where p.passage_id = p_passage_id)
$$;

-- Distinct chapter ids (BOOK.C) covered by currently published passages; used to
-- allowlist audio chapters. Cross-chapter ranges contribute every chapter they span.
create or replace function public.published_chapter_ids()
returns setof text
language sql
stable
set search_path = ''
as $$
  with ranges as (
    select split_part(split_part(p.passage_id, '-', 1), '.', 1) as book,
           split_part(split_part(p.passage_id, '-', 1), '.', 2)::int as c_start,
           split_part(coalesce(nullif(split_part(p.passage_id, '-', 2), ''), p.passage_id), '.', 2)::int as c_end
    from public.stories s
    join public.story_versions v
      on v.story_id = s.id and v.content_version = s.published_version and v.status = 'published'
    join public.story_version_passages p
      on p.story_id = v.story_id and p.content_version = v.content_version
  )
  select distinct book || '.' || c
  from ranges, generate_series(c_start, c_end) as c
$$;

-- Publish a reviewed version (or re-publish a retired one for rollback) and move
-- the pointer in one transaction. Fails, leaving the previous pointer, unless the
-- version is reviewed/retired and every linked asset is rights-approved and unexpired.
create or replace function public.publish_story_version(p_story_id text, p_content_version integer)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  v_status text;
  v_prev integer;
  v_unapproved integer;
  v_published_at timestamptz;
begin
  select status into v_status from public.story_versions
    where story_id = p_story_id and content_version = p_content_version
    for update;
  if v_status is null then
    raise exception 'story version not found' using errcode = 'no_data_found';
  end if;
  if v_status not in ('reviewed', 'retired') then
    raise exception 'story version must be reviewed (or retired for rollback), is %', v_status
      using errcode = 'check_violation';
  end if;

  select count(*) into v_unapproved
  from public.story_version_assets sva
  join public.assets a on a.id = sva.asset_id
  where sva.story_id = p_story_id and sva.content_version = p_content_version
    and (not a.rights_approved or (a.rights_expires_at is not null and a.rights_expires_at <= now()));
  if v_unapproved > 0 then
    raise exception '% asset(s) lack approved, unexpired rights', v_unapproved
      using errcode = 'check_violation';
  end if;

  select published_version into v_prev from public.stories where id = p_story_id for update;

  if v_prev is not null and v_prev <> p_content_version then
    update public.story_versions set status = 'retired'
      where story_id = p_story_id and content_version = v_prev and status = 'published';
  end if;

  update public.story_versions
    set status = 'published',
        published_at = coalesce(published_at, now())
    where story_id = p_story_id and content_version = p_content_version
    returning published_at into v_published_at;

  update public.stories set published_version = p_content_version where id = p_story_id;
  return v_published_at;
end;
$$;

create or replace function public.unpublish_story(p_story_id text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_prev integer;
begin
  select published_version into v_prev from public.stories where id = p_story_id for update;
  if v_prev is null then
    return;
  end if;
  update public.stories set published_version = null where id = p_story_id;
  update public.story_versions set status = 'retired'
    where story_id = p_story_id and content_version = v_prev;
end;
$$;

create or replace function public.purge_expired_scripture_cache()
returns integer
language sql
set search_path = ''
as $$
  with d as (delete from public.scripture_cache where expires_at <= now() returning 1)
  select count(*)::int from d
$$;

-- ---------------------------------------------------------------------------
-- Least privilege
-- ---------------------------------------------------------------------------

alter table public.stories enable row level security;
alter table public.story_versions enable row level security;
alter table public.assets enable row level security;
alter table public.story_version_assets enable row level security;
alter table public.story_version_passages enable row level security;
alter table public.scripture_translations enable row level security;
alter table public.scripture_cache enable row level security;
alter table public.provider_quota enable row level security;

revoke all on all tables in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from public, anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;

grant select, insert, update, delete on all tables in schema public to service_role;
grant execute on all functions in schema public to service_role;

-- Future objects created by migrations default to no anon/authenticated access.
alter default privileges in schema public revoke all on tables from public, anon, authenticated;
alter default privileges in schema public revoke all on sequences from public, anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Storage buckets (no public upload/list/write; server-only publishing)
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('story-drafts', 'story-drafts', false, 52428800,
   array['image/png','image/jpeg','image/webp','application/json','application/octet-stream',
         'audio/mpeg','audio/mp4','audio/aac','audio/ogg']),
  ('story-assets', 'story-assets', true, 52428800,
   array['image/png','image/jpeg','image/webp','application/json','application/octet-stream',
         'audio/mpeg','audio/mp4','audio/aac','audio/ogg'])
on conflict (id) do nothing;

-- No storage.objects policies are created for these buckets: anon/authenticated cannot
-- list, upload, update or delete. Public bucket objects are readable by URL only.

commit;
