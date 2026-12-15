create function public.admin_remove_unused_sessions(p_student_id uuid, p_sessions jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_checked integer := 0;
  v_past_credits integer := 0;
  v_guard text;
  v_session record;
begin
  if not (coalesce(private.is_super_admin(), false) or coalesce(private.is_coordinator_ops(), false)) then
    raise exception 'Only scheduling administrators can remove sessions' using errcode = '42501';
  end if;

  if p_student_id is null or p_sessions is null or jsonb_typeof(p_sessions) <> 'array' then
    raise exception 'Select the sessions to remove';
  end if;
  v_count := jsonb_array_length(p_sessions);
  if v_count = 0 then
    raise exception 'Select the sessions to remove';
  end if;

  for v_session in
    select s.*, requested.updated_at as expected_updated_at
    from public.sessions s
    join jsonb_to_recordset(p_sessions) as requested(id bigint, updated_at timestamptz) on requested.id = s.id
    where s.student_id = p_student_id
    order by s.id
    for update of s
  loop
    if v_session.expected_updated_at is null or v_session.updated_at is distinct from v_session.expected_updated_at
       or v_session.group_id is not null or v_session.workshop_cohort_id is not null
       or v_session.workshop_template_id is not null or v_session.is_sales_demo
       or (v_session.origin is not null and v_session.origin <> 'course')
       or v_session.status not in ('scheduled', 'ready', 'rescheduled', 'rearranged', 'delayed')
       or v_session.report_locked or v_session.report_submitted_at is not null or v_session.report_pdf_url is not null
       or v_session.report_content is not null or v_session.student_rating is not null
       or v_session.student_connected_at is not null or v_session.teacher_connected_at is not null
       or exists (select 1 from public.performance_ratings where session_id = v_session.id)
       or exists (select 1 from public.session_member_statuses where session_id = v_session.id)
       or exists (select 1 from public.report_admin_edits where session_id = v_session.id)
       or exists (select 1 from public.teacher_strikes where session_id = v_session.id)
    then
      raise exception 'Session % changed or has attendance or history. Refresh and review your selection.', v_session.id;
    end if;

    v_checked := v_checked + 1;
    -- The existing DELETE trigger returns future plan credits. This action also
    -- covers dates that passed without a session taking place.
    if v_session.session_credit = 'plan' and v_session.date_time <= now() then
      v_past_credits := v_past_credits + 1;
    end if;
  end loop;

  if v_checked <> v_count then
    raise exception 'Some selected sessions are no longer available. Refresh and review your selection.';
  end if;

  delete from public.sessions s
  where s.student_id = p_student_id
    and s.id in (select item.id from jsonb_to_recordset(p_sessions) as item(id bigint));
  get diagnostics v_checked = row_count;
  if v_checked <> v_count then
    raise exception 'The selected sessions changed. Refresh and try again.';
  end if;

  if v_past_credits > 0 then
    v_guard := current_setting('app.bypass_app_users_guard', true);
    perform public.adjust_remaining_sessions(p_student_id, v_past_credits);
    perform set_config('app.bypass_app_users_guard', coalesce(v_guard, ''), true);
  end if;
  return v_checked;
exception
  when foreign_key_violation then
    raise exception 'A selected session has a linked request or record. Deselect it and try again.'
      using errcode = '23503';
end;
$$;

revoke all on function public.admin_remove_unused_sessions(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.admin_remove_unused_sessions(uuid, jsonb) to authenticated;
