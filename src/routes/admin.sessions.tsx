import { academyDateTime, academyISO } from "@/lib/academy-time";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { USERS, userById } from "@/lib/mock-data";
import { assignedTeacherIdFor } from "@/lib/assignments-store";
import { notifySuccess } from "@/lib/notify";
import { isExternallyBlockedAt, refreshExternalSchedule } from "@/lib/external-schedule-store";
import {
  loadAllSessions,
  canRemoveUnusedSession,
  removeUnusedSessions,
  createRecurringSessions,
  updateSession,
  updateSessionsBulk,
  subscribeSessions,
  upcomingCourtesySessions,
  WORKSHOP_STATUS_META,
  type ExtSession,

  type ExtSessionStatus,
} from "@/lib/sessions-store";
import {
  hydrateStudents,
  getStudentVideoLink,
  setStudentVideoLink,
  subscribeStudents,
} from "@/lib/students-store";
import { Card, Pill, PrimaryButton, GhostButton, SectionTitle, AccentModal } from "@/components/verbo/ui";
import type { LucideIcon } from "lucide-react";
import { CalendarPlus, ChevronDown, ChevronUp, X, Pencil, AlertTriangle, Users, Building2, UserCheck, CalendarClock, FileText } from "lucide-react";
import { effectiveSessionCounts } from "@/lib/groups-store";
import { CandidatesModal } from "@/components/verbo/CandidatesModal";
import { RescheduleModal } from "@/components/verbo/RescheduleModal";
import { SessionReportModal } from "@/components/verbo/SessionReportModal";
import { ExternalTeacherBlocksManager } from "@/components/verbo/ExternalTeacherBlocks";
import { loadHolidays } from "@/lib/holidays-store";
import { computeCurrentProgress } from "@/lib/product-courses-store";


// Status → dropdown options + badge colors. Colors come from the single
// source of truth in calendar-events.ts / status-palette.ts.
const STATUS_META: Record<ExtSessionStatus, { label: string; bg: string; color: string }> = WORKSHOP_STATUS_META;


// The 7 statuses offered in the edit dropdown.
const STATUS_OPTIONS: ExtSessionStatus[] = [
  "scheduled", "ready", "completed", "absent", "cancelled", "pending_reschedule", "no_show",
];

export const Route = createFileRoute("/admin/sessions")({ component: Page });

const BRAND = "#01304a";
const ORANGE = "#f38934";

const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_INDEX = [1, 2, 3, 4, 5, 6]; // JS getDay()

