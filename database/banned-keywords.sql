create table if not exists public.banned_keywords (
  page_id text primary key,
  keywords text not null default '',
  updated_at timestamptz not null default now()
);
create table if not exists public.banned_offenders (
  page_id text not null,
  user_id text not null,
  user_name text,
  offence_count int not null default 0,
  last_keyword text,
  last_comment_id text,
  blocked_at timestamptz,
  block_error text,
  updated_at timestamptz not null default now(),
  primary key (page_id, user_id)
);
create table if not exists public.banned_keyword_log (
  id bigint generated always as identity primary key,
  page_id text not null,
  user_id text,
  user_name text,
  comment_id text,
  keyword text,
  action text not null,
  detail text,
  created_at timestamptz not null default now()
);
alter table public.banned_keywords enable row level security;
alter table public.banned_offenders enable row level security;
alter table public.banned_keyword_log enable row level security;
drop policy if exists "owner or granted user can manage banned keywords" on public.banned_keywords;
create policy "owner or granted user can manage banned keywords" on public.banned_keywords
  for all using (user_owns_page(page_id, auth.uid()) or user_has_page_access(page_id, auth.uid()))
  with check (user_owns_page(page_id, auth.uid()) or user_has_page_access(page_id, auth.uid()));
drop policy if exists "owner or granted user can view banned offenders" on public.banned_offenders;
create policy "owner or granted user can view banned offenders" on public.banned_offenders
  for select using (user_owns_page(page_id, auth.uid()) or user_has_page_access(page_id, auth.uid()));
drop policy if exists "owner or granted user can view banned log" on public.banned_keyword_log;
create policy "owner or granted user can view banned log" on public.banned_keyword_log
  for select using (user_owns_page(page_id, auth.uid()) or user_has_page_access(page_id, auth.uid()));
select 'ok' as result;
