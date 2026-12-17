create table if not exists public.banned_keyword_lists (
  id bigint generated always as identity primary key,
  page_id text not null,
  name text not null default '',
  keywords text not null default '',
  is_active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_bkl_page on public.banned_keyword_lists(page_id, created_at desc);
alter table public.banned_keyword_lists enable row level security;
drop policy if exists "owner or granted user can manage banned keyword lists" on public.banned_keyword_lists;
create policy "owner or granted user can manage banned keyword lists" on public.banned_keyword_lists
  for all using (user_owns_page(page_id, auth.uid()) or user_has_page_access(page_id, auth.uid()))
  with check (user_owns_page(page_id, auth.uid()) or user_has_page_access(page_id, auth.uid()));
insert into public.banned_keyword_lists (page_id, name, keywords, is_active)
select page_id, 'Saved List 1', keywords, true from public.banned_keywords bk
where coalesce(keywords,'') <> '' and not exists (select 1 from public.banned_keyword_lists l where l.page_id=bk.page_id);
select count(*) as lists from public.banned_keyword_lists;
