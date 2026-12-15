import type { SessionReportContent } from "./session-report-content";
// Shared sessions store — backed by Supabase (`public.sessions` +
// `public.session_member_statuses` [normalized per-member status for group
// sessions] + `public.report_admin_edits` [append-only audit log]). Global
// cache refreshed through Realtime, auth/focus/reconnect and a visible-tab
// fallback. updateSession returns persistence success so callers can wait
// before closing a modal. Failed reads preserve the previous calendar.
//
// Multi-row writes (a group session touching its own row + N per-member
// rows) go through the `upsert_session_member_statuses` RPC (one DB
// transaction) so Realtime never shows a half-updated group session — same
// rationale as `replace_teacher_availability` in availability-store.ts.
//
// KNOWN LIMITATION (documented, not fixed in this lote): RLS on
// `session_member_statuses` only lets a student see THEIR OWN row for a
// group session (admin/the session's teacher see all). `evaluateGroupUnanimity`
// therefore can't see other members' choices from a student's own cache, so
// unanimous-cancel/reschedule detection only works reliably for admin/teacher
// callers today. Not a regression for this beta — every real beta user is on
// an individual plan, no group sessions in play yet. Revisit once
// groups-store.ts (Tier B) is migrated and group plans go live for real users.
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { withTimeout } from "./net-utils";
import { registerRehydrate } from "@/lib/auth-rehydrate";
import type { Database } from "@/integrations/supabase/types";
import { hydrateUserIdBridge, legacyToUuid, uuidToLegacySync } from "@/lib/user-id-bridge";
import { setCoverageNote } from "./coverage-notes-store";
import { saveSubskillEvaluation } from "./performance-store";
import { decrementGroupRemaining, activeMembersOf } from "./groups-store";
import { STATUS_PALETTE, statusTextColor } from "./status-palette";
import { notifyError } from "@/lib/notify";
import { subscribeExternalSchedule } from "./external-schedule-store";


export type ExtSessionStatus =
  | "scheduled"
  | "rescheduled"
  | "ready"
  | "rearranged"
  | "completed"
  | "absent"
  | "delayed"
  | "cancelled"
  | "pending_reschedule"
  | "no_show"
  // Student replaced this 1:1 with a Spotlight in the same slot. Not a strike,
  // not Cancelled, not Absent — its own status with its own indigo color.
  | "converted_to_spotlight";

// Optional refinement of an Absent or Cancelled status. All six sub-statuses
// count the session as accounted for but do NOT penalize attendance metrics
// (that's the whole point of a justification). They live alongside `status`
// so existing consumers keep working, and so a session can be Absent while
// still carrying "Absent Illness" context.
export type AttendanceSubStatus =
  | "absent_work"
  | "absent_illness"
  | "absent_vacation"
  | "cancelled_illness"
  | "cancelled_holiday"
  | "cancelled_work";

export interface ReportAdminEdit {
  at: string;
  actorId: string;
  actorName?: string;
  studentId?: string;
  field: "status" | "sub_status" | "member_status" | "member_sub_status";
  from: string;
  to: string;
  note?: string;
}

export interface ExtSession {
  is_sales_demo?: boolean;
  id: string;
  updated_at?: string;
  student_id: string;
  teacher_id: string;
  date_time: string; // ISO
  duration_minutes: number;
  teams_link: string;
  status: ExtSessionStatus;
  absent_cause?: "student" | "teacher";
  report_pdf_url?: string;
  report_content?: SessionReportContent;
  student_rating?: number;
  student_comment?: string;
  review_status?: "pending" | "reviewed" | "discarded";
  review_note?: string;
  notes?: string;
  attendance_delayed?: boolean;
  report_submitted_at?: string;
  origin?: "course" | "workshop" | "spotlight" | "group";
  session_credit?: "plan" | "courtesy" | "released";
  workshop_cohort_id?: string;
  workshop_template_id?: string;
  workshop_topic?: string;
  group_id?: string;
  member_statuses?: Record<string, ExtSessionStatus>;
  member_absent_cause?: Record<string, "student" | "teacher">;
  /** Sub-status for the top-level Absent/Cancelled status (1:1 sessions). */
  attendance_sub_status?: AttendanceSubStatus;
  /** Per-member sub-status (group sessions). */
  member_sub_statuses?: Record<string, AttendanceSubStatus>;
  /** True once submitSessionReport / submitGroupSessionReport has run.
   *  Locks the teacher out of editing statuses; Admin can still amend. */
  report_locked?: boolean;
  /** Ordered audit trail of Admin edits after `report_locked` was set. */
  report_admin_edits?: ReportAdminEdit[];
  cancellation_reason?: "illness" | "personal" | "major_issue" | "other";
  cancellation_note?: string;
  needs_substitute?: boolean;
  /** True once a substitute teacher has been assigned to cover this session. */
  covered_by_substitute?: boolean;
  report_comments?: string;
  /** True only for sessions auto-generated by the Bulk Scheduler as a
   *  replacement for a date that landed on an official holiday. */
  holiday_makeup?: boolean;
  /** 2026-08-14: timestamp of the FIRST time the student/teacher clicked
   *  their own existing "Connect"/"Join Live Session" button for this
   *  session (see logSessionConnect below). This is a click, not confirmed
   *  Teams presence — there is no Microsoft Graph API integration, and none
   *  is planned (see decision_teams_link_sustitucion memory). Written via
   *  the `log_session_connect` RPC, never a direct column update, so it
   *  stays correct under `sessions_write_update` RLS (students can't
   *  UPDATE `sessions` directly). */
  student_connected_at?: string;
  teacher_connected_at?: string;
  student_reschedule_used?: boolean;
  /** Server-owned hold: retained for Admin, excluded from operational schedules. */
  schedule_hold?: "suspended" | "frozen" | "needs_schedule";
}

export const SESSIONS_EVENT = "verbo:sessions-updated";

type SessionRow = Database["public"]["Tables"]["sessions"]["Row"];
type SessionInsert = Database["public"]["Tables"]["sessions"]["Insert"];
type SessionUpdate = Database["public"]["Tables"]["sessions"]["Update"];
type MemberStatusRow = Database["public"]["Tables"]["session_member_statuses"]["Row"];
type AdminEditRow = Database["public"]["Tables"]["report_admin_edits"]["Row"];

let sessionsCache: ExtSession[] = [];
let operationalCache: ExtSession[] = [];
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let hydrateGeneration = 0;
let refreshQueued = false;
const listeners = new Set<() => void>();
const SSR_SNAPSHOT: ExtSession[] = [];

function notify() {
  operationalCache = sessionsCache.filter((s) => !s.schedule_hold);
  listeners.forEach((cb) => cb());
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SESSIONS_EVENT));
}

// The same staff views render Academy sessions and in-person reservations.
subscribeExternalSchedule(notify);

function setSessionEntry(id: string, session: ExtSession | undefined, prepend?: ExtSession) {
  if (prepend) {
    sessionsCache = [prepend, ...sessionsCache];
    return;
  }
  if (session) {
    sessionsCache = sessionsCache.map((s) => (s.id === id ? session : s));
  } else {
    sessionsCache = sessionsCache.filter((s) => s.id !== id);
  }
}

