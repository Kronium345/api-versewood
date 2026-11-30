-- Asset registry ids are namespaced per story version: <storyId>.v<contentVersion>.<assetId>.
-- Manifest asset ids (e.g. "cover") are only unique within one manifest, so they cannot be
-- the global primary key. Rights are approved per published version (conservative).
begin;

alter table public.assets drop constraint assets_id_check;
alter table public.assets add constraint assets_id_check
  check (id ~ '^[a-z0-9][a-z0-9._-]{0,138}[a-z0-9]$');

commit;
