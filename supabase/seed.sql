-- Local seed. Intentionally minimal:
--  * No Scripture translations: provider ids and rights must come from the owner's real
--    API.Bible account and written terms (see `npm run scripture:discover`). Never guess ids.
--  * No stories: stage the fixture through the real publishing workflow instead, e.g.
--      npm run content -- stage content/stories/peace-in-the-storm/v1
--    It stays a draft (unpublished) until editorial review.
select 1;
