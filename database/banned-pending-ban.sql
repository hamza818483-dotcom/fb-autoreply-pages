alter table public.banned_offenders add column if not exists ban_status text not null default 'none';
alter table public.banned_offenders add column if not exists last_reason text;
update public.banned_offenders set ban_status='blocked' where blocked_at is not null;
select ban_status, count(*) from public.banned_offenders group by 1;