function mapSessionRow(row: SessionRow, members: MemberStatusRow[], edits: AdminEditRow[]): ExtSession {
  const memberStatuses: Record<string, ExtSessionStatus> = {};
  const memberAbsentCause: Record<string, "student" | "teacher"> = {};
  const memberSubStatuses: Record<string, AttendanceSubStatus> = {};
  for (const m of members) {
    const legacyId = uuidToLegacySync(m.student_id);
    memberStatuses[legacyId] = m.status;
    if (m.absent_cause === "student" || m.absent_cause === "teacher") memberAbsentCause[legacyId] = m.absent_cause;
    if (m.attendance_sub_status) memberSubStatuses[legacyId] = m.attendance_sub_status;
  }
  const reportAdminEdits: ReportAdminEdit[] = edits
    .slice()
    .sort((a, b) => +new Date(a.at) - +new Date(b.at))
    .map((e) => ({
      at: e.at,
      actorId: uuidToLegacySync(e.actor_id),
      actorName: e.actor_name ?? undefined,
      studentId: e.student_id ? uuidToLegacySync(e.student_id) : undefined,
      field: e.field as ReportAdminEdit["field"],
      from: e.from_value,
      to: e.to_value,
      note: e.note ?? undefined,
    }));

  return {
    id: String(row.id),
    updated_at: row.updated_at,
    student_id: row.student_id ? uuidToLegacySync(row.student_id) : "",
    teacher_id: uuidToLegacySync(row.teacher_id),
    date_time: row.date_time,
    duration_minutes: row.duration_minutes,
    teams_link: row.teams_link,
    status: row.status,
    schedule_hold: row.schedule_hold === "suspended" || row.schedule_hold === "frozen" || row.schedule_hold === "needs_schedule" ? row.schedule_hold : undefined,
    is_sales_demo: (row as SessionRow & { is_sales_demo?: boolean }).is_sales_demo ?? false,
    student_reschedule_used: (row as SessionRow & {student_reschedule_used?: boolean}).student_reschedule_used ?? false,
    absent_cause: (row.absent_cause as "student" | "teacher" | null) ?? undefined,
    report_pdf_url: row.report_pdf_url ?? undefined,
    report_content: (row as SessionRow & { report_content?: SessionReportContent | null }).report_content ?? undefined,
    student_rating: row.student_rating ?? undefined,
    student_comment: row.student_comment ?? undefined,
    review_status: (row.review_status as ExtSession["review_status"]) ?? undefined,
    review_note: row.review_note ?? undefined,
    notes: row.notes ?? undefined,
    attendance_delayed: row.attendance_delayed ?? undefined,
    report_submitted_at: row.report_submitted_at ?? undefined,
    origin: row.origin ?? undefined,
    session_credit: row.session_credit ?? undefined,
    workshop_cohort_id: row.workshop_cohort_id !== null ? String(row.workshop_cohort_id) : undefined,
    workshop_template_id: row.workshop_template_id !== null ? String(row.workshop_template_id) : undefined,
    workshop_topic: row.workshop_topic ?? undefined,
    group_id: row.group_id !== null ? String(row.group_id) : undefined,
    attendance_sub_status: row.attendance_sub_status ?? undefined,
    report_locked: row.report_locked ?? undefined,
    cancellation_reason: row.cancellation_reason ?? undefined,
    cancellation_note: row.cancellation_note ?? undefined,
    needs_substitute: row.needs_substitute ?? undefined,
    covered_by_substitute: row.covered_by_substitute ?? undefined,
    report_comments: row.report_comments ?? undefined,
    holiday_makeup: row.holiday_makeup ?? undefined,
    student_connected_at: row.student_connected_at ?? undefined,
    teacher_connected_at: row.teacher_connected_at ?? undefined,
    member_statuses: Object.keys(memberStatuses).length ? memberStatuses : undefined,
    member_absent_cause: Object.keys(memberAbsentCause).length ? memberAbsentCause : undefined,
    member_sub_statuses: Object.keys(memberSubStatuses).length ? memberSubStatuses : undefined,
    report_admin_edits: reportAdminEdits.length ? reportAdminEdits : undefined,
  };
}

async function hydrate(): Promise<void> {
  if (hydrated) return;
  if (hydratePromise) return hydratePromise;
  const requestGeneration = hydrateGeneration;
  hydratePromise = (async () => {
    await hydrateUserIdBridge();
    const [sessionsRes, membersRes, editsRes] = await withTimeout(Promise.all([
      supabase.from("sessions").select("*"),
      supabase.from("session_member_statuses").select("*"),
      supabase.from("report_admin_edits").select("*"),
    ]),30_000,"Refreshing sessions");
    if (requestGeneration !== hydrateGeneration) return;
    if (sessionsRes.error) {
      toast.warning("Couldn't refresh sessions. Showing the last saved calendar; reconnect and try again.", {id:"sessions-refresh"});
      return;
    }
    if (membersRes.error) console.error("[sessions-store] failed to load session_member_statuses", membersRes.error);
    if (editsRes.error) console.error("[sessions-store] failed to load report_admin_edits", editsRes.error);

    const membersBySession = new Map<number, MemberStatusRow[]>();
    for (const m of (membersRes.data ?? []) as MemberStatusRow[]) {
      const list = membersBySession.get(m.session_id) ?? [];
      list.push(m);
      membersBySession.set(m.session_id, list);
    }
    const editsBySession = new Map<number, AdminEditRow[]>();
    for (const e of (editsRes.data ?? []) as AdminEditRow[]) {
      const list = editsBySession.get(e.session_id) ?? [];
      list.push(e);
      editsBySession.set(e.session_id, list);
    }

    sessionsCache = ((sessionsRes.data ?? []) as SessionRow[]).map((row) =>
      mapSessionRow(row, membersBySession.get(row.id) ?? [], editsBySession.get(row.id) ?? []),
    );
    hydrated = true;
    toast.dismiss("sessions-refresh");
    notify();
  })().catch(() => {
    if (requestGeneration === hydrateGeneration) {
      toast.warning("Couldn't refresh sessions. Showing the last saved calendar; reconnect and try again.", {id:"sessions-refresh"});
    }
  }).finally(() => {
    hydratePromise = null;
    if (refreshQueued) { refreshQueued = false; void hydrate(); }
  });
  await hydratePromise;
}

function invalidateAndRehydrate(reason?: "auth" | "refresh") {
  hydrateGeneration++;
  hydrated = false;
  if (reason === "auth") { sessionsCache = []; notify(); }
  if (hydratePromise) { refreshQueued = true; return; }
  void hydrate();
}

export async function refreshSessions(): Promise<void> {
  invalidateAndRehydrate("refresh");
  while (hydratePromise) await hydratePromise;
}

if (typeof window !== "undefined") {
  void hydrate();
  supabase
    .channel("sessions-changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "sessions" }, () => {
      invalidateAndRehydrate("refresh");
    })
    .subscribe(status => { if (status === "SUBSCRIBED") invalidateAndRehydrate("refresh"); });
  supabase
    .channel("session-member-statuses-changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "session_member_statuses" }, () => {
      invalidateAndRehydrate("refresh");
    })
    .subscribe();
  supabase
    .channel("report-admin-edits-changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "report_admin_edits" }, () => {
      invalidateAndRehydrate("refresh");
    })
    .subscribe();
  registerRehydrate(invalidateAndRehydrate, { critical: true });}

