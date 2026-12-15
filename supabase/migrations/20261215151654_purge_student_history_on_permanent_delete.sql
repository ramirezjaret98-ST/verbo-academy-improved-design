-- Keep dependent-row cleanup in the same transaction as Supabase Auth's delete.
-- A staff strike belongs to the instructor and can outlive its source session.
alter table public.strikes alter column session_id drop not null;

-- Keep file locators after the database records commit so Storage API failures
-- can be retried. The queue is private and holds no student profile fields.
create table private.student_file_deletions (
  student_id uuid not null,
  bucket text not null,
  object_path text not null,
  primary key (student_id, bucket, object_path)
);

create function public.pending_student_file_deletions(p_student_id uuid)
returns table (bucket text, object_path text)
language sql
stable
security definer
set search_path = ''
as $$
  select file.bucket, file.object_path
  from private.student_file_deletions as file
  where file.student_id = p_student_id
  order by file.bucket, file.object_path;
$$;

create function public.ack_student_file_deletions(p_student_id uuid, p_bucket text, p_paths text[])
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.student_file_deletions
  where student_id = p_student_id and bucket = p_bucket and object_path = any(p_paths);
$$;

revoke all on function public.pending_student_file_deletions(uuid) from public, anon, authenticated;
revoke all on function public.ack_student_file_deletions(uuid, text, text[]) from public, anon, authenticated;
grant execute on function public.pending_student_file_deletions(uuid) to service_role;
grant execute on function public.ack_student_file_deletions(uuid, text, text[]) to service_role;

create function private.purge_deleted_student_records()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.sessions
    where student_id = old.id and (group_id is not null or workshop_cohort_id is not null)
  ) then
    raise exception 'A shared session has an individual student reference. Correct the session before deleting this account.';
  end if;

  -- Only collect managed paths from this student. Matching against Storage
  -- metadata also excludes external links and stale locators.
  insert into private.student_file_deletions (student_id, bucket, object_path)
  select old.id, object.bucket_id, object.name
  from storage.objects as object
  join (
    select 'content' as bucket, substring(file_url from '/storage/v1/object/(?:public|sign)/content/((?:vip-units|tailored-units)/[a-zA-Z0-9./_-]+)') as path
    from public.custom_units where student_id = old.id
    union
    select 'content', substring(report_pdf_url from '/storage/v1/object/(?:public|sign)/content/(session-reports/[a-zA-Z0-9./_-]+)')
    from public.sessions where student_id = old.id
    union
    select 'contracts', pdf_signed_path from public.student_contracts where student_id = old.id
    union
    select 'contracts', pdf_unsigned_path from public.student_contracts where student_id = old.id
    union
    select 'record-yourself', audio_path from public.record_submissions where student_id = old.id
  ) as item on item.bucket = object.bucket_id and item.path = object.name
  where not exists (
    select 1 from public.custom_units as unit
    where unit.student_id <> old.id and strpos(unit.file_url, '/' || item.bucket || '/' || item.path) > 0
  ) and not exists (
    select 1 from public.sessions as session
    where session.student_id is distinct from old.id and strpos(session.report_pdf_url, '/' || item.bucket || '/' || item.path) > 0
  ) and not exists (
    select 1 from public.course_units as unit where strpos(unit.pdf_url, '/' || item.bucket || '/' || item.path) > 0
  ) and not exists (
    select 1 from public.workshop_units as unit where strpos(unit.pdf_url, '/' || item.bucket || '/' || item.path) > 0
  ) and not exists (
    select 1 from public.student_contracts as contract
    where contract.student_id <> old.id and (contract.pdf_signed_path = item.path or contract.pdf_unsigned_path = item.path)
  ) and not exists (
    select 1 from public.record_submissions as submission
    where submission.student_id <> old.id and submission.audio_path = item.path
  )
  on conflict do nothing;

  delete from public.performance_ratings where student_id = old.id;
  delete from public.record_submissions where student_id = old.id;
  delete from public.student_contracts where student_id = old.id;
  delete from public.payment_log_entries where student_id = old.id;
  delete from public.manual_financial_entries where linked_student_id = old.id and linked_teacher_id is null;
  delete from public.report_admin_edits where student_id = old.id;
  delete from public.workshop_participants where student_id = old.id;
  delete from public.conduct_reports where target_id = old.id or reporter_id = old.id;
  delete from public.club_booking_events where student_id = old.id;
  delete from public.session_schedule_events where student_id = old.id;
  delete from public.student_suspensions where student_id = old.id;
  delete from private.lesson_plan_resequence_events where student_id = old.id;
  delete from private.sales_demo_setup_jobs where user_id = old.id;

  delete from public.lesson_plans as plan
  using public.custom_units as unit
  where plan.custom_unit_id = unit.id and unit.student_id = old.id;

  delete from public.custom_unit_completions as completion
  using public.sessions as session
  where completion.session_id = session.id and session.student_id = old.id;

  update public.strikes as strike
  set session_id = null
  from public.sessions as session
  where strike.session_id = session.id and session.student_id = old.id;

  delete from public.club_reports as report
  using public.sessions as session
  where report.session_id = session.id and session.student_id = old.id;

  update public.student_requests as request
  set origin_session_id = null
  from public.sessions as session
  where request.origin_session_id = session.id and session.student_id = old.id;

  return old;
end;
$$;

revoke all on function private.purge_deleted_student_records() from public, anon, authenticated, service_role;

create trigger purge_deleted_student_records
before delete on public.app_users
for each row
when (old.role = 'student')
execute function private.purge_deleted_student_records();
