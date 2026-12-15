import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, CalendarPlus, Users } from "lucide-react";
import { academyDateTime, academyISO } from "@/lib/academy-time";
import { assignedTeacherIdFor } from "@/lib/assignments-store";
import { isExternallyBlockedAt, refreshExternalSchedule } from "@/lib/external-schedule-store";
import { effectiveSessionCounts } from "@/lib/groups-store";
import { loadHolidays } from "@/lib/holidays-store";
import type { User } from "@/lib/mock-data";
import { notifySuccess } from "@/lib/notify";
import { createRecurringSessions, loadAllSessions, type ExtSession } from "@/lib/sessions-store";
import { DAY_INDEX, DAY_LABELS } from "@/lib/schedule-weekdays";
import { getStudentVideoLink } from "@/lib/students-store";

const BRAND = "#01304a";
const ORANGE = "#f38934";
type GeneratedSlot = {
  dateKey: string;
  dateTime: string;
  originalTime: string;
  holiday: boolean;
  makeup: boolean;
};
export type SchedulePreview = {
  teacherId: string;
  duration: number;
  slots: GeneratedSlot[];
  conflicts: ReadonlySet<string>;
  onSetSlotTime: (date: string, time: string) => void;
};

type ScheduleDraft = {
  teacherId: string;
  startDate: string;
  endDate: string;
  time: string;
  days: number[];
  useDayTimes: boolean;
  dayTimes: Partial<Record<number, string>>;
  courtesy: boolean;
  slotTimes: Record<string, string>;
};

const EMPTY_DRAFT: ScheduleDraft = {
  teacherId: "", startDate: "", endDate: "", time: "19:00",
  days: [1, 3], useDayTimes: false, dayTimes: {}, courtesy: false, slotTimes: {},
};

function readScheduleDraft(key: string): ScheduleDraft {
  try {
    const saved = sessionStorage.getItem(key);
    if (saved) return { ...EMPTY_DRAFT, ...JSON.parse(saved) };
  } catch {
    // Storage may be unavailable. The scheduler still works in memory.
  }
  return EMPTY_DRAFT;
}

const isTime = (time: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);

function saveScheduleDraft(key: string, draft: ScheduleDraft) {
  try {
    sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Keep the draft in memory when the browser disables storage.
  }
}

