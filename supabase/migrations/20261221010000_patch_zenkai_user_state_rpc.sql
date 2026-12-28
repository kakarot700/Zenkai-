-- Merge changed top-level domains into a user's cloud state JSONB payload.
-- Runs as security invoker so existing Row Level Security policies on
-- public.zenkai_user_state remain the enforcement boundary alongside auth.uid().

create or replace function public.patch_zenkai_user_state(p_patch jsonb)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'p_patch must be a JSON object' using errcode = '22023';
  end if;

  if p_patch = '{}'::jsonb then
    return;
  end if;

  insert into public.zenkai_user_state (user_id, data, updated_at)
  values (v_user_id, p_patch, now())
  on conflict (user_id) do update
    set data = coalesce(public.zenkai_user_state.data, '{}'::jsonb) || p_patch,
        updated_at = now()
    where public.zenkai_user_state.user_id = v_user_id;
end;
$$;

revoke all on function public.patch_zenkai_user_state(jsonb) from public;
grant execute on function public.patch_zenkai_user_state(jsonb) to authenticated;
