-- Return the event creator account name and department without exposing account IDs or emails.
create or replace function public.student_portal_get_attendance_history(
  p_session_token text,
  p_limit int default 20,
  p_offset int default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_student record;
  v_limit int := greatest(1, least(coalesce(p_limit, 20), 50));
  v_offset int := greatest(0, coalesce(p_offset, 0));
  v_total_count int;
  v_records jsonb;
  v_today date := (timezone('Asia/Manila', now()))::date;
begin
  select * into v_student from public.internal_validate_student_portal_session(p_session_token);
  if v_student.person_id is null then
    return jsonb_build_object('status', 'session_expired');
  end if;

  with attended_rows as (
    select
      s.id as session_id,
      s.title as session_title,
      s.department as department,
      nullif(btrim(creator.full_name), '') as created_by_name,
      creator.department as created_by_department,
      s.description as session_description,
      s.date as session_date,
      s.start_time,
      s.end_time,
      s.status as session_status,
      ms.name as main_session_name,
      l.scanned_at as time_in_at,
      l.time_out_at,
      l.attendance_status as raw_status,
      case
        when l.attendance_status = 'Absent' then 'Absent'
        when l.scanned_at is not null and l.time_out_at is not null then 'Complete'
        when l.scanned_at is not null and l.time_out_at is null then 'In Progress'
        when l.scanned_at is null and l.time_out_at is not null then 'Missing Time In'
        else 'In Progress'
      end as portal_status,
      case
        when l.attendance_status in ('Late', 'Late (Excused)') then true
        else false
      end as is_late,
      case
        when l.attendance_status = 'Late (Excused)' then 'Late (Excused)'
        when l.attendance_status = 'Late' then 'Late'
        else null
      end as late_label,
      public.internal_student_portal_record_penalty(
        l.attendance_status, true, l.scanned_at, l.time_out_at
      ) as penalty_amount,
      false as is_unattended
    from public.attendance_logs l
    inner join public.attendance_sessions s on s.id = l.session_id
    left join public.main_sessions ms on ms.id = s.main_session_id
    left join public.users creator on creator.id = s.created_by
    where (l.person_id = v_student.person_id or l.student_id = v_student.person_id)
      and s.status in ('Open', 'Closed', 'Archived')
      and s.trashed_at is null
      and (ms.id is null or ms.trashed_at is null)
  ),
  unattended_rows as (
    select
      s.id as session_id,
      s.title as session_title,
      s.department as department,
      nullif(btrim(creator.full_name), '') as created_by_name,
      creator.department as created_by_department,
      s.description as session_description,
      s.date as session_date,
      s.start_time,
      s.end_time,
      s.status as session_status,
      ms.name as main_session_name,
      null::timestamptz as time_in_at,
      null::timestamptz as time_out_at,
      null::text as raw_status,
      'Absent' as portal_status,
      false as is_late,
      null::text as late_label,
      public.internal_student_portal_record_penalty(null, false, null, null) as penalty_amount,
      true as is_unattended
    from public.attendance_sessions s
    left join public.main_sessions ms on ms.id = s.main_session_id
    left join public.users creator on creator.id = s.created_by
    where s.date < v_today
      and s.status in ('Open', 'Closed', 'Archived')
      and s.trashed_at is null
      and (ms.id is null or ms.trashed_at is null)
      and (
        s.department is null
        or public.normalize_department_code(s.department) = public.normalize_department_code(v_student.department)
      )
      and public.resolve_attendance_year_match(
        v_student.year_level,
        public.resolve_session_target_year_levels(s.target_year_levels, s.year_level)
      ) = 'intended'
      and not exists (
        select 1 from public.attendance_logs l
        where l.session_id = s.id
          and (l.person_id = v_student.person_id or l.student_id = v_student.person_id)
      )
  ),
  combined_history as (
    select * from attended_rows
    union all
    select * from unattended_rows
  ),
  ranked_history as (
    select *
    from combined_history
    order by session_date desc, start_time desc nulls last, session_id
    limit v_limit
    offset v_offset
  )
  select
    (select count(*)::int from combined_history),
    coalesce(jsonb_agg(
      jsonb_build_object(
        'session_id', h.session_id,
        'session_title', h.session_title,
        'department', h.department,
        'created_by_name', h.created_by_name,
        'created_by_department', h.created_by_department,
        'session_description', h.session_description,
        'main_session_name', h.main_session_name,
        'date', to_char(h.session_date, 'YYYY-MM-DD'),
        'start_time', h.start_time,
        'end_time', h.end_time,
        'session_status', h.session_status,
        'time_in', h.time_in_at,
        'time_out', h.time_out_at,
        'raw_status', h.raw_status,
        'portal_status', h.portal_status,
        'is_late', h.is_late,
        'late_label', h.late_label,
        'is_unattended', h.is_unattended,
        'penalty_php', h.penalty_amount
      )
    ), '[]'::jsonb)
  into v_total_count, v_records
  from ranked_history h;

  return jsonb_build_object(
    'status', 'ok',
    'total_count', v_total_count,
    'limit', v_limit,
    'offset', v_offset,
    'records', v_records
  );
end;
$$;

revoke all on function public.student_portal_get_attendance_history(text, int, int) from public;
grant execute on function public.student_portal_get_attendance_history(text, int, int) to anon, authenticated;