function findConflicts(
  generated: GeneratedSlot[], current: ExtSession[], studentId: string, teacherId: string, duration: number,
) {
  return generated.filter(({ dateTime, holiday }) => {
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
}

export function AdminBulkScheduler({
  students, teachers, existing, fixedStudentId, draftKey, renderPreview,
}: {
  students: User[];
  teachers: User[];
  existing: ExtSession[];
  fixedStudentId?: string;
  draftKey?: string;
  renderPreview?: (preview: SchedulePreview) => ReactNode;
}) {
  const [selectedStudentId, setStudentId] = useState(students[0]?.id ?? "");
  const studentId = fixedStudentId ?? selectedStudentId;
  const defaultTeacher = assignedTeacherIdFor(studentId) ?? teachers[0]?.id ?? "";
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [loadedDraftKey, setLoadedDraftKey] = useState<string>();
  const { startDate, endDate, time, days, useDayTimes, dayTimes, courtesy, slotTimes } = draft;
  const teacherId = teachers.some((teacher) => teacher.id === draft.teacherId) ? draft.teacherId : defaultTeacher;
  const patchDraft = (patch: Partial<ScheduleDraft>) => setDraft((previous) => ({ ...previous, ...patch }));

  useEffect(() => {
    if (!draftKey) return;
    setDraft(readScheduleDraft(draftKey));
    setLoadedDraftKey(draftKey);
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey || loadedDraftKey !== draftKey) return;
    saveScheduleDraft(draftKey, draft);
  }, [draftKey, loadedDraftKey, draft]);

  useEffect(() => {
    if (!fixedStudentId) setDraft((previous) => previous.teacherId ? { ...previous, teacherId: "" } : previous);
  }, [fixedStudentId, studentId, defaultTeacher]);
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

  const generated = useMemo<GeneratedSlot[]>(() => {
    if (!startDate || !endDate || days.length === 0) return [];
    const timeForDay = (day: number) => (useDayTimes ? dayTimes[day] ?? time : time);
    if (days.some((day) => !isTime(timeForDay(day)))) return [];
    const start = new Date(`${startDate}T00:00:00Z`);
    const end = new Date(`${endDate}T00:00:00Z`);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) return [];

    const holidaySet = new Set(loadHolidays().map((h) => h.date));
    const out: GeneratedSlot[] = [];
    let pending = 0;
    let makeupSlots = 0;
    for (const date = new Date(start); date <= end || (pending > 0 && makeupSlots < 366); date.setUTCDate(date.getUTCDate() + 1)) {
      const weekday = date.getUTCDay();
      if (!days.includes(weekday)) continue;
      const dateKey = date.toISOString().slice(0, 10);
      const holiday = holidaySet.has(dateKey);
      const afterRange = date > end;
      const originalTime = timeForDay(weekday);
      const requestedTime = slotTimes[dateKey];
      const slotTime = !holiday && isTime(requestedTime) ? requestedTime : originalTime;
      out.push({ dateKey, dateTime: academyISO(`${dateKey}T${slotTime}`), originalTime, holiday, makeup: afterRange && !holiday });
      if (afterRange) {
        makeupSlots++;
        if (!holiday) pending--;
      } else if (holiday) pending++;
    }
    return out;
  }, [startDate, endDate, days, time, useDayTimes, dayTimes, slotTimes]);

  const holidayHits = generated.filter((g) => g.holiday).length;
  const makeupCount = generated.filter((g) => g.makeup).length;
  const consumingCount = generated.length - holidayHits;
  const overLimit = !scheduleCourtesy && consumingCount > remaining;
  const duration = student?.session_duration ?? 60;
  const previewConflicts = new Set(renderPreview && teacherId
    ? findConflicts(generated, existing, studentId, teacherId, duration).map((slot) => slot.dateTime)
    : []);

  useEffect(() => { setError(""); }, [startDate, endDate, time, days, useDayTimes, dayTimes, slotTimes, teacherId, studentId]);

  const toggleDay = (d: number) =>
    patchDraft({ days: days.includes(d) ? days.filter((x) => x !== d) : [...days, d] });

  const assign = async () => {
    if (saving || !studentId || !teacherId || generated.length === 0 || overLimit) return;
    setSaving(true);
    setError("");
    try {
      await refreshExternalSchedule(true);
      const conflicts = findConflicts(generated, loadAllSessions(), studentId, teacherId, duration);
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
      const clearedDraft = { ...draft, startDate: "", endDate: "", slotTimes: {} };
      if (draftKey) saveScheduleDraft(draftKey, clearedDraft);
      setDraft(clearedDraft);
      notifySuccess("Recurring schedule saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the schedule.");
    } finally {
      setSaving(false);
    }
  };



  return (
    <fieldset className="min-w-0 space-y-5" disabled={saving || Boolean(draftKey && draftKey !== loadedDraftKey)}>
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {!fixedStudentId && <Field label="Student">
          <select className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={studentId} onChange={(e) => setStudentId(e.target.value)}>
            {students.map((s) => <option key={s.id} value={s.id}>{s.name} — {s.company}</option>)}
          </select>
        </Field>}
        <Field label="Teacher">
          <select className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" aria-label="Teacher" value={teacherId} onChange={(e) => patchDraft({ teacherId: e.target.value })}>
            {teachers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label="MS Teams link (auto)">
          <input className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" value={teamsLink} readOnly />
        </Field>
        <Field label="Start date">
          <input type="date" className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" aria-label="Start date" value={startDate} onChange={(e) => patchDraft({ startDate: e.target.value })} />
        </Field>
        <Field label="End date">
          <input type="date" className="mt-1.5 w-full cursor-pointer rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring" aria-label="End date" value={endDate} onChange={(e) => patchDraft({ endDate: e.target.value })} />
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
        <input type="checkbox" checked={useDayTimes} onChange={(event) => patchDraft({ useDayTimes: event.target.checked })} className="accent-primary" />
        Set a different start time for each day
      </label>
      <div className="flex flex-wrap gap-3">
        {useDayTimes ? DAY_INDEX.filter((day) => days.includes(day)).map((day) => (
          <label key={day} className="text-xs font-medium">
            {DAY_LABELS[DAY_INDEX.indexOf(day)]}
            <input type="time" className="mt-1 block rounded-lg border border-input bg-background px-3 py-2 text-sm" value={dayTimes[day] ?? time}
              onChange={(event) => patchDraft({ dayTimes: { ...dayTimes, [day]: event.target.value } })} />
          </label>
        )) : (
          <label className="text-xs font-medium">
            Session start time
            <input type="time" className="mt-1 block rounded-lg border border-input bg-background px-3 py-2 text-sm" value={time} onChange={(event) => patchDraft({ time: event.target.value })} />
          </label>
        )}
      </div>
      <p className="text-xs text-muted-foreground">Times are in Mexico City.</p>

      {isIndividual && (
        <label className="flex w-fit cursor-pointer items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={courtesy} onChange={(event) => patchDraft({ courtesy: event.target.checked })} className="accent-primary" />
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

      {renderPreview?.({
        teacherId, duration, slots: generated, conflicts: previewConflicts,
        onSetSlotTime: (date, nextTime) => {
          if (!isTime(nextTime)) return;
          patchDraft({ slotTimes: { ...slotTimes, [date]: nextTime } });
        },
      })}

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
