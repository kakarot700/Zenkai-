-- Zenkai accounts and private cross-device state.
-- Every row belongs to exactly one Supabase Auth user; RLS is the enforcement boundary.

create table if not exists public.zenkai_profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '',
  username text unique,
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_display_name_length check (char_length(display_name) <= 80),
  constraint profiles_username_length check (username is null or char_length(username) between 3 and 24)
);

create table if not exists public.zenkai_user_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint user_state_data_is_object check (jsonb_typeof(data) = 'object')
);

alter table public.zenkai_profiles enable row level security;
alter table public.zenkai_user_state enable row level security;

drop policy if exists "zenkai_profiles_select_own" on public.zenkai_profiles;
create policy "zenkai_profiles_select_own"
  on public.zenkai_profiles for select to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "zenkai_profiles_insert_own" on public.zenkai_profiles;
create policy "zenkai_profiles_insert_own"
  on public.zenkai_profiles for insert to authenticated
  with check ((select auth.uid()) = id);

drop policy if exists "zenkai_profiles_update_own" on public.zenkai_profiles;
create policy "zenkai_profiles_update_own"
  on public.zenkai_profiles for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

drop policy if exists "zenkai_profiles_delete_own" on public.zenkai_profiles;
create policy "zenkai_profiles_delete_own"
  on public.zenkai_profiles for delete to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "zenkai_user_state_select_own" on public.zenkai_user_state;
create policy "zenkai_user_state_select_own"
  on public.zenkai_user_state for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "zenkai_user_state_insert_own" on public.zenkai_user_state;
create policy "zenkai_user_state_insert_own"
  on public.zenkai_user_state for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "zenkai_user_state_update_own" on public.zenkai_user_state;
create policy "zenkai_user_state_update_own"
  on public.zenkai_user_state for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "zenkai_user_state_delete_own" on public.zenkai_user_state;
create policy "zenkai_user_state_delete_own"
  on public.zenkai_user_state for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.zenkai_profiles to authenticated;
grant select, insert, update, delete on public.zenkai_user_state to authenticated;
