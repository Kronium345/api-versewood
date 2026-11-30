-- Optional parent accounts (Versewood app plan 03): synced story progress and bookmarks.
-- Same access model as the initial schema: RLS on with NO policies and no grants to
-- anon/authenticated, so only the server (service_role) reads or writes these rows. The
-- server takes the user id only from a verified Supabase access token, never from a request.
-- Rows are removed with the auth user (on delete cascade) and by delete_account_data().

begin;

create table public.account_progress (
  user_id uuid not null references auth.users (id) on delete cascade,
  story_id text not null check (public.is_story_slug(story_id)),
  content_version integer not null check (content_version > 0),
  scene_id text not null check (char_length(scene_id) between 1 and 100),
  completed boolean not null default false,
  updated_at timestamptz not null,
  primary key (user_id, story_id)
);

create table public.account_bookmarks (
  user_id uuid not null references auth.users (id) on delete cascade,
  story_id text not null check (public.is_story_slug(story_id)),
  created_at timestamptz not null default now(),
  primary key (user_id, story_id)
);

alter table public.account_progress enable row level security;
alter table public.account_bookmarks enable row level security;

-- Upper bound on rows per account (abuse guard; far above the catalogue size).
create or replace function public.account_row_limit()
returns integer
language sql
immutable
set search_path = ''
as $$ select 500 $$;

-- The whole synced library for one user, as the v1 AccountLibrary shape.
create or replace function public.get_account_library(p_user_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'progress', coalesce((
      select jsonb_agg(jsonb_build_object(
        'storyId', p.story_id,
        'contentVersion', p.content_version,
        'sceneId', p.scene_id,
        'completed', p.completed,
        'updatedAt', to_char(p.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        order by p.updated_at desc, p.story_id)
      from public.account_progress p where p.user_id = p_user_id), '[]'::jsonb),
    'bookmarks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'storyId', b.story_id,
        'createdAt', to_char(b.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        order by b.created_at desc, b.story_id)
      from public.account_bookmarks b where b.user_id = p_user_id), '[]'::jsonb)
  )
$$;

-- Saves progress unless the stored row is newer (last write by updated_at wins, so an
-- offline device can't roll another device back). Future timestamps are clamped to now()
-- so a wrong device clock can't pin a row forever. Returns true when the row was written.
create or replace function public.upsert_account_progress(
  p_user_id uuid, p_story_id text, p_content_version integer, p_scene_id text,
  p_completed boolean, p_updated_at timestamptz)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_at timestamptz := least(p_updated_at, now());
  v_written integer;
begin
  if not exists (select 1 from public.account_progress where user_id = p_user_id and story_id = p_story_id)
     and (select count(*) from public.account_progress where user_id = p_user_id) >= public.account_row_limit() then
    raise exception 'account progress limit reached' using errcode = 'P0001';
  end if;

  insert into public.account_progress as p (user_id, story_id, content_version, scene_id, completed, updated_at)
  values (p_user_id, p_story_id, p_content_version, p_scene_id, p_completed, v_at)
  on conflict (user_id, story_id) do update
    set content_version = excluded.content_version,
        scene_id = excluded.scene_id,
        completed = excluded.completed,
        updated_at = excluded.updated_at
    where p.updated_at < excluded.updated_at;
  get diagnostics v_written = row_count;
  return v_written > 0;
end;
$$;

create or replace function public.set_account_bookmark(p_user_id uuid, p_story_id text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.account_bookmarks where user_id = p_user_id and story_id = p_story_id)
     and (select count(*) from public.account_bookmarks where user_id = p_user_id) >= public.account_row_limit() then
    raise exception 'account bookmark limit reached' using errcode = 'P0001';
  end if;
  insert into public.account_bookmarks (user_id, story_id) values (p_user_id, p_story_id)
  on conflict (user_id, story_id) do nothing;
end;
$$;

create or replace function public.delete_account_bookmark(p_user_id uuid, p_story_id text)
returns void
language sql
set search_path = ''
as $$ delete from public.account_bookmarks where user_id = p_user_id and story_id = p_story_id $$;

-- Removes everything stored for an account (run before deleting the auth user, so a
-- failed auth deletion still leaves no synced data behind).
create or replace function public.delete_account_data(p_user_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  delete from public.account_progress where user_id = p_user_id;
  delete from public.account_bookmarks where user_id = p_user_id;
end;
$$;

revoke all on public.account_progress, public.account_bookmarks from public, anon, authenticated;
revoke execute on function
  public.account_row_limit(),
  public.get_account_library(uuid),
  public.upsert_account_progress(uuid, text, integer, text, boolean, timestamptz),
  public.set_account_bookmark(uuid, text),
  public.delete_account_bookmark(uuid, text),
  public.delete_account_data(uuid)
  from public, anon, authenticated;

grant select, insert, update, delete on public.account_progress, public.account_bookmarks to service_role;
grant execute on function
  public.account_row_limit(),
  public.get_account_library(uuid),
  public.upsert_account_progress(uuid, text, integer, text, boolean, timestamptz),
  public.set_account_bookmark(uuid, text),
  public.delete_account_bookmark(uuid, text),
  public.delete_account_data(uuid)
  to service_role;

commit;
