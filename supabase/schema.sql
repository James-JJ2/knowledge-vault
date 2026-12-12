-- 知識情報記憶庫：Supabase 資料庫設定
-- 用法：Supabase 專案 → SQL Editor → 貼上整份 → Run。可以重複執行。

-- 1. 成員名單：只有名單上的 Email 看得到、改得到記憶庫
create table if not exists public.members (
  email text primary key,
  name  text not null default ''
);
alter table public.members enable row level security;

create or replace function public.is_member()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.members
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

drop policy if exists "members read" on public.members;
create policy "members read" on public.members
  for select to authenticated using (public.is_member());

-- 2. 資訊卡
create table if not exists public.cards (
  id               uuid primary key default gen_random_uuid(),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       text,
  created_by_id    uuid default auth.uid(),
  status           text not null default 'pending'
                   check (status in ('pending', 'draft', 'enriched', 'needs_check')),
  category         text not null default '其他',
  title            text not null default '',
  summary          text not null default '',
  fields           jsonb not null default '[]',
  ocr_text         text not null default '',
  keywords         text[] not null default '{}',
  todo             text[] not null default '{}',
  note             text not null default '',
  enrichment       text not null default '',
  enrichment_links jsonb not null default '[]',
  enriched_by      text,
  enriched_at      timestamptz,
  marks            text[] not null default '{}',
  photo_path       text,
  thumb_path       text,
  photo_hash       text,
  error            text
);
alter table public.cards add column if not exists recognized_by text;  -- 哪個 AI 辨識的
create index if not exists cards_created_at_idx on public.cards (created_at desc);
create index if not exists cards_status_idx on public.cards (status);
create index if not exists cards_photo_hash_idx on public.cards (photo_hash);

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
drop trigger if exists cards_touch on public.cards;
create trigger cards_touch before update on public.cards
  for each row execute function public.touch_updated_at();

alter table public.cards enable row level security;
drop policy if exists "members all" on public.cards;
create policy "members all" on public.cards
  for all to authenticated using (public.is_member()) with check (public.is_member());

-- 3. 照片儲存空間（不公開，用有時效的網址讀取）
insert into storage.buckets (id, name, public)
values ('photos', 'photos', false)
on conflict (id) do nothing;

drop policy if exists "members photos select" on storage.objects;
create policy "members photos select" on storage.objects
  for select to authenticated using (bucket_id = 'photos' and public.is_member());
drop policy if exists "members photos insert" on storage.objects;
create policy "members photos insert" on storage.objects
  for insert to authenticated with check (bucket_id = 'photos' and public.is_member());
drop policy if exists "members photos update" on storage.objects;
create policy "members photos update" on storage.objects
  for update to authenticated using (bucket_id = 'photos' and public.is_member());
drop policy if exists "members photos delete" on storage.objects;
create policy "members photos delete" on storage.objects
  for delete to authenticated using (bucket_id = 'photos' and public.is_member());

-- 4. 把你們的 Email 加進成員名單（改成自己的再執行）
-- insert into public.members (email, name) values
--   ('you@example.com', '本人'),
--   ('wife@example.com', '老婆'),
--   ('bot@example.com', '機器人')
-- on conflict (email) do update set name = excluded.name;