export function loadSessions(): ExtSession[] {
  if (!hydrated) void hydrate();
  return operationalCache;
}

export function upcomingCourtesySessions(studentId: string, sessions: readonly ExtSession[]) {
  const now = Date.now();
  return sessions.filter((session) =>
    session.student_id === studentId &&
    session.session_credit === "courtesy" &&
    !session.schedule_hold &&
    ["scheduled", "ready", "rescheduled", "rearranged", "delayed", "pending_reschedule"].includes(session.status) &&
    +new Date(session.date_time) >= now,
  ).sort((a, b) => +new Date(a.date_time) - +new Date(b.date_time));
}

/** Administration retains held classes so a new time can be assigned. */
export function loadAllSessions(): ExtSession[] {
  if (!hydrated) void hydrate();
  return sessionsCache;
}

export function canRemoveUnusedSession(session: ExtSession, studentId: string): boolean {
  return session.student_id === studentId && !!session.updated_at &&
    !session.group_id && !session.workshop_cohort_id && !session.workshop_template_id &&
    !session.is_sales_demo && (!session.origin || session.origin === "course") &&
    ["scheduled", "ready", "rescheduled", "rearranged", "delayed"].includes(session.status) &&
    !session.report_locked && !session.report_submitted_at && !session.report_pdf_url &&
    !session.report_content && session.student_rating == null &&
    !session.student_connected_at && !session.teacher_connected_at &&
    !Object.keys(session.member_statuses ?? {}).length && !session.report_admin_edits?.length;
}

export async function removeUnusedSessions(studentId: string, sessions: ExtSession[]): Promise<number | null> {
  try {
    const studentUuid = await legacyToUuid(studentId);
    if (!studentUuid) throw new Error("Student not found.");
    const { data, error } = await supabase.rpc("admin_remove_unused_sessions", {
      p_student_id: studentUuid,
      p_sessions: sessions.map(({ id, updated_at }) => ({ id, updated_at: updated_at ?? null })),
    });
    if (error) throw error;
    if (data !== sessions.length) throw new Error("Couldn't verify the session removal. Refresh and review the schedule.");
    const removedIds = new Set(sessions.map(({ id }) => id));
    sessionsCache = sessionsCache.filter(({ id }) => !removedIds.has(id));
    notify();
    await refreshSessions();
    return data;
  } catch (error) {
    void refreshSessions();
    notifyError((error as { message?: string })?.message ?? "Could not remove the selected sessions.");
    return null;
  }
}

/** Persist one admin batch atomically; the server owns the single email summary. */
export async function updateSessionsBulk(updates: Array<{ session: ExtSession; patch: Partial<ExtSession>; changeScope?: "one_off" | "regular" }>): Promise<boolean> {
  try {
    const payload = await Promise.all(updates.map(async ({ session, patch, changeScope }) => {
      const [teacherId, previousTeacherId] = await Promise.all([
        legacyToUuid(patch.teacher_id ?? session.teacher_id), legacyToUuid(session.teacher_id),
      ]);
      if (!teacherId || !previousTeacherId) throw new Error("Teacher not found");
      return { id: Number(session.id), expected_date_time: session.date_time, expected_teacher_id: previousTeacherId,
        change_scope: changeScope ?? "one_off",
        patch: { date_time: patch.date_time ?? session.date_time, teacher_id: teacherId,
          teams_link: patch.teams_link ?? session.teams_link, status: patch.status ?? session.status } };
    }));
    if (!payload.length) return true;
    const { error } = await supabase.rpc("admin_update_sessions", { p_updates: payload });
    if (error) throw error;
    await refreshSessions();
    return true;
  } catch (error) {
    notifyError(error instanceof Error ? error.message : (error as { message?: string })?.message ?? "Couldn't save the schedule. Refresh and try again.");
    return false;
  }
}

export function getSessionsSnapshot(): ExtSession[] {
  if (!hydrated) void hydrate();
  return operationalCache;
}

export function getServerSessionsSnapshot(): ExtSession[] {
  return SSR_SNAPSHOT;
}

