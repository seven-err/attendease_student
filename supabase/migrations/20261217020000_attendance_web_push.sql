create extension if not exists pg_net with schema extensions;

create table if not exists public.student_portal_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.student_portal_sessions(id) on delete cascade,
  endpoint text not null unique,
  subscription jsonb not null,
  updated_at timestamptz not null default now()
);
create index if not exists student_portal_push_session_idx on public.student_portal_push_subscriptions(session_id);
alter table public.student_portal_push_subscriptions enable row level security;
revoke all on public.student_portal_push_subscriptions from public, anon, authenticated;
grant all on public.student_portal_push_subscriptions to service_role;

create or replace function public.student_portal_subscribe_push(p_session_token text, p_subscription jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user record;
  v_session uuid;
  v_endpoint text := p_subscription->>'endpoint';
begin
  select * into v_user from public.internal_validate_student_portal_session(p_session_token);
  if v_user.person_id is null then return jsonb_build_object('status', 'session_expired'); end if;
  select id into v_session from public.student_portal_sessions
    where person_id = v_user.person_id and token_hash = encode(extensions.digest(lower(p_session_token), 'sha256'), 'hex')
      and expires_at > now() for update;
  if v_session is null then return jsonb_build_object('status', 'session_expired'); end if;

  -- Only browser push providers are accepted: do not let subscribers target arbitrary servers.
  if jsonb_typeof(p_subscription) is distinct from 'object'
    or v_endpoint is null or length(v_endpoint) > 2048
    or v_endpoint !~ '^https://(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com|([a-z0-9-]+\.)*push\.apple\.com)/.+'
    or coalesce(p_subscription->'keys'->>'p256dh', '') !~ '^[A-Za-z0-9_-]{87}=?$'
    or coalesce(p_subscription->'keys'->>'auth', '') !~ '^[A-Za-z0-9_-]{22}(==)?$'
  then return jsonb_build_object('status', 'invalid_subscription'); end if;

  if not exists(select 1 from public.student_portal_push_subscriptions where endpoint = v_endpoint and session_id = v_session)
    and (select count(*) from public.student_portal_push_subscriptions where session_id = v_session) >= 5
  then return jsonb_build_object('status', 'device_limit'); end if;

  insert into public.student_portal_push_subscriptions(session_id, endpoint, subscription)
    values (v_session, v_endpoint, jsonb_build_object('endpoint', v_endpoint, 'keys', p_subscription->'keys'))
    on conflict(endpoint) do update set session_id = excluded.session_id, subscription = excluded.subscription, updated_at = now();
  return jsonb_build_object('status', 'ok');
end;
$$;
revoke all on function public.student_portal_subscribe_push(text, jsonb) from public;
grant execute on function public.student_portal_subscribe_push(text, jsonb) to anon, authenticated;

create or replace function public.student_portal_unsubscribe_push(p_session_token text, p_endpoint text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user record;
begin
  select * into v_user from public.internal_validate_student_portal_session(p_session_token);
  if v_user.person_id is null then return jsonb_build_object('status', 'session_expired'); end if;
  delete from public.student_portal_push_subscriptions ps using public.student_portal_sessions s
    where ps.session_id = s.id and s.person_id = v_user.person_id and ps.endpoint = p_endpoint;
  return jsonb_build_object('status', 'ok');
end;
$$;
revoke all on function public.student_portal_unsubscribe_push(text, text) from public;
grant execute on function public.student_portal_unsubscribe_push(text, text) to anon, authenticated;

-- Only the trusted sender can read subscription encryption keys. Expired/revoked sessions cannot receive alerts.
create or replace function public.internal_attendance_push_recipients(p_person_id uuid)
returns table(subscription_id uuid, subscription jsonb)
language sql stable security definer set search_path = public, pg_temp as $$
  select ps.id, ps.subscription from public.student_portal_push_subscriptions ps
    join public.student_portal_sessions s on s.id = ps.session_id
    join public.people p on p.id = s.person_id
    where s.person_id = p_person_id and s.expires_at > now() and p.person_status = 'Active';
$$;
revoke all on function public.internal_attendance_push_recipients(uuid) from public, anon, authenticated;
grant execute on function public.internal_attendance_push_recipients(uuid) to service_role;

create or replace function public.internal_enqueue_attendance_push()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_url text; v_secret text;
begin
  -- Missing delivery configuration must never stop a checker recording attendance.
  if to_regclass('vault.decrypted_secrets') is null then return new; end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'attendance_push_url' limit 1;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'attendance_push_webhook_secret' limit 1;
  if v_url is null or v_url !~ '^https://[a-z0-9]+\.supabase\.co/functions/v1/attendance-push$'
    or v_secret is null or length(v_secret) < 32 then return new; end if;

  if new.scanned_at is not null and (tg_op = 'INSERT' or old.scanned_at is null) then
    perform net.http_post(url := v_url, headers := jsonb_build_object('Content-Type', 'application/json', 'x-attendease-push-secret', v_secret),
      body := jsonb_build_object('log_id', new.id::text, 'kind', 'time_in', 'occurred_at', new.scanned_at), timeout_milliseconds := 15000);
  end if;
  if new.time_out_at is not null and (tg_op = 'INSERT' or old.time_out_at is null) then
    perform net.http_post(url := v_url, headers := jsonb_build_object('Content-Type', 'application/json', 'x-attendease-push-secret', v_secret),
      body := jsonb_build_object('log_id', new.id::text, 'kind', 'time_out', 'occurred_at', new.time_out_at), timeout_milliseconds := 15000);
  end if;
  return new;
exception when others then
  raise warning 'Attendance push could not be queued';
  return new;
end;
$$;
revoke all on function public.internal_enqueue_attendance_push() from public, anon, authenticated;
drop trigger if exists student_portal_attendance_push on public.attendance_logs;
create trigger student_portal_attendance_push after insert or update of scanned_at, time_out_at
  on public.attendance_logs for each row execute function public.internal_enqueue_attendance_push();