function Page() {
  // Ensure the USERS singleton has persisted profile overrides applied so the
  // Video Call Link matches the Students view even if that page wasn't visited.
  const [, forceTick] = useState(0);
  const students = USERS.filter((u) => u.role === "student");
  const teachers = USERS.filter((u) => u.role === "teacher");
  const [sessions, setSessions] = useState<ExtSession[]>(() => loadAllSessions());

  useEffect(() => {
    hydrateStudents();
    forceTick((n) => n + 1);
  }, []);
  useEffect(() => subscribeSessions(() => setSessions(loadAllSessions())), []);
  useEffect(() => subscribeStudents(() => forceTick((n) => n + 1)), []);

  const [openStudent, setOpenStudent] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(true);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Sessions</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Bulk-schedule live classes and manage each student's calendar from a single executive view.
        </p>
      </div>

      <ExternalTeacherBlocksManager teachers={teachers} />
      <UnclaimedRequestsBanner />


      {/* Bulk schedule panel */}
      <Card className="!p-0 overflow-hidden border-l-4 border-l-[#f38934]">
        <button
          onClick={() => setBulkOpen((v) => !v)}
          className="flex w-full items-center justify-between px-6 py-4 text-left transition-colors hover:bg-secondary/40"
        >
          <div className="flex items-center gap-3">
            <div
              className="grid h-9 w-9 place-items-center rounded-lg text-white"
              style={{ backgroundColor: ORANGE }}
            >
              <CalendarPlus className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-foreground">Bulk Schedule Live Classes</div>
              <div className="text-xs text-muted-foreground">
                Generate a recurring batch across a date range in one click.
              </div>
            </div>
          </div>
          {bulkOpen ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
        </button>

        {bulkOpen && (
          <div className="border-t border-border px-6 py-6">
            <BulkScheduler
              students={students}
              teachers={teachers}
              existing={sessions}
            />
          </div>
        )}
      </Card>

      {/* Student cards grid */}
      <div>
        <SectionTitle>Students</SectionTitle>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {students.map((s) => {
            const counts = effectiveSessionCounts(s.id, { hired: s.hired_sessions, remaining: s.remaining_sessions });
            const { hired, remaining } = counts;
            const individual = counts.source === "individual";
            const allocated = individual ? Math.max(0, hired - remaining) : sessions.filter((x) => {
              const belongs = x.student_id === s.id
                || (!!x.member_statuses && Object.prototype.hasOwnProperty.call(x.member_statuses, s.id));
              if (!belongs || x.schedule_hold) return false;
              // For group sessions look at THIS student's per-member status
              // when it exists; fall back to the top-level status otherwise.
              const status = x.member_statuses?.[s.id] ?? x.status;
              return !["completed", "absent"].includes(status);
            }).length;
            const courtesy = individual ? upcomingCourtesySessions(s.id, sessions).length : 0;
            const pct = hired ? Math.min(100, (allocated / hired) * 100) : 0;
            const urgency =
              remaining === 0
                ? "urgent"
                : remaining <= 2 || (hired > 0 && remaining / hired <= 0.15)
                ? "warning"
                : "neutral";
            const urgencyBorder =
              urgency === "urgent"
                ? "border-l-4 border-l-[#b52904]"
                : urgency === "warning"
                ? "border-l-4 border-l-[#b45309]"
                : "border-l-4 border-l-[#01304a]";
            const urgencyShadow =
              urgency === "urgent"
                ? "0 0 0 1px rgba(181,41,4,0.05), 0 8px 22px -6px rgba(181,41,4,0.18)"
                : undefined;
            return (
              <button
                key={s.id}
                onClick={() => setOpenStudent(s.id)}
                className={`group rounded-2xl border border-border bg-card p-5 text-left shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-floating ${urgencyBorder}`}
                style={urgencyShadow ? { boxShadow: urgencyShadow } : undefined}
              >
                <div className="flex items-start justify-between">
                  <div>
                    <div className="text-base font-semibold text-foreground">{s.name}</div>
                    {sessions.some((x) => (x.student_id === s.id || !!x.member_statuses?.[s.id]) && x.schedule_hold === "needs_schedule") && (
                      <div className="mt-1 text-xs font-medium text-amber-700">Classes need a new time</div>
                    )}
                    <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Building2 className="h-3.5 w-3.5" />
                      {s.company ?? "—"}
                    </div>
                  </div>
                  {(() => {
                    const lv = computeCurrentProgress(s.id, s.product, s.contracted_levels ?? [], 0)?.levelName;
                    return <Pill tone="muted">{lv ?? "—"}</Pill>;
                  })()}
                </div>

                <div className="mt-5 rounded-xl border border-border bg-secondary/30 p-3">
                  <div className="flex items-center justify-between">
                    <div className="flex flex-col items-start gap-1">
                      <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{individual ? "Plan allocated" : "Scheduled"}</div>
                      <div className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-base font-semibold" style={{ backgroundColor: `${BRAND}15`, color: BRAND }}>
                        {allocated}
                        <span className="text-xs opacity-70">/ {hired}</span>
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{individual ? "Available to schedule" : "Remaining"}</div>
                      <div
                        className="inline-flex items-center justify-center rounded-lg px-2.5 py-1 text-base font-semibold"
                        style={{
                          backgroundColor: remaining === 0 ? "rgba(220,38,38,0.12)" : "rgba(243,137,52,0.14)",
                          color: remaining === 0 ? "#dc2626" : ORANGE,
                        }}
                      >
                        {remaining}
                      </div>
                    </div>
                  </div>
                  {courtesy > 0 && <div className="mt-2 text-xs font-semibold text-primary">{courtesy} upcoming {courtesy === 1 ? "courtesy session" : "courtesy sessions"}</div>}
                  <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: ORANGE }} />
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {openStudent && (
        <StudentSessionsModal
          studentId={openStudent}
          sessions={sessions}
          teachers={teachers}
          onClose={() => setOpenStudent(null)}
          onSave={updateSession}
        />
      )}
    </div>
  );
}

// ============== Bulk scheduler ==============
function BulkScheduler({
  students,
  teachers,
  existing,
}: {
  students: ReturnType<typeof USERS.filter>;
  teachers: ReturnType<typeof USERS.filter>;
  existing: ExtSession[];
}) {
  const [studentId, setStudentId] = useState(students[0]?.id ?? "");
  const defaultTeacher = useMemo(
    () => assignedTeacherIdFor(studentId) ?? teachers[0]?.id ?? "",
    [studentId, teachers],
  );
  const [teacherId, setTeacherId] = useState(defaultTeacher);
  useEffect(() => setTeacherId(defaultTeacher), [defaultTeacher]);

  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [time, setTime] = useState("19:00");
  const [days, setDays] = useState<number[]>([1, 3]); // Mon, Wed
  const [useDayTimes, setUseDayTimes] = useState(false);
  const [dayTimes, setDayTimes] = useState<Partial<Record<number, string>>>({});
  const [courtesy, setCourtesy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const student = students.find((s) => s.id === studentId);
  // Shared source of truth: the student's Video Call Link (Students profile).
  const teamsLink = student
    ? (getStudentVideoLink(student.id) || `https://teams.microsoft.com/l/meetup/${student.id}`)
    : "";

  const counts = student ? effectiveSessionCounts(student.id, {
    hired: student.hired_sessions,
    remaining: student.remaining_sessions,
  }) : undefined;
  const isIndividual = counts?.source === "individual";
  const scheduleCourtesy = isIndividual && courtesy;
  const pendingLegacy = existing.filter((session) => session.student_id === studentId &&
    !session.session_credit &&
    (isIndividual
      ? (!session.origin || session.origin === "course") &&
        ["scheduled", "ready", "rescheduled", "rearranged", "delayed", "pending_reschedule"].includes(session.status)
      : !["completed", "absent"].includes(session.status)),
  ).length;
  const remaining = Math.max(0, (isIndividual ? counts.remaining : counts?.hired ?? 0) - pendingLegacy);

  type GenSlot = { dateTime: string; holiday: boolean; makeup: boolean };
  const generated = useMemo<GenSlot[]>(() => {
    if (!startDate || !endDate || days.length === 0) return [];
    const timeForDay = (day: number) => (useDayTimes ? dayTimes[day] ?? time : time);
    if (days.some((day) => !timeForDay(day))) return [];
    const start = new Date(`${startDate}T00:00:00Z`);
    const end = new Date(`${endDate}T00:00:00Z`);
    if (end < start) return [];

    const holidaySet = new Set(loadHolidays().map((h) => h.date));
    const out: GenSlot[] = [];
    let pending = 0;
    let makeupSlots = 0;
    for (const date = new Date(start); date <= end || (pending > 0 && makeupSlots < 366); date.setUTCDate(date.getUTCDate() + 1)) {
      const weekday = date.getUTCDay();
      if (!days.includes(weekday)) continue;
      const dateKey = date.toISOString().slice(0, 10);
      const holiday = holidaySet.has(dateKey);
      const afterRange = date > end;
      out.push({ dateTime: academyISO(`${dateKey}T${timeForDay(weekday)}`), holiday, makeup: afterRange && !holiday });
      if (afterRange) {
        makeupSlots++;
        if (!holiday) pending--;
      } else if (holiday) pending++;
    }
    return out;
  }, [startDate, endDate, days, time, useDayTimes, dayTimes]);

  const holidayHits = generated.filter((g) => g.holiday).length;
  const makeupCount = generated.filter((g) => g.makeup).length;
  const consumingCount = generated.length - holidayHits;
  const overLimit = !scheduleCourtesy && consumingCount > remaining;

  useEffect(() => { setError(""); }, [startDate, endDate, time, days, useDayTimes, dayTimes, teacherId, studentId]);

  const toggleDay = (d: number) =>
    setDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));

  const assign = async () => {
    if (saving || !studentId || !teacherId || generated.length === 0 || overLimit) return;
    const duration = student?.session_duration ?? 60;
    setSaving(true);
    setError("");
    try {
      await refreshExternalSchedule(true);
      const current = loadAllSessions();
      const conflicts = generated.filter(({ dateTime, holiday }) => {
        const start = Date.parse(dateTime);
        return current.some((session) => {
          const booked = Date.parse(session.date_time);
          if (holiday) return session.student_id === studentId && session.teacher_id === teacherId &&
            booked === start && session.attendance_sub_status === "cancelled_holiday";
          return session.teacher_id === teacherId && !session.schedule_hold &&
            !["completed", "absent", "cancelled", "no_show"].includes(session.status) &&
            booked < start + duration * 60_000 && booked + session.duration_minutes * 60_000 > start;
        }) || (!holiday && isExternallyBlockedAt(teacherId, dateTime, duration));
      });
      if (conflicts.length) {
        const dates = conflicts.map(({ dateTime }) => academyDateTime(dateTime).replace("T", " "));
        setError(`These times are already booked (Mexico City): ${dates.join(", ")}. Adjust the schedule or release the affected in-person reservations before trying again.`);
        return;
      }
      await createRecurringSessions(studentId, teacherId, generated.map((slot) => ({
        date_time: slot.dateTime,
        duration_minutes: duration,
        teams_link: teamsLink,
        status: slot.holiday ? "cancelled" : "scheduled",
        attendance_sub_status: slot.holiday ? "cancelled_holiday" : undefined,
        session_credit: !slot.holiday && scheduleCourtesy ? "courtesy" : undefined,
        holiday_makeup: slot.makeup,
      })));
      setStartDate("");
      setEndDate("");
      notifySuccess("Recurring schedule saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the schedule.");
    } finally {
      setSaving(false);
    }
  };



  return (
    <fieldset className="min-w-0 space-y-5" disabled={saving}>
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        <Field label="Student">
          <select className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={studentId} onChange={(e) => setStudentId(e.target.value)}>
            {students.map((s) => <option key={s.id} value={s.id}>{s.name} — {s.company}</option>)}
          </select>
        </Field>
        <Field label="Teacher">
          <select className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={teacherId} onChange={(e) => setTeacherId(e.target.value)}>
            {teachers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label="MS Teams link (auto)">
          <input className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={teamsLink} readOnly />
        </Field>
        <Field label="Start date">
          <input type="date" className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </Field>
        <Field label="End date">
          <input type="date" className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </Field>
      </div>

      <Field label="Frequency (days of week)">
        <div className="mt-1 flex flex-wrap gap-2">
          {DAY_LABELS.map((lbl, i) => {
            const v = DAY_INDEX[i];
            const active = days.includes(v);
            return (
              <button
                key={v}
                type="button"
                aria-pressed={active}
                onClick={() => toggleDay(v)}
                className="cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors"
                style={
                  active
                    ? { backgroundColor: BRAND, color: "white", borderColor: BRAND }
                    : { backgroundColor: "transparent", color: "var(--foreground)", borderColor: "var(--border)" }
                }
              >
                {lbl}
              </button>
            );
          })}
        </div>
      </Field>

      <label className="flex w-fit cursor-pointer items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={useDayTimes} onChange={(event) => setUseDayTimes(event.target.checked)} className="accent-primary" />
        Set a different start time for each day
      </label>
      <div className="flex flex-wrap gap-3">
        {useDayTimes ? DAY_INDEX.filter((day) => days.includes(day)).map((day) => (
          <label key={day} className="text-xs font-medium">
            {DAY_LABELS[DAY_INDEX.indexOf(day)]}
            <input type="time" className="mt-1 block rounded-lg border border-input bg-background px-3 py-2 text-sm" value={dayTimes[day] ?? time}
              onChange={(event) => setDayTimes((previous) => ({ ...previous, [day]: event.target.value }))} />
          </label>
        )) : (
          <label className="text-xs font-medium">
            Session start time
            <input type="time" className="mt-1 block rounded-lg border border-input bg-background px-3 py-2 text-sm" value={time} onChange={(event) => setTime(event.target.value)} />
          </label>
        )}
      </div>
      <p className="text-xs text-muted-foreground">Times are in Mexico City.</p>

      {isIndividual && (
        <label className="flex w-fit cursor-pointer items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={courtesy} onChange={(event) => setCourtesy(event.target.checked)} className="accent-primary" />
          Schedule as courtesy
        </label>
      )}

      {generated.length > 0 && (
        <div
          className="flex items-start gap-3 rounded-xl border p-4 text-sm"
          style={
            overLimit
              ? { backgroundColor: "#fff4e6", borderColor: ORANGE, color: "#7a3d00" }
              : { backgroundColor: "var(--secondary)", borderColor: "var(--border)", color: "var(--foreground)" }
          }
        >
          {overLimit ? <AlertTriangle className="mt-0.5 h-4 w-4" style={{ color: ORANGE }} /> : <Users className="mt-0.5 h-4 w-4" />}
          <div>
            {overLimit ? (
              <>
                <div className="font-semibold">Attention: This range generates {consumingCount} plan sessions, but the student has {remaining} sessions available to schedule.</div>
                <div className="mt-0.5 text-xs">Please adjust the range to fit within the contracted plan.</div>
              </>
            ) : scheduleCourtesy ? (
              <div>This range will generate <span className="font-semibold">{consumingCount}</span> courtesy sessions.</div>
            ) : (
              <div>This range will generate <span className="font-semibold">{consumingCount}</span> plan sessions. <span className="font-semibold">{remaining}</span> sessions are available to schedule.</div>
            )}
            {holidayHits > 0 && (
              <div className="mt-1 text-xs">
                {holidayHits} session{holidayHits === 1 ? "" : "s"} fall on a holiday and will be auto-cancelled; {makeupCount} replacement session{makeupCount === 1 ? "" : "s"} were added at the end of the range.
              </div>
            )}

          </div>
        </div>
      )}

      {error && <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">{error}</p>}

      <div className="flex justify-end">
        <button
          onClick={assign}
          disabled={saving || overLimit || generated.length === 0 || !studentId || !teacherId}
          className="inline-flex cursor-pointer items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium text-white shadow-soft transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          style={{ backgroundColor: "#5fca16" }}
        >
          <CalendarPlus className="h-4 w-4" /> {saving ? "Saving…" : `Assign${generated.length > 0 ? ` (${consumingCount}${holidayHits > 0 ? ` +${holidayHits} holiday` : ""})` : ""}`}
        </button>
      </div>

    </fieldset>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="text-xs font-medium text-foreground">{label}</label>
      {children}
    </div>
  );
}

// ============== Per-student modal ==============
function StudentSessionsModal({
  studentId,
  sessions,
  teachers,
  onClose,
  onSave,
}: {
  studentId: string;
  sessions: ExtSession[];
  teachers: ReturnType<typeof USERS.filter>;
  onClose: () => void;
  onSave: (id: string, patch: Partial<ExtSession>) => Promise<boolean>;
}) {
  const student = userById(studentId);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState<ExtSession[] | null>(null);
  const [removing, setRemoving] = useState(false);

  const studentSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.student_id === studentId || !!s.member_statuses?.[studentId])
        .sort((a, b) => Number(!!b.schedule_hold) - Number(!!a.schedule_hold) || +new Date(a.date_time) - +new Date(b.date_time)),
    [sessions, studentId],
  );

  const removable = studentSessions.filter((session) => canRemoveUnusedSession(session, studentId));
  const selected = removable.filter((session) => selectedIds.includes(session.id));

  const confirmRemoval = async () => {
    if (!confirmation || removing) return;
    setRemoving(true);
    const count = await removeUnusedSessions(studentId, confirmation);
    setRemoving(false);
    setConfirmation(null);
    if (count === null) return;
    setSelectedIds([]);
    setSelecting(false);
    hydrateStudents();
    notifySuccess(count === 1 ? "Sesión eliminada. Horario liberado." : `${count} sesiones eliminadas. Horarios liberados.`);
  };

  // Shared source of truth: the student's Video Call Link (Students profile).
  const currentTeamsLink = getStudentVideoLink(studentId) || `https://teams.microsoft.com/l/meetup/${studentId}`;

  const applySessionEdit = async (id: string, patch: Partial<ExtSession>, rescheduleApplied = false) => {
    const s = sessions.find((x) => x.id === id);
    const finalPatch: Partial<ExtSession> = { ...patch };
    if (rescheduleApplied && s) {
      if (s.status === "scheduled" || s.status === "rescheduled") finalPatch.status = "rescheduled";
      else if (s.status === "rearranged") finalPatch.status = "rescheduled";
    }
    const saved = await onSave(id, finalPatch);
    if(saved) notifySuccess("Session updated.");
    return saved;
  };


  const applyBulk = async (opts: {
    teamsLink: string; teacherId: string; time: string; days: number[];
    sourceDays: number[]; permanent: boolean;
  }) => {
    const [hh, mm] = opts.time.split(":").map(Number);
    const updates: Array<{ session: ExtSession; patch: Partial<ExtSession>; changeScope: "one_off" | "regular" }> = [];
    for (const s of sessions) {
      if (s.student_id !== studentId) continue;
      if (+new Date(s.date_time) <= Date.now() || !["scheduled", "ready", "rescheduled", "rearranged", "delayed"].includes(s.status)) continue;
      // Treat the academy's wall clock as UTC while doing calendar arithmetic.
      const dtOriginal = new Date(academyDateTime(s.date_time) + ":00Z");
      // 2026-08-19: this used to retarget EVERY future session of the
      // student onto the new day/time pattern, with no way to leave some
      // weekdays untouched — e.g. moving just a Friday slot to Saturday
      // also silently overwrote Monday/Thursday's time to match. Jaret
      // reported this live (Ericka: Fri→Sat only, Mon/Thu must stay exactly
      // as-is). `sourceDays` (optional) now filters WHICH of the student's
      // current sessions this bulk edit is even allowed to touch — empty
      // means "all", same as before, so nothing changes for the common case
      // (just updating the link/teacher for everyone).
      if (opts.sourceDays.length > 0 && !opts.sourceDays.includes(dtOriginal.getUTCDay())) continue;
      const patch: Partial<ExtSession> = { teams_link: opts.teamsLink, teacher_id: opts.teacherId };
      const dt = new Date(dtOriginal);
      dt.setUTCHours(hh, mm, 0, 0);
      if (opts.days.length > 0 && !opts.days.includes(dt.getUTCDay())) {
        for (let i = 1; i <= 7; i++) {
          const d = new Date(dt); d.setUTCDate(d.getUTCDate() + i);
          if (opts.days.includes(d.getUTCDay())) { dt.setUTCDate(dt.getUTCDate() + i); break; }
        }
      }
      patch.date_time = academyISO(dt.toISOString().slice(0, 16));
      // Only flip the status when the date/time actually moved — mirrors
      // the single-session edit's `dateChanged` check above. Before an
      // earlier fix, applyBulk() marked EVERY affected session as
      // "rescheduled" unconditionally, even ones whose computed time landed
      // back on the exact same instant — confirmed live 2026-08-19: one
      // teacher had 39 sessions stuck on "rescheduled" after a single bulk
      // edit. 2026-08-19 (later same day): `permanent` lets Jaret keep the
      // result as "Scheduled" for a lasting change to the pattern (e.g. a
      // student's slot permanently moving to a new day) instead of
      // "Rescheduled", which reads as a one-off — same choice already
      // available on the single-session edit above.
      const dateChanged = +new Date(patch.date_time) !== +new Date(s.date_time);
      if ((dateChanged || opts.permanent) && (s.status === "scheduled" || s.status === "rescheduled" || s.status === "rearranged")) {
        patch.status = opts.permanent ? "scheduled" : "rescheduled";
      }
      // "ready" describes a saved lesson plan. A schedule move must retain it.
      updates.push({ session: s, patch, changeScope: opts.permanent ? "regular" : "one_off" });
    }
    if (!await updateSessionsBulk(updates)) return false;
    setStudentVideoLink(studentId, opts.teamsLink);
    setBulkOpen(false);
    notifySuccess(`${updates.length} session${updates.length === 1 ? "" : "s"} updated. Schedule changes are sent in one summary per recipient.`);
    return true;
  };

  return (
    <AccentModal
      background="linear-gradient(150deg, var(--orange-400) 0%, var(--orange-500) 55%, var(--orange-600) 100%)"
      iconTint="#f38934"
      icon={CalendarClock}
      eyebrow="Student Calendar"
      title={
        <>
          <span>{student?.name}</span>
          <span className="mt-0.5 block text-sm font-normal text-white/80">
            {student?.company} · {student?.hired_plan}
          </span>
        </>
      }
      watermark={{ type: "text", value: "SESSIONS" }}
      maxWidth="max-w-3xl"
      onClose={() => { if (!removing) onClose(); }}
    >
      <div className="max-h-[75vh] overflow-y-auto p-6">
        <div className="mb-5 flex flex-wrap justify-end gap-2">
          {(removable.length > 0 || selecting) && (
            <GhostButton
              disabled={removing}
              onClick={() => {
                setSelectedIds([]);
                setConfirmation(null);
                setEditingId(null);
                setBulkOpen(false);
                setSelecting(!selecting);
              }}
              className="!px-3 !py-2 text-xs text-destructive"
            >
              {selecting ? "Salir de la selección" : "Eliminar sesiones"}
            </GhostButton>
          )}
          <button
            disabled={selecting}
            onClick={() => setBulkOpen((v) => !v)}
            className={`inline-flex cursor-pointer items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
              bulkOpen
                ? "bg-[#f38934] text-white hover:bg-[#e07c2b]"
                : "bg-white text-[#b45309] shadow-soft ring-1 ring-[#f38934]/40 hover:bg-[#fff5ec]"
            }`}
          >
            <Pencil className="h-3.5 w-3.5" /> Edit Bulk Schedule / Link
          </button>
        </div>

        {selecting && (
          <div className="mb-4 rounded-lg border border-border p-3 text-sm">
            {confirmation ? (
              <>
                <p className="font-semibold">¿Eliminar {confirmation.length} {confirmation.length === 1 ? "sesión" : "sesiones"} de {student?.name}?</p>
                <p className="mt-1 text-muted-foreground">
                  Se liberarán los horarios, se devolverán los créditos descontados de estas reservas y se eliminarán sus planeaciones. Confirma que estas sesiones no se impartieron.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <GhostButton disabled={removing} onClick={() => setConfirmation(null)}>Volver</GhostButton>
                  <button type="button" disabled={removing} onClick={() => void confirmRemoval()}
                    className="cursor-pointer rounded-lg bg-destructive px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
                    {removing ? "Eliminando…" : "Confirmar eliminación"}
                  </button>
                </div>
              </>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={removable.length > 0 && selected.length === removable.length}
                    disabled={removable.length === 0}
                    onChange={(event) => setSelectedIds(event.target.checked ? removable.map(({ id }) => id) : [])} />
                  Seleccionar todas las disponibles ({removable.length})
                </label>
                <button type="button" disabled={!selected.length} onClick={() => setConfirmation(selected)}
                  className="cursor-pointer rounded-lg bg-destructive px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
                  Eliminar seleccionadas ({selected.length})
                </button>
              </div>
            )}
          </div>
        )}

        {bulkOpen && (
          <BulkEditForm
            teachers={teachers}
            currentTeamsLink={currentTeamsLink}
            currentTeacherId={studentSessions.find((s) => !["completed","absent"].includes(s.status))?.teacher_id ?? teachers[0]?.id ?? ""}
            onCancel={() => setBulkOpen(false)}
            onApply={applyBulk}
          />
        )}

        <div className="mt-5 overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-secondary text-left text-xs uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">Teacher</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {studentSessions.length === 0 && (
                <tr><td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">No scheduled sessions yet.</td></tr>
              )}
              {studentSessions.map((s) => (
                <SessionRow
                  key={s.id}
                  session={s}
                  teachers={teachers}
                  editing={editingId === s.id}
                  selection={selecting ? {
                    checked: selectedIds.includes(s.id),
                    disabled: !!confirmation || !canRemoveUnusedSession(s, studentId),
                    onChange: (checked) => setSelectedIds((ids) => checked ? [...ids, s.id] : ids.filter((id) => id !== s.id)),
                  } : undefined}
                  onEdit={() => setEditingId(s.id)}
                  onCancelEdit={() => setEditingId(null)}
                  onSubmit={async (patch, rescheduled) => {
                    const saved = await applySessionEdit(s.id, patch, rescheduled);
                    if(saved) setEditingId(null);
                    return saved;
                  }}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </AccentModal>

  );
}

function SessionRow({
  session,
  teachers,
  editing,
  selection,
  onEdit,
  onCancelEdit,
  onSubmit,
}: {
  session: ExtSession;
  teachers: ReturnType<typeof USERS.filter>;
  editing: boolean;
  selection?: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void };
  onEdit: () => void;
  onCancelEdit: () => void;
  onSubmit: (patch: Partial<ExtSession>, rescheduled: boolean) => Promise<boolean>;
}) {
  const teacher = userById(session.teacher_id);
  const dt = new Date(session.date_time);
  const dateInput = academyDateTime(session.date_time);

  const [date, setDate] = useState(dateInput);
  const [teacherId, setTeacherId] = useState(session.teacher_id);
  const [status, setStatus] = useState<ExtSessionStatus>(session.status);
  const [absentCause, setAbsentCause] = useState<"student" | "teacher">(session.absent_cause ?? "student");
  const [candidatesOpen, setCandidatesOpen] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  const renderStatus = (s: ExtSessionStatus) => {
    const meta = STATUS_META[s] ?? STATUS_META.scheduled;
    return (
      <span
        className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium"
        style={{ backgroundColor: meta.bg, color: meta.color }}
      >
        {meta.label}
      </span>
    );
  };

  if (!editing) {
    return (
      <tr className="border-t border-border">
        <td className="px-4 py-3 text-foreground">{dt.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
        <td className="px-4 py-3 text-muted-foreground">{teacher?.name}</td>
        <td className="px-4 py-3">
          <div className="flex items-center gap-1.5">
            {session.schedule_hold ? (
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                title="This class does not occupy a time slot or appear on calendars. Assign a new time after reactivation if needed.">
                {session.schedule_hold === "suspended" ? "Suspended · slot released" : session.schedule_hold === "frozen" ? "Frozen · slot released" : "Needs a new time"}
              </span>
            ) : renderStatus(session.status)}
            {session.status === "absent" && (
              <span className="text-[10px] font-medium text-muted-foreground">
                {(session.absent_cause ?? "student") === "teacher" ? "· Teacher" : "· Student"}
              </span>
            )}
            {session.session_credit === "courtesy" && <Pill tone="muted">Courtesy</Pill>}
            {session.holiday_makeup && (
              <span
                className="inline-flex items-center rounded-full bg-[#92400e] px-2 py-0.5 text-[10px] font-semibold text-white"
                title="Replacement for a session that fell on a holiday"
              >
                Holiday Makeup
              </span>
            )}

            {session.needs_substitute && (
              <span className="rounded-full bg-[#b45309] px-1.5 py-0.5 text-[10px] font-semibold text-white">Needs Substitute</span>
            )}
          </div>
        </td>
        <td className="px-4 py-3">
          {selection ? (
            <div className="flex justify-end p-1.5">
              <input type="checkbox" aria-label={`Seleccionar sesión del ${dateInput.replace("T", " ")}`}
                checked={selection.checked} disabled={selection.disabled}
                onChange={(event) => selection.onChange(event.target.checked)} />
            </div>
          ) : <div className="flex justify-end gap-1.5">
            {session.report_submitted_at && (
              <button
                onClick={() => setReportOpen(true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[#01304a] px-2 py-1 text-[11px] font-semibold text-white transition-opacity hover:opacity-90"
                title="View Session Report"
              >
                <FileText className="h-3 w-3" /> View Report
              </button>
            )}
            {session.needs_substitute && (
              <button
                onClick={() => setCandidatesOpen(true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[#b45309] px-2 py-1 text-[11px] font-semibold text-white transition-opacity hover:opacity-90"
                title="View Candidates"
              >
                <UserCheck className="h-3 w-3" /> View Candidates
              </button>
            )}
            <button
              onClick={() => setRescheduleOpen(true)}
              className="cursor-pointer rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title="Request Reschedule"
            >
              <CalendarClock className="h-3.5 w-3.5" />
            </button>
            <button onClick={onEdit} className="cursor-pointer rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground" title="Edit">
              <Pencil className="h-3.5 w-3.5" />
            </button>
            {reportOpen && (
              <SessionReportModal session={session} onClose={() => setReportOpen(false)} />
            )}
            {candidatesOpen && (
              <CandidatesModal sessionId={session.id} onClose={() => setCandidatesOpen(false)} />
            )}
            {rescheduleOpen && (
              <RescheduleModal
                session={session}
                kind={session.group_id ? "group" : "individual"}
                onClose={() => setRescheduleOpen(false)}
              />
            )}
          </div>}
        </td>
      </tr>
    );
  }

  return (
    <tr className="border-t border-border bg-secondary/30">
      <td className="px-4 py-3">
        <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs" />
      </td>
      <td className="px-4 py-3">
        <select value={teacherId} onChange={(e) => setTeacherId(e.target.value)} className="w-full cursor-pointer rounded-md border border-input bg-background px-2 py-1.5 text-xs">
          {teachers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </td>
      <td className="px-4 py-3">
        <select value={status} onChange={(e) => setStatus(e.target.value as ExtSessionStatus)} className="w-full cursor-pointer rounded-md border border-input bg-background px-2 py-1.5 text-xs">
          {STATUS_OPTIONS.map((s) => <option key={s} value={s}>{STATUS_META[s].label}</option>)}
        </select>
        {status === "absent" && (
          <div className="mt-2">
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Caused by <span className="text-destructive">*</span></label>
            <select value={absentCause} onChange={(e) => setAbsentCause(e.target.value as "student" | "teacher")} className="w-full cursor-pointer rounded-md border border-input bg-background px-2 py-1.5 text-xs">
              <option value="student">Student</option>
              <option value="teacher">Teacher</option>
            </select>
            <p className="mt-1 text-[10px] leading-tight text-muted-foreground">
              Mark <span className="font-medium">Teacher</span> only if the teacher didn't connect or cancelled without notice — this feeds the teacher's reliability KPIs.
            </p>
          </div>
        )}
      </td>
      <td className="px-4 py-3">
        <div className="flex justify-end gap-2">
          <GhostButton onClick={onCancelEdit} className="!px-3 !py-1 text-xs">Cancel</GhostButton>
          <PrimaryButton
            onClick={() => {
              const newIso = academyISO(date);
              const dateChanged = newIso !== session.date_time;
              // Manual status choice wins; only auto-mark rescheduled when the
              // admin left the status untouched but moved the date.
              const statusChanged = status !== session.status;
              onSubmit(
                {
                  date_time: newIso,
                  teacher_id: teacherId,
                  status,
                  absent_cause: status === "absent" ? absentCause : undefined,
                },
                dateChanged && !statusChanged,
              );
            }}
            className="!px-3 !py-1 text-xs"
            style={{ backgroundColor: "#5fca16" }}
          >
            Save
          </PrimaryButton>
        </div>
      </td>
    </tr>
  );
}

/** Solid section banner, same pattern as the Teacher/Group modals. */
function SectionBanner({ icon: Icon, label, color }: { icon: LucideIcon; label: string; color: string }) {
  return (
    <div
      className="mb-4 flex items-center gap-2 rounded-lg px-3 py-1.5"
      style={{ backgroundColor: color }}
    >
      <Icon className="h-3.5 w-3.5 text-white" />
      <span className="text-[11px] font-semibold uppercase tracking-wider text-white">{label}</span>
    </div>
  );
}

// ============== Bulk edit form (inside student modal) ==============
function BulkEditForm({
  teachers,
  currentTeamsLink,
  currentTeacherId,
  onCancel,
  onApply,
}: {
  teachers: ReturnType<typeof USERS.filter>;
  currentTeamsLink: string;
  currentTeacherId: string;
  onCancel: () => void;
  onApply: (opts: {
    teamsLink: string; teacherId: string; time: string; days: number[];
    sourceDays: number[]; permanent: boolean;
  }) => Promise<boolean>;
}) {
  const [teamsLink, setTeamsLink] = useState(currentTeamsLink);
  const [teacherId, setTeacherId] = useState(currentTeacherId);
  const [time, setTime] = useState("19:00");
  const [days, setDays] = useState<number[]>([]);
  // 2026-08-19: lets this bulk edit target only sessions currently on
  // specific weekday(s) — e.g. "only my Friday sessions" — instead of
  // always touching the student's whole future schedule. Empty = all days,
  // matching the original (unfiltered) behavior.
  const [sourceDays, setSourceDays] = useState<number[]>([]);
  const [permanent, setPermanent] = useState(false);
  const [saving, setSaving] = useState(false);

  const toggleDay = (d: number) =>
    setDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));
  const toggleSourceDay = (d: number) =>
    setSourceDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));

  return (
    <div className="mb-5 rounded-xl border p-5" style={{ borderColor: BRAND, backgroundColor: "#f5f8fa" }}>
      <SectionBanner icon={Pencil} label="Bulk Edit · Future sessions only" color="#f38934" />
      <p className="mb-4 text-xs text-muted-foreground">Schedule changes are sent in one summary per person, including all their affected sessions.</p>

      <div className="grid gap-4 md:grid-cols-2">
        <Field label="MS Teams Link (applied to all future sessions)">
          <input
            value={teamsLink}
            onChange={(e) => setTeamsLink(e.target.value)}
            className="mt-1.5 w-full cursor-text rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
          />
        </Field>
        <Field label="Update Teacher">
          <select
            value={teacherId}
            onChange={(e) => setTeacherId(e.target.value)}
            className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
          >
            {teachers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label="New Time Slot">
          <input
            type="time"
            value={time}
            onChange={(e) => setTime(e.target.value)}
            className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
          />
        </Field>
        <Field label="Move to day(s) (optional)">
          <div className="mt-1.5 flex flex-wrap gap-2">
            {DAY_LABELS.map((lbl, i) => {
              const v = DAY_INDEX[i];
              const active = days.includes(v);
              return (
                <button
                  key={v}
                  onClick={() => toggleDay(v)}
                  className="cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors"
                  style={
                    active
                      ? { backgroundColor: BRAND, color: "white", borderColor: BRAND }
                      : { backgroundColor: "transparent", color: "var(--foreground)", borderColor: "var(--border)" }
                  }
                >
                  {lbl}
                </button>
              );
            })}
          </div>
        </Field>
        <Field label="Only apply to sessions currently on (optional)">
          <div className="mt-1.5 flex flex-wrap gap-2">
            {DAY_LABELS.map((lbl, i) => {
              const v = DAY_INDEX[i];
              const active = sourceDays.includes(v);
              return (
                <button
                  key={v}
                  onClick={() => toggleSourceDay(v)}
                  className="cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors"
                  style={
                    active
                      ? { backgroundColor: "#f38934", color: "white", borderColor: "#f38934" }
                      : { backgroundColor: "transparent", color: "var(--foreground)", borderColor: "var(--border)" }
                  }
                >
                  {lbl}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-[10px] leading-tight text-muted-foreground">
            Leave empty to affect every future session (old behavior). Pick e.g. just "Fri" to move only the Friday slot and leave the rest of the student's schedule untouched.
          </p>
        </Field>
      </div>

      <label className="mt-4 flex items-start gap-2 rounded-lg border border-border bg-white p-3 text-sm">
        <input
          type="checkbox"
          checked={permanent}
          onChange={(e) => setPermanent(e.target.checked)}
          className="mt-0.5 h-4 w-4"
        />
        <span className="text-foreground">
          Permanent change to this student's schedule
          <span className="block text-xs font-normal text-muted-foreground">
            Keeps affected sessions as "Scheduled" instead of "Rescheduled" — use this when the new day/time is the new normal, not a one-off.
          </span>
        </span>
      </label>

      <div className="mt-5 flex justify-end gap-2">
        <GhostButton onClick={() => { if (!saving) onCancel(); }} className="!px-4 !py-2 text-xs">Cancel</GhostButton>
        <button
          disabled={saving}
          onClick={async () => {
            if (saving) return;
            setSaving(true);
            try { await onApply({ teamsLink, teacherId, time, days, sourceDays, permanent }); }
            finally { setSaving(false); }
          }}
          className="inline-flex cursor-pointer items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium text-white shadow-soft transition-opacity hover:opacity-90"
          style={{ backgroundColor: "#5fca16" }}
        >
          {saving ? "Saving…" : "Apply Bulk Changes"}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Unclaimed Requests — student-originated Reschedule / Spotlight requests
// that no qualified teacher picked up within 8h. Admin manually assigns using
// the fair-rotation candidate list (fewest requests handled this month).
// ---------------------------------------------------------------------------
import {
  loadStudentRequests, subscribeStudentRequests, adminAssignRequest,
  fairRotationCandidates, type StudentRequest,
} from "@/lib/student-requests-store";

function UnclaimedRequestsBanner() {
  const [list, setList] = useState<StudentRequest[]>(() => loadStudentRequests());
  const [assigning, setAssigning] = useState<StudentRequest | null>(null);
  useEffect(() => subscribeStudentRequests(() => setList(loadStudentRequests())), []);
  const escalated = list.filter((r) => r.status === "escalated");
  if (escalated.length === 0) return null;
  return (
    <Card
      className="card-gradient-crimson verbo-focus-pulse [--verbo-focus-pulse-color:#b52904] !border-transparent"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="grid h-9 w-9 place-items-center rounded-lg bg-white/15 text-white">
            <AlertTriangle className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold text-white">Unclaimed Request queue</div>
            <div className="text-xs text-white/80">
              {escalated.length} student request{escalated.length === 1 ? "" : "s"} went 8h+ without being claimed and need manual assignment.
            </div>
          </div>
        </div>
      </div>
      <div className="mt-4 space-y-2">
        {escalated.map((r) => {
          const student = userById(r.student_id);
          return (
            <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-white px-3 py-2 text-xs">
              <div>
                <div className="font-semibold text-foreground">
                  {r.kind === "spotlight" ? "Spotlight" : "Reschedule"} · {student?.name ?? "Student"}
                </div>
                <div className="text-muted-foreground">
                  {new Date(r.proposed_datetime).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · {r.duration_minutes} min
                </div>
              </div>
              <GhostButton onClick={() => setAssigning(r)}>Assign teacher</GhostButton>
            </div>
          );
        })}
      </div>
      {assigning && (
        <AssignTeacherModal
          request={assigning}
          onClose={() => setAssigning(null)}
          onAssigned={() => setAssigning(null)}
        />
      )}
    </Card>
  );
}

function AssignTeacherModal({ request, onClose, onAssigned }: {
  request: StudentRequest;
  onClose: () => void;
  onAssigned: () => void;
}) {
  const [assigning,setAssigning]=useState(false);
  const student = userById(request.student_id);
  const qualified = USERS.filter((u) =>
    u.role === "teacher" && u.teacher_status === "active"
    && (!student?.product || (u.qualified_products ?? []).includes(student.product))
  ).map((t) => t.id);
  const ranked = fairRotationCandidates(qualified);
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center verbo-backdrop p-4">
      <div onClick={(e) => e.stopPropagation()} className="w-full max-w-md rounded-2xl bg-card p-6 shadow-floating">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-foreground">Assign teacher</h3>
            <p className="mt-1 text-xs text-muted-foreground">Ranked by fewest Reschedule / Spotlight Requests handled this month.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"><X className="h-4 w-4" /></button>
        </div>
        <div className="mt-4 space-y-2">
          {ranked.length === 0 && <p className="text-xs text-muted-foreground">No qualified active teachers available.</p>}
          {ranked.map((c, i) => {
            const t = userById(c.teacherId);
            return (
              <div key={c.teacherId} className="flex items-center justify-between rounded-lg border border-border bg-background px-3 py-2 text-sm">
                <div>
                  <div className="font-medium text-foreground">
                    {t?.name ?? c.teacherId}
                    {i === 0 && <span className="ml-2 rounded-full bg-[#5fca16] px-2 py-0.5 text-[10px] font-semibold text-white">Suggested</span>}
                  </div>
                  <div className="text-[11px] text-muted-foreground">{c.load} request{c.load === 1 ? "" : "s"} this month</div>
                </div>
                <PrimaryButton disabled={assigning} onClick={async () => {
                  setAssigning(true);
                  const assigned = await adminAssignRequest(request.id, c.teacherId);
                  setAssigning(false);
                  if (!assigned) return;
                  notifySuccess("Request confirmed and added to the calendar.");
                  onAssigned();
                }}>
                  Assign
                </PrimaryButton>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