export function subscribeSessions(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** All sessions that belong to a given Focus Workshop cohort. */
export function sessionsForCohort(cohortId: string): ExtSession[] {
  return loadSessions().filter(
    (s) => s.origin === "workshop" && s.workshop_cohort_id === cohortId,
  );
}

/** Generic "insert one new session row" — replaces the old localStorage
 *  `persistSessions(fullArray)` pattern (Supabase has no cheap "replace the
 *  whole table" primitive). Optimistic: returns a client-side session
 *  immediately (temp id), the real insert + id swap happen in the
 *  background. */
function createSessionInternal(input: Partial<ExtSession> & {
  student_id: string;
  teacher_id: string;
  date_time: string;
  duration_minutes: number;
  teams_link: string;
}): ExtSession {
  const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const optimistic: ExtSession = {
    status: "scheduled",
    ...input,
    id: tempId,
  };
  sessionsCache = [optimistic, ...sessionsCache];
  notify();

  void (async () => {
    const [studentUuid, teacherUuid] = await Promise.all([
      input.student_id ? legacyToUuid(input.student_id) : Promise.resolve(null),
      legacyToUuid(input.teacher_id),
    ]);
    if (!teacherUuid) {
      console.error("[sessions-store] unknown teacher id, dropping optimistic session", input.teacher_id);
      sessionsCache = sessionsCache.filter((s) => s.id !== tempId);
      notify();
      return;
    }
    const insert: SessionInsert = {
      student_id: studentUuid,
      teacher_id: teacherUuid,
      date_time: input.date_time,
      duration_minutes: input.duration_minutes,
      teams_link: input.teams_link,
      status: input.status ?? "scheduled",
      origin: input.origin,
      session_credit: input.session_credit === "courtesy" ? "courtesy" : undefined,
      attendance_sub_status: input.attendance_sub_status ?? null,
      holiday_makeup: input.holiday_makeup ?? false,
      notes: input.notes ?? null,
      group_id: input.group_id ? Number(input.group_id) : null,
      workshop_cohort_id: input.workshop_cohort_id ? Number(input.workshop_cohort_id) : null,
      workshop_template_id: input.workshop_template_id ? Number(input.workshop_template_id) : null,
      workshop_topic: input.workshop_topic ?? null,
    };
    const { data, error } = await supabase.from("sessions").insert(insert).select("*").single();
    if (error || !data) {
      console.error("[sessions-store] failed to create session", error);
      sessionsCache = sessionsCache.filter((s) => s.id !== tempId);
      notify();
      notifyError(error, { context: "Creating session" });
      return;
    }
    const created = mapSessionRow(data, [], []);
    sessionsCache = sessionsCache.map((s) => (s.id === tempId ? created : s));
    notify();
  })();

  return optimistic;
}

/** Public wrapper around `createSessionInternal` — the replacement for the
 *  old localStorage-era `persistSessions(fullArray)` escape hatch. Any
 *  caller (e.g. student-requests-store's claim/spotlight-conversion flows)
 *  that needs to materialize a brand-new session should use this instead of
 *  reaching into the cache directly. */
export function createSession(input: Partial<ExtSession> & {
  student_id: string;
  teacher_id: string;
  date_time: string;
  duration_minutes: number;
  teams_link: string;
}): ExtSession {
  return createSessionInternal(input);
}

/** Create an individual recurring schedule in one transaction. */
export async function createRecurringSessions(
  studentId: string,
  teacherId: string,
  slots: Array<Pick<ExtSession, "date_time" | "duration_minutes" | "teams_link" | "status" | "attendance_sub_status" | "holiday_makeup" | "session_credit">>,
) {
  const [studentUuid, teacherUuid] = await Promise.all([
    legacyToUuid(studentId), legacyToUuid(teacherId),
  ]);
  if (!studentUuid || !teacherUuid) throw new Error("Student or teacher account unavailable.");
  const { error } = await supabase.from("sessions").insert(slots.map((slot) => ({
    student_id: studentUuid,
    teacher_id: teacherUuid,
    date_time: slot.date_time,
    duration_minutes: slot.duration_minutes,
    teams_link: slot.teams_link,
    status: slot.status,
    attendance_sub_status: slot.attendance_sub_status ?? null,
    holiday_makeup: slot.holiday_makeup ?? false,
    session_credit: slot.session_credit === "courtesy" ? "courtesy" : null,
  })));
  if (error) throw new Error(error.message);
  await refreshSessions();
}

/** Adds one workshop session record to the shared sessions store. */
export function addWorkshopSession(input: {
  cohortId: string;
  templateId: string;
  teacherId: string;
  teamsLink: string;
  dateISO?: string;
  durationMinutes?: number;
  topic?: string;
}): ExtSession {
  return createSessionInternal({
    student_id: input.cohortId, // sentinel; workshop cohorts hold the roster
    teacher_id: input.teacherId,
    date_time: input.dateISO ?? "",
    duration_minutes: input.durationMinutes ?? 60,
    teams_link: input.teamsLink,
    status: "scheduled",
    origin: "workshop",
    workshop_cohort_id: input.cohortId,
    workshop_template_id: input.templateId,
    workshop_topic: input.topic,
  });
}

/** Create one Performance Session for a Group. Mirrors `addWorkshopSession`:
 *  `student_id` is a sentinel (any active roster member id) so surfaces that
 *  resolve group membership via `groupsByStudentId()` still work, while
 *  `group_id` is the real link.
 *
 *  Group ids and members now resolve to real Supabase records. The caller
 *  waits for both the session and its roster before showing success. */
export async function addGroupSession(input: {
  groupId: string;
  teacherId: string;
  teamsLink: string;
  dateISO?: string;
  durationMinutes?: number;
}): Promise<ExtSession | null> {
  const roster = activeMembersOf(input.groupId);
  if (roster.length === 0) return null;
  const memberIds = roster.map((m) => m.student_id);
  const [studentUuid, teacherUuid] = await Promise.all([
    legacyToUuid(roster[0].student_id), legacyToUuid(input.teacherId),
  ]);
  if (!studentUuid || !teacherUuid) throw new Error("Group member or teacher account unavailable");
  const { data, error } = await supabase.from("sessions").insert({
    student_id: studentUuid,
    group_id: Number(input.groupId),
    teacher_id: teacherUuid,
    date_time: input.dateISO ?? "",
    duration_minutes: input.durationMinutes ?? 60,
    teams_link: input.teamsLink,
    status: "scheduled",
  }).select("*").single();
  if (error || !data) throw new Error(error?.message ?? "Could not create group session");
  const rosterSaved = await upsertMemberStatuses({
    sessionId: String(data.id),
    members: memberIds.map((id) => ({ studentId: id, status: "scheduled" as ExtSessionStatus })),
  });
  if (!rosterSaved) {
    const { error: rollbackError } = await supabase.from("sessions").delete().eq("id", data.id);
    throw new Error(rollbackError ? "Session created but roster failed. Contact support before retrying." : "Could not save the group roster. Please retry.");
  }
  const session = { ...mapSessionRow(data, [], []), member_statuses: Object.fromEntries(memberIds.map((id) => [id, "scheduled" as ExtSessionStatus])) };
  sessionsCache = [session, ...sessionsCache.filter((s) => s.id !== session.id)];
  notify();
  return session;
}

export function updateWorkshopSession(id: string, patch: Partial<ExtSession>) {
  updateSession(id, patch);
}

export function removeWorkshopSession(id: string) {
  const prev = sessionsCache;
  sessionsCache = sessionsCache.filter((s) => s.id !== id);
  notify();
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return;
  void (async () => {
    const { error } = await supabase.from("sessions").delete().eq("id", numericId);
    if (error) {
      console.error("[sessions-store] failed to remove workshop session", error);
      sessionsCache = prev;
      notify();
      notifyError(error, { context: "Deleting session" });
    }
  })();
}

/** Background helper backing the multi-row RPC. Not exported — internal
 *  writes route through here; callers get the optimistic cache update
 *  synchronously via their own function, this just fires the real DB call. */
async function upsertMemberStatuses(input: {
  sessionId: string;
  setTopStatus?: ExtSessionStatus;
  setReportLocked?: boolean;
  reportSubmittedAt?: string;
  members: Array<{ studentId: string; status: ExtSessionStatus; absentCause?: "student" | "teacher"; subStatus?: AttendanceSubStatus | null }>;
}): Promise<boolean> {
  const numericId = Number(input.sessionId);
  if (!Number.isFinite(numericId)) return false;
  const membersPayload = await Promise.all(
    input.members.map(async (m) => ({
      studentId: await legacyToUuid(m.studentId),
      status: m.status,
      absentCause: m.absentCause ?? "",
      subStatus: m.subStatus ?? "",
    })),
  );
  if (membersPayload.some((m) => !m.studentId)) {
    console.error("[sessions-store] unknown student id in member_statuses payload");
    return false;
  }
  const { error } = await supabase.rpc("upsert_session_member_statuses", {
    p_session_id: numericId,
    p_set_top_status: input.setTopStatus !== undefined,
    p_top_status: input.setTopStatus ?? "scheduled",
    p_set_report_locked: input.setReportLocked !== undefined,
    p_report_locked: input.setReportLocked ?? false,
    // Runtime-nullable (the SQL function does `if ... or p_report_submitted_at
    // is not null` and only touches the column when it's actually provided),
    // but Supabase's codegen can't see that from a plain `timestamptz` param
    // and generates a non-null Args type — hence the cast.
    p_report_submitted_at: (input.reportSubmittedAt ?? null) as unknown as string,
    p_members: membersPayload,
  });
  if (error) {
    console.error("[sessions-store] upsert_session_member_statuses failed", error);
    return false;
  }
  return true;
}

/** Generic patcher — used by Lesson Plan (→ Ready) and by any other
 *  surface that needs to update a single session while keeping every
 *  consumer live-synced. A `member_statuses` key in the patch is treated as
 *  the FULL desired per-member map (matching the caller convention already
 *  in place, e.g. CancelSessionFlow spreads the previous map + one changed
 *  key) — every entry present gets upserted into `session_member_statuses`
 *  via the atomic RPC; entries removed from the map are NOT deleted (no
 *  caller relies on removal, only on adding/changing one member at a time). */
export async function updateSession(id: string, patch: Partial<ExtSession>): Promise<boolean> {
  const prev = sessionsCache.find((s) => s.id === id);
  if (!prev) { notifyError("Session unavailable", { context: "Updating session" }); return false; }
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return false;
  const next: ExtSession = { ...prev, ...patch };
  sessionsCache = sessionsCache.map((s) => (s.id === id ? next : s));
  notify();

  try {

  if (patch.member_statuses) {
    const members = Object.entries(patch.member_statuses).map(([studentId, status]) => ({
      studentId,
      status,
      absentCause: patch.member_absent_cause?.[studentId],
      subStatus: patch.member_sub_statuses?.[studentId],
    }));
    const ok = await upsertMemberStatuses({ sessionId: id, members });
      if (!ok) {
        sessionsCache = sessionsCache.map((s) => (s.id === id ? prev : s));
        notify();
        notifyError("Could not save the attendance/status change.", { context: "Updating session" });
        return false;
      }
    // member_statuses can arrive alongside a top-level status change too
    // (rare, but keep both effects consistent) — fall through to the plain
    // update below for every OTHER field in the patch.
  }

  const update: SessionUpdate = {};
  if (patch.status !== undefined) update.status = patch.status;
  if (patch.date_time !== undefined) update.date_time = patch.date_time;
  if (patch.duration_minutes !== undefined) update.duration_minutes = patch.duration_minutes;
  if (patch.teams_link !== undefined) update.teams_link = patch.teams_link;
  if (patch.notes !== undefined) update.notes = patch.notes ?? null;
  if (patch.absent_cause !== undefined) update.absent_cause = patch.absent_cause ?? null;
  if (patch.report_pdf_url !== undefined) update.report_pdf_url = patch.report_pdf_url ?? null;
  if (patch.student_rating !== undefined) update.student_rating = patch.student_rating ?? null;
  if (patch.student_comment !== undefined) update.student_comment = patch.student_comment ?? null;
  if (patch.review_status !== undefined) update.review_status = patch.review_status ?? null;
  if (patch.review_note !== undefined) update.review_note = patch.review_note ?? null;
  if (patch.attendance_delayed !== undefined) update.attendance_delayed = patch.attendance_delayed ?? null;
  if (patch.report_submitted_at !== undefined) update.report_submitted_at = patch.report_submitted_at ?? null;
  if (patch.attendance_sub_status !== undefined) update.attendance_sub_status = patch.attendance_sub_status ?? null;
  if (patch.report_locked !== undefined) update.report_locked = patch.report_locked ?? null;
  if (patch.cancellation_reason !== undefined) update.cancellation_reason = patch.cancellation_reason ?? null;
  if (patch.cancellation_note !== undefined) update.cancellation_note = patch.cancellation_note ?? null;
  if (patch.needs_substitute !== undefined) update.needs_substitute = patch.needs_substitute ?? null;
  if (patch.covered_by_substitute !== undefined) update.covered_by_substitute = patch.covered_by_substitute ?? null;
  if (patch.report_comments !== undefined) update.report_comments = patch.report_comments ?? null;
  if (patch.holiday_makeup !== undefined) update.holiday_makeup = patch.holiday_makeup ?? null;
  if (patch.workshop_topic !== undefined) update.workshop_topic = patch.workshop_topic ?? null;
  if ("teacher_id" in patch && patch.teacher_id) {
    const teacherUuid = await legacyToUuid(patch.teacher_id);
    if (!teacherUuid) throw new Error("Teacher unavailable");
    update.teacher_id = teacherUuid;
  }

  if (Object.keys(update).length === 0) return true;
  const { data, error } = await supabase.from("sessions").update(update).eq("id", numericId).select("*").single();
  if (error || !data) throw error ?? new Error("Session no longer writable");
  // Use the saved row, including server timestamps/fields, rather than an
  // optimistic value as proof of persistence.
  setSessionEntry(id, { ...next, ...mapSessionRow(data, [], []), member_statuses: next.member_statuses, member_absent_cause: next.member_absent_cause, member_sub_statuses: next.member_sub_statuses, report_admin_edits: next.report_admin_edits });
  notify();
  return true;
  } catch (error) {
    sessionsCache = sessionsCache.map(s => s.id === id ? prev : s);
    notify();
    notifyError(error, { context: "Updating session" });
    void refreshSessions();
    return false;
  }
}

/** Self-service status flip for a student's OWN non-group session — Can't
 *  Attend (→ absent), Cancel Without Rescheduling (→ cancelled), or a
 *  Reschedule Request (→ pending_reschedule). Routes through the
 *  `student_set_session_status` RPC instead of the generic updateSession()
 *  path: `sessions_write_update` RLS only allows admin/coordinator_ops/the
 *  owning teacher, so a direct student UPDATE was silently rejected (0 rows,
 *  no error) — the local cache flipped and a success toast showed, but the
 *  DB row never actually changed. The RPC validates ownership + a whitelist
 *  of forward transitions server-side. Optimistic like every other mutator
 *  in this file (cache flips immediately, rolls back on failure). */
export async function studentSetSessionStatus(
  id: string,
  status: Extract<ExtSessionStatus, "absent" | "cancelled" | "pending_reschedule">,
  cancellationNote?: string,
) {
  const prev = sessionsCache.find((s) => s.id === id);
  if (!prev) return false;
  const next: ExtSession = { ...prev, status, ...(cancellationNote ? { cancellation_note: cancellationNote } : {}) };
  sessionsCache = sessionsCache.map((s) => (s.id === id ? next : s));
  notify();

  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return false;

  try {
    const { error } = await supabase.rpc("student_set_session_status", {
      p_session_id: numericId,
      p_status: status,
      p_cancellation_note: cancellationNote,
    });
    if (error) {
      console.error("[sessions-store] student_set_session_status failed", error);
      sessionsCache = sessionsCache.map((s) => (s.id === id ? prev : s));
      notify();
      // This is exactly the case the comment above documents: the UI may
      // already have shown an optimistic "done" — this is the correction
      // when the server actually rejected it.
      notifyError(error, { context: "Updating your session" });
      return false;
    } else {
      // 2026-08-13 fix: a student cancelling/reschedule-requesting/reporting
      // "can't attend" had NO external signal at all — only the in-app bell
      // and the calendar, which is how a same-day cancellation went
      // completely unnoticed by both the teacher and admin. Fires the
      // teacher+admin notification email (+ a confirmation to the student)
      // via the notify-session-event Edge Function. Fire-and-forget: the
      // status change itself already succeeded above, an email hiccup
      // shouldn't roll that back.
      notifySessionEvent(numericId, status);
      return true;
    }
  } catch (error) {
    sessionsCache = sessionsCache.map(s => s.id === id ? prev : s); notify();
    notifyError(error, {context:"Updating your session"}); return false;
  }
}

/** Fires the `notify-session-event` Edge Function for a session status
 *  change or a freshly-generated report, so the relevant emails go out
 *  (teacher/admin alert + student confirmation, or the report-ready email).
 *  Best-effort — logs and swallows failures, never surfaces to the caller.
 *  2026-08-20: extended with 3 kinds beyond the original 4 (see
 *  RescheduleModal.tsx and lesson-plans-store.ts for their call sites) — the
 *  optional `extra.previousDateTime` is display-only (shown as "fecha
 *  anterior" in the reschedule emails), never used to decide recipients.
 *  2026-08-20 (later same day): added `reschedule_declined` — the other half
 *  of RescheduleModal's decline flow (see that file), with an optional
 *  `extra.reason` Admin can type, also display-only. */
export function notifySessionEvent(
  sessionId: string | number,
  kind:
    | "cancelled"
    | "absent"
    | "pending_reschedule"
    | "report_ready"
    | "reschedule_approved"
    | "admin_rescheduled"
    | "lesson_plan_ready"
    | "reschedule_declined",
  extra?: { previousDateTime?: string; reason?: string },
): void {
  const numericId = Number(sessionId);
  if (!Number.isFinite(numericId)) return;
  void supabase.functions.invoke("notify-session-event", { body: { sessionId: numericId, kind, ...(extra ? { extra } : {}) } })
    .then(({ data, error }) => {
      if (error || data?.ok === false) {
        console.error("[sessions-store] email notification not accepted", { kind, status: error?.name });
        toast.warning("Your change was saved, but an email notification couldn't be sent. Please let the Academy team know.");
      }
    })
    .catch(() => {
      toast.warning("Your change was saved, but an email notification couldn't be sent. Please let the Academy team know.");
    });
}

/** Atomically converts a student's own overlapping 1:1 session into a
 *  Spotlight session in the same slot, via the
 *  `student_convert_session_to_spotlight` RPC (SECURITY DEFINER — validates
 *  ownership + session status server-side, and refunds exactly +1 credit,
 *  never a caller-supplied amount). Replaces the old 3-call client path
 *  (updateSession + createSession + adjustRemainingSessions) which RLS
 *  rejected for a student caller — the UPDATE silently, the INSERT visibly
 *  (rolled back), and adjust_remaining_sessions with a real error (it only
 *  authorizes admin/the assigned teacher, not the student themselves).
 *  Not exported as optimistic: this crosses a status-flip + a brand-new row
 *  + a credit refund in one server transaction, so on success we just force
 *  a rehydrate rather than hand-rolling three separate optimistic patches
 *  for what's a rare, already-confirmed action. Returns the new session's
 *  id on success, null on failure (nothing changes client-side either way —
 *  Realtime/rehydrate is the only mutation path here). */
export async function convertOwnSessionToSpotlight(
  originalSessionId: string,
  spotlightContext: string,
): Promise<string | null> {
  const numericId = Number(originalSessionId);
  if (!Number.isFinite(numericId)) return null;
  const { data, error } = await supabase.rpc("student_convert_session_to_spotlight", {
    p_original_session_id: numericId,
    p_spotlight_context: spotlightContext,
  });
  if (error || data == null) {
    console.error("[sessions-store] student_convert_session_to_spotlight failed", error);
    return null;
  }
  invalidateAndRehydrate();
  return String(data);
}

/** Persist a student's rating for a completed session. Ratings of 3★ or
 *  below flip `review_status` to "pending" so the session enters the
 *  Flagged Reviews queue in Admin > Teachers. Higher ratings leave
 *  `review_status` untouched. */
export async function submitStudentRating(sessionId: string, rating: number, comment?: string): Promise<boolean> {
  const numericId = Number(sessionId);
  if (!Number.isFinite(numericId)) return false;
  const { error } = await supabase.rpc("student_rate_session" as never, {
    p_session_id: numericId, p_rating: rating, p_comment: comment?.trim() || null,
  } as never);
  if (error) {
    notifyError(error, { context: "Submitting session feedback" });
    return false;
  }
  invalidateAndRehydrate();
  return true;
}

/** Records the exact moment a student or teacher first clicks their own
 *  existing "Connect"/"Join Live Session" button for this session — a
 *  lightweight audit signal for Admin (Calendar/Overview), NOT real
 *  Microsoft Teams join/leave data (no Graph API integration, see
 *  decision_teams_link_sustitucion memory). Routed through the
 *  `log_session_connect` RPC (SECURITY DEFINER) rather than a direct
 *  column update: `sessions_write_update` RLS only allows admin/the owning
 *  teacher, so a student calling `updateSession` here would silently
 *  affect 0 rows exactly like the bug `studentSetSessionStatus` above
 *  already had to route around. First click per session/role wins
 *  (`coalesce` server-side) — a second click is a no-op both locally and
 *  server-side, so this is safe to call on every click without checking
 *  local state first. Optimistic, like every other mutator in this file;
 *  fire-and-forget from the caller's perspective (never blocks opening the
 *  video link — that navigation happens via the anchor's own `href`,
 *  unrelated to this call). */
export function logSessionConnect(sessionId: string, role: "student" | "teacher") {
  const prev = sessionsCache.find((s) => s.id === sessionId);
  const field = role === "student" ? "student_connected_at" : "teacher_connected_at";
  if (prev && prev[field]) return; // already logged locally, skip the round-trip
  const nowIso = new Date().toISOString();
  sessionsCache = sessionsCache.map((s) => (s.id === sessionId ? { ...s, [field]: s[field] ?? nowIso } : s));
  notify();

  const numericId = Number(sessionId);
  if (!Number.isFinite(numericId)) return;
  void (async () => {
    const { error } = await supabase.rpc("log_session_connect", {
      p_session_id: numericId,
      p_role: role,
    });
    if (error) {
      console.error("[sessions-store] log_session_connect failed", error);
      // No rollback: worst case the local optimistic timestamp is a few
      // seconds off from what the server would have recorded, or (if the
      // RPC's ownership check failed) never confirmed server-side at all —
      // either way, harmless for a best-effort audit signal, and Realtime
      // will correct the cache from the real row on the next sessions change.
    }
  })();
}

/** Final Session Report submit. Single source of truth for the four
 *  effects the spec requires:
 *    1. Session → Completed (Present/Delayed) or Absent (with cause).
 *    2. Attendance metadata (delayed flag).
 *    3. Real per-subskill scores flow into the same performance store
 *       the student dashboard + Teacher > Mis Alumnos read from.
 *    4. Any coverage note for (teacher, student) is cleared.
 *
 *  Not handled here on purpose: PDF generation and email dispatch.
 */
export async function submitSessionReport(input: {
  sessionId: string;
  teacherId: string;
  studentId: string;
  attendance: "present" | "delayed" | "absent";
  absentCause?: "student" | "teacher";
  subStatus?: AttendanceSubStatus | null;
  subskills: Record<string, number>;
  performance: { fluency: number; vocabulary: number; confidence: number; grammar: number };
  excludeFromPay?: boolean;
  reportContent?: SessionReportContent;
  reportComments?: string;
  /** Required "Class notes" write-up from the report form. Previously this
   *  was only ever baked into the generated PDF and never persisted to a
   *  queryable column — Admin had no way to see it without opening the PDF.
   *  Now saved to `sessions.notes` alongside everything else. */
  notes?: string;
}): Promise<ExtSession | null> {
  const prev = sessionsCache.find((s) => s.id === input.sessionId);
  if (!prev) return null;
  const status: ExtSessionStatus = input.attendance === "absent" ? "absent" : "completed";
  const numericId = Number(input.sessionId);
  if (!Number.isFinite(numericId)) return null;
  const reportRpc = input.reportContent?.version === 3 ? "submit_one_on_one_session_report_v3" : "submit_one_on_one_session_report_v2";
  const { data, error } = await supabase.rpc(reportRpc as never, {
    p_session_id: numericId,
    p_attendance: input.attendance,
    p_absent_cause: status === "absent" ? input.absentCause ?? "student" : null,
    p_sub_status: status === "absent" ? input.subStatus ?? null : null,
    p_subskills: input.subskills,
    p_performance: status === "absent" ? null : input.performance,
    p_report_comments: input.reportComments?.trim() || null,
    p_notes: input.notes?.trim() || null,
    p_exclude_pay: input.excludeFromPay ?? false,
    p_report_content: input.reportContent ?? null,
  } as never);
  if (error || !data) {
    notifyError(error ?? "Report was not saved", { context: "Submitting session report" });
    return null;
  }
  const saved = { ...prev, ...mapSessionRow(data as SessionRow, [], []) };
  setSessionEntry(input.sessionId, saved);
  notify();
  invalidateAndRehydrate();
  return saved;
}

// -----------------------------------------------------------------------------
// Group Session Report — one shared class, per-member attendance & evaluation.
// -----------------------------------------------------------------------------
export function submitGroupSessionReport(input: {
  sessionId: string;
  teacherId: string;
  groupId: string;
  perMember: Array<{
    studentId: string;
    attendance: "present" | "delayed" | "absent";
    absentCause?: "student" | "teacher";
    subStatus?: AttendanceSubStatus | null;
    subskills: Record<string, number>;
  }>;
}): ExtSession | null {
  const prev = sessionsCache.find((s) => s.id === input.sessionId);
  if (!prev) return null;

  const memberStatuses: Record<string, ExtSessionStatus> = { ...(prev.member_statuses ?? {}) };
  const memberAbsentCause: Record<string, "student" | "teacher"> = { ...(prev.member_absent_cause ?? {}) };
  const memberSubStatuses: Record<string, AttendanceSubStatus> = { ...(prev.member_sub_statuses ?? {}) };
  for (const m of input.perMember) {
    memberStatuses[m.studentId] = m.attendance === "absent" ? "absent" : "completed";
    if (m.attendance === "absent") memberAbsentCause[m.studentId] = m.absentCause ?? "student";
    if (m.attendance === "absent" && m.subStatus) memberSubStatuses[m.studentId] = m.subStatus;
  }
  const anyPresent = input.perMember.some((m) => m.attendance !== "absent");
  const nextTop: ExtSessionStatus = anyPresent ? "completed" : "absent";
  const reportSubmittedAt = new Date().toISOString();

  const optimistic: ExtSession = {
    ...prev,
    status: nextTop,
    member_statuses: memberStatuses,
    member_absent_cause: memberAbsentCause,
    member_sub_statuses: memberSubStatuses,
    report_submitted_at: reportSubmittedAt,
    report_locked: true,
  };
  sessionsCache = sessionsCache.map((s) => (s.id === input.sessionId ? optimistic : s));
  notify();

  void upsertMemberStatuses({
    sessionId: input.sessionId,
    setTopStatus: nextTop,
    setReportLocked: true,
    reportSubmittedAt,
    members: input.perMember.map((m) => ({
      studentId: m.studentId,
      status: m.attendance === "absent" ? "absent" : "completed",
      absentCause: m.attendance === "absent" ? (m.absentCause ?? "student") : undefined,
      subStatus: m.attendance === "absent" ? m.subStatus : undefined,
    })),
  }).then((ok) => {
    if (!ok) {
      sessionsCache = sessionsCache.map((s) => (s.id === input.sessionId ? prev : s));
      notify();
    }
  });

  for (const m of input.perMember) {
    if (m.attendance !== "absent" && Object.keys(m.subskills).length > 0) {
      saveSubskillEvaluation(input.sessionId, m.studentId, input.teacherId, m.subskills);
    }
    setCoverageNote(input.teacherId, m.studentId, "");
  }

  // Group progress advances exactly once (not per member), and only when the
  // class actually took place.
  const classOccurred = input.perMember.some(
    (m) => m.attendance !== "absent" || (m.absentCause ?? "student") === "student",
  );
  if (classOccurred) decrementGroupRemaining(input.groupId);

  return optimistic;
}

// -----------------------------------------------------------------------------
// Group Session Unanimity — Can't Attend flow.
// -----------------------------------------------------------------------------
export type GroupUnanimityOutcome =
  | { kind: "none" }
  | { kind: "unanimous_cancel" }
  | { kind: "unanimous_reschedule" };

/** Pure evaluator — returns what the top-level status *should* be given the
 *  current member_statuses map. Does not mutate. See file-header note: for a
 *  non-admin/non-teacher caller, `session.member_statuses` may only contain
 *  their own entry (RLS), so unanimity can under-detect for students today. */
export function evaluateGroupUnanimity(
  session: ExtSession,
  overrideMemberStatuses?: Record<string, ExtSessionStatus>,
): GroupUnanimityOutcome {
  if (!session.group_id) return { kind: "none" };
  const memberStatuses = overrideMemberStatuses ?? session.member_statuses ?? {};
  const rosterIds = activeMembersOf(session.group_id).map((m) => m.student_id);
  if (rosterIds.length === 0) return { kind: "none" };
  const values = rosterIds.map((id) => memberStatuses[id]);
  if (values.every((v) => v === "cancelled")) return { kind: "unanimous_cancel" };
  if (values.every((v) => v === "pending_reschedule")) return { kind: "unanimous_reschedule" };
  return { kind: "none" };
}

/** Applies a per-member cancel or reschedule to a group session and evaluates
 *  strict unanimity. Returns the outcome so the caller can toast / trigger a
 *  group-level Reschedule Request when unanimity flips top-level state. */
export async function applyGroupMemberCancellation(
  sessionId: string,
  studentId: string,
  memberStatus: "absent" | "cancelled" | "pending_reschedule",
  proposedDatetime?: string,
  lastReportSummary?: string,
): Promise<{ outcome: GroupUnanimityOutcome; topStatus: ExtSessionStatus } | null> {
  const sess = sessionsCache.find((s) => s.id === sessionId);
  if (!sess?.group_id || !studentId) return null;
  const numericId = Number(sessionId);
  if (!Number.isFinite(numericId)) return null;
  const { data, error } = await supabase.rpc("student_group_session_action" as never, {
    p_session_id: numericId, p_status: memberStatus,
    p_proposed_datetime: proposedDatetime ?? null,
    p_last_report_summary: lastReportSummary ?? null,
  } as never);
  if (error) { notifyError(error, { context: "Updating group session" }); return null; }
  const outcome = data as string | null;
  const kind = outcome === "unanimous_cancel" || outcome === "unanimous_reschedule" ? outcome : "none";
  const topStatus: ExtSessionStatus = kind === "unanimous_cancel" ? "cancelled" : kind === "unanimous_reschedule" ? "pending_reschedule" : sess.status;
  invalidateAndRehydrate();
  if (kind === "unanimous_cancel") notifySessionEvent(numericId, "cancelled");
  if (kind === "unanimous_reschedule") notifySessionEvent(numericId, "pending_reschedule");
  return {
    outcome: { kind }, topStatus,
  };
}

// -----------------------------------------------------------------------------
// Admin overrides after a Session Report is locked. No current call sites in
// the app (prepared for a future Admin UI) — implemented against the real
// schema (INSERT-only `report_admin_edits`, matching its append-only RLS).
// -----------------------------------------------------------------------------
export function adminAmendSession(
  sessionId: string,
  actor: { id: string; name?: string },
  edit: {
    studentId?: string;
    field: ReportAdminEdit["field"];
    to: string;
    note?: string;
  },
): ExtSession | null {
  const s = sessionsCache.find((x) => x.id === sessionId);
  if (!s) return null;

  let from = "";
  const patch: Partial<ExtSession> = {};
  if (edit.field === "status") {
    from = s.status;
    patch.status = edit.to as ExtSessionStatus;
  } else if (edit.field === "sub_status") {
    from = s.attendance_sub_status ?? "";
    patch.attendance_sub_status = (edit.to || undefined) as AttendanceSubStatus | undefined;
  } else if (edit.field === "member_status" && edit.studentId) {
    from = s.member_statuses?.[edit.studentId] ?? "";
    patch.member_statuses = { ...(s.member_statuses ?? {}), [edit.studentId]: edit.to as ExtSessionStatus };
  } else if (edit.field === "member_sub_status" && edit.studentId) {
    from = s.member_sub_statuses?.[edit.studentId] ?? "";
    const map = { ...(s.member_sub_statuses ?? {}) };
    if (edit.to) map[edit.studentId] = edit.to as AttendanceSubStatus;
    else delete map[edit.studentId];
    patch.member_sub_statuses = map;
  } else {
    return s;
  }

  const auditEntry: ReportAdminEdit = {
    at: new Date().toISOString(),
    actorId: actor.id,
    actorName: actor.name,
    studentId: edit.studentId,
    field: edit.field,
    from,
    to: edit.to,
    note: edit.note,
  };
  const optimistic: ExtSession = {
    ...s,
    ...patch,
    report_admin_edits: [...(s.report_admin_edits ?? []), auditEntry],
  };
  sessionsCache = sessionsCache.map((x) => (x.id === sessionId ? optimistic : x));
  notify();

  updateSession(sessionId, patch);

  const numericId = Number(sessionId);
  if (Number.isFinite(numericId)) {
    void (async () => {
      const actorUuid = await legacyToUuid(actor.id);
      const studentUuid = edit.studentId ? await legacyToUuid(edit.studentId) : null;
      if (!actorUuid) return;
      const { error } = await supabase.from("report_admin_edits").insert({
        session_id: numericId,
        actor_id: actorUuid,
        actor_name: actor.name ?? null,
        student_id: studentUuid,
        field: edit.field,
        from_value: from,
        to_value: edit.to,
        note: edit.note ?? null,
      });
      if (error) console.error("[sessions-store] failed to record admin edit", error);
    })();
  }

  return optimistic;
}

// -----------------------------------------------------------------------------
// Sub-status meta (labels, initials, palette, month-end justification window).
// -----------------------------------------------------------------------------
export const SUB_STATUS_META: Record<
  AttendanceSubStatus,
  { label: string; initials: string; parent: "absent" | "cancelled"; color: string }
> = {
  absent_work:       { label: "Absent Work",       initials: "AW", parent: "absent",    color: "#ea580c" },
  absent_illness:    { label: "Absent Illness",    initials: "AI", parent: "absent",    color: "#ea580c" },
  absent_vacation:   { label: "Absent Vacation",   initials: "AV", parent: "absent",    color: "#ea580c" },
  cancelled_illness: { label: "Cancelled Illness", initials: "CI", parent: "cancelled", color: "#cbd5e1" },
  cancelled_holiday: { label: "Cancelled Holiday", initials: "CH", parent: "cancelled", color: "#0891b2" },
  cancelled_work:    { label: "Cancelled Work",    initials: "CW", parent: "cancelled", color: "#cbd5e1" },
};

/** Sub-status justifications can only be applied or edited while the session's
 *  month is still open (until the last calendar day of that month). Admin
 *  overrides via `adminAmendSession` bypass this rule. */
export function isJustificationWindowOpen(sessionDateISO: string, now: Date = new Date()): boolean {
  const d = new Date(sessionDateISO);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
  return now.getTime() <= lastDay.getTime();
}

/** Cascade update: when a cohort's teacher or shared link changes, keep
 *  future/non-completed sessions in sync so admin.sessions and the cohort
 *  view stay consistent without manual re-entry. */
export function syncCohortFieldsToSessions(
  cohortId: string,
  patch: { teacher_id?: string; teams_link?: string },
) {
  for (const s of sessionsCache) {
    if (s.origin !== "workshop" || s.workshop_cohort_id !== cohortId) continue;
    if (s.status === "completed" || s.status === "absent" || s.status === "no_show") continue;
    updateSession(s.id, patch);
  }
}

/** Derived from the single status palette so the Workshop badges can never
 *  drift from the calendar / dashboard colors again. */
export const WORKSHOP_STATUS_META: Record<
  ExtSessionStatus,
  { label: string; bg: string; color: string }
> = Object.fromEntries(
  (Object.keys(STATUS_PALETTE) as Array<keyof typeof STATUS_PALETTE>).map((k) => [
    k,
    { label: STATUS_PALETTE[k].label, bg: STATUS_PALETTE[k].color, color: statusTextColor(k) },
  ]),
) as Record<ExtSessionStatus, { label: string; bg: string; color: string }>;

export const WORKSHOP_STATUS_OPTIONS: ExtSessionStatus[] = [
  "scheduled", "ready", "completed", "absent", "cancelled", "pending_reschedule", "no_show",
];

export function statusTone(s: ExtSessionStatus): "default" | "success" | "warning" | "danger" | "muted" {
  switch (s) {
    case "completed": return "success";
    case "absent":
    case "no_show": return "danger";
    case "delayed":
    case "pending_reschedule": return "warning";
    case "ready": return "default";
    default: return "muted"; // scheduled / rescheduled / rearranged / cancelled
  }
}

// ---------------------------------------------------------------------------
// Attendance — single shared source of truth for the "% of sessions attended"
// metric.
// ---------------------------------------------------------------------------
export interface StudentAttendanceSummary {
  completed: number;
  absent: number;
  pct: number;
}

export const ATTENDANCE_WINDOW_DAYS = 90;

export function studentAttendance(
  sessions: Array<{ student_id: string; status: string; date_time?: string }>,
  student: { id: string; attendance_percentage?: number },
): StudentAttendanceSummary {
  const cutoff = Date.now() - ATTENDANCE_WINDOW_DAYS * 86_400_000;
  const rows = sessions.filter((s) => {
    if (s.student_id !== student.id) return false;
    const t = s.date_time ? new Date(s.date_time).getTime() : NaN;
    return Number.isFinite(t) ? t >= cutoff && t <= Date.now() : false;
  });
  const completed = rows.filter((s) => s.status === "completed").length;
  const absent = rows.filter((s) => s.status === "absent").length;
  const total = completed + absent;
  const pct = student.attendance_percentage ?? (total > 0 ? Math.round((completed / total) * 100) : 0);
  return { completed, absent, pct };
}

// ---------------------------------------------------------------------------
// Latest teacher report snippet for a student.
// ---------------------------------------------------------------------------
export function lastCoveredSummaryFor(
  sessions: Array<{ student_id: string; status: string; date_time: string; report_comments?: string }>,
  studentId: string,
): string | undefined {
  const rows = sessions
    .filter((s) => s.student_id === studentId && s.status === "completed" && s.report_comments?.trim())
    .sort((a, b) => +new Date(b.date_time) - +new Date(a.date_time));
  const text = rows[0]?.report_comments?.trim();
  if (!text) return undefined;
  return text.length > 140 ? text.slice(0, 140).trim() + "…" : text;
}
