import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowUpRight, CalendarDays, FileText, Mail, Plus, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { AdminBulkScheduler, type SchedulePreview } from "@/components/verbo/AdminBulkScheduler";
import { CalendarView } from "@/components/verbo/CalendarView";
import { DeferredWelcome } from "@/components/verbo/DeferredWelcome";
import { Card, GhostButton, Pill, PrimaryButton } from "@/components/verbo/ui";
import { academyDateTime } from "@/lib/academy-time";
import { loadActivities, subscribeActivities } from "@/lib/activities-store";
import { useAuth } from "@/lib/auth";
import { adminCalendarEvents, type CalendarEvent } from "@/lib/calendar-events";
import { subscribeClubs } from "@/lib/clubs-store";
import { customUnitsForStudent, subscribeCustomUnits, type CustomUnitKind } from "@/lib/custom-units-store";
import { subscribeExternalSchedule } from "@/lib/external-schedule-store";
import type { User } from "@/lib/mock-data";
import { loadAllSessions, subscribeSessions } from "@/lib/sessions-store";
import { subscribeTeachers } from "@/lib/teacher-model";

const linkClass = "inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline";

export function AdminStudentSetup({
  student, students, teachers, selectedId, onSelect, onRegister, onOpenProfile,
}: {
  student: User | undefined;
  students: User[];
  teachers: User[];
  selectedId: string;
  onSelect: (id: string) => void;
  onRegister: () => void;
  onOpenProfile: () => void;
}) {
  const { user: admin } = useAuth();
  const [, setRevision] = useState(0);
  useEffect(() => {
    const update = () => setRevision((previous) => previous + 1);
    const unsubscribe = [
      subscribeSessions(update), subscribeClubs(update), subscribeExternalSchedule(update),
      subscribeCustomUnits(update), subscribeActivities(update), subscribeTeachers(update),
    ];
    return () => unsubscribe.forEach((stop) => stop());
  }, []);

  const draftKey = student && admin ? `verbo:student-setup:${admin.id}:${student.id}` : undefined;
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <Link to="/admin/students" search={{}} className={linkClass}><ArrowLeft className="h-4 w-4" /> Students</Link>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground">Visual student setup</h1>
        </div>
        <PrimaryButton type="button" onClick={onRegister}><Plus className="h-4 w-4" /> Register student</PrimaryButton>
      </header>

      <Card className="flex flex-wrap items-end justify-between gap-4">
        <label className="min-w-0 flex-1 text-sm font-semibold text-foreground">
          Student
          <select
            value={student?.id ?? ""}
            onChange={(event) => onSelect(event.target.value)}
            className="mt-1.5 block w-full max-w-md rounded-lg border border-input bg-background px-3 py-2 text-sm font-normal"
          >
            <option value="">Select a registered student</option>
            {students.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {entry.email}</option>)}
          </select>
        </label>
        {student && <GhostButton type="button" onClick={onOpenProfile}><UserRound className="h-4 w-4" /> Open full profile</GhostButton>}
      </Card>

      {student ? (
        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_17rem]">
          <Card className="min-w-0 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-base font-semibold"><CalendarDays className="h-4 w-4 text-primary" /> Schedule</h2>
                <p className="mt-1 text-xs text-muted-foreground">Preview the proposed sessions against the instructor’s calendar before assigning them.</p>
              </div>
              <Link to="/admin/sessions" search={{ setup: student.id }} className={linkClass}>Open full Sessions <ArrowUpRight className="h-3.5 w-3.5" /></Link>
            </div>
            <AdminBulkScheduler
              key={draftKey ?? student.id}
              students={[student]}
              teachers={teachers}
              existing={loadAllSessions()}
              fixedStudentId={student.id}
              draftKey={draftKey}
              renderPreview={(preview) => <SetupCalendar {...preview} studentId={student.id} />}
            />
          </Card>

          <aside className="min-w-0 space-y-5">
            <Card className="space-y-4">
              <h2 className="flex items-center gap-2 text-base font-semibold"><FileText className="h-4 w-4 text-primary" /> Program &amp; material</h2>
              {student.product === "vip" && <MaterialStatus kind="vip" studentId={student.id} />}
              {student.access_plan === "Elite" && <MaterialStatus kind="tailored" studentId={student.id} />}
              {student.product !== "vip" && student.access_plan !== "Elite" && (
                <p className="text-sm text-muted-foreground">Review the assigned program in the student’s full profile.</p>
              )}
            </Card>
            <Card className="space-y-3">
              <h2 className="flex items-center gap-2 text-base font-semibold"><Mail className="h-4 w-4 text-primary" /> Welcome</h2>
              <DeferredWelcome key={student.id} studentId={student.id} name={student.name} email={student.email} showStatus />
            </Card>
          </aside>
        </div>
      ) : (
        <Card>
          <p className="text-sm text-muted-foreground">
            {selectedId !== "new" ? "The selected student is unavailable. Select a student to continue."
              : "Register a new student or select a registered student to continue their setup."}
          </p>
        </Card>
      )}
    </div>
  );
}

function SetupCalendar({ teacherId, duration, slots, conflicts, onSetSlotTime, studentId }: SchedulePreview & { studentId: string }) {
  const [selectedId, setSelectedId] = useState<string>();
  const proposed: CalendarEvent[] = slots.map(({ dateKey, dateTime, holiday }) => ({
    id: `draft:${dateKey}`, date: dateTime, duration_minutes: duration, kind: "class",
    status: conflicts.has(dateTime) ? "pending_reschedule" : holiday ? "cancelled" : "scheduled",
    title: conflicts.has(dateTime) ? "Draft · Conflict" : holiday ? "Draft · Holiday" : "Draft · Session",
  }));
  const saved = adminCalendarEvents(teacherId ? { teacherId } : { studentId })
    .map((event) => ({ ...event, external: undefined }));
  const events = [...proposed, ...saved];
  const selected = events.find((event) => event.id === selectedId);
  const selectedSlot = slots.find((slot) => !slot.holiday && "draft:" + slot.dateKey === selectedId);
  const firstDate = slots[0]?.dateKey;
  return (
    <section aria-label="Calendar overview" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-semibold">Calendar overview</h3>
        {slots.length > 0 && <Pill tone="muted">Draft · {slots.length} slots</Pill>}
        {conflicts.size > 0 && <Pill tone="danger">{conflicts.size} {conflicts.size === 1 ? "conflict" : "conflicts"}</Pill>}
      </div>
      {conflicts.size > 0 && (
        <p role="status" className="text-xs text-destructive">
          Already booked (Mexico City): {[...conflicts].map((date) => academyDateTime(date).replace("T", " ")).join(", ")}
        </p>
      )}
      {selected && (
        <p role="status" className="rounded-lg bg-secondary px-3 py-2 text-xs">
          {selected.title} · {academyDateTime(selected.date).replace("T", " ")} · {selected.duration_minutes} min
        </p>
      )}
      {selectedSlot && (
        <label className="flex w-fit flex-wrap items-center gap-2 text-xs font-medium">
          Time for this date only
          <input
            type="time"
            value={academyDateTime(selectedSlot.dateTime).slice(11)}
            onChange={(event) => onSetSlotTime(selectedSlot.dateKey, event.target.value)}
            className="rounded-lg border border-input bg-background px-2 py-1"
          />
          {academyDateTime(selectedSlot.dateTime).slice(11) !== selectedSlot.originalTime && (
            <GhostButton type="button" onClick={() => onSetSlotTime(selectedSlot.dateKey, selectedSlot.originalTime)}>
              Use weekly time
            </GhostButton>
          )}
        </label>
      )}
      <CalendarView
        key={firstDate ?? teacherId}
        events={events}
        initialDate={firstDate ? new Date(firstDate + "T12:00:00") : undefined}
        onEventClick={(event) => setSelectedId(event.id)}
        substitutionAware
      />
    </section>
  );
}

function MaterialStatus({ kind, studentId }: { kind: CustomUnitKind; studentId: string }) {
  const units = customUnitsForStudent(kind, studentId);
  const withActivities = new Set(loadActivities().map((activity) => activity.unit_id));
  const pdfCount = units.filter((unit) => unit.file_url).length;
  const activityCount = units.filter((unit) => withActivities.has(unit.id)).length;
  const vip = kind === "vip";
  return (
    <div className="space-y-2 rounded-xl border border-border bg-secondary/30 p-3">
      <Link
        to={vip ? "/admin/vip" : "/admin/tailored-content"}
        search={{ student: studentId, fromSetup: true }}
        className={linkClass}
      >
        {vip ? "Course Builder VIP" : "Tailored Content"} <ArrowUpRight className="h-3.5 w-3.5" />
      </Link>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {units.length} units · {pdfCount} with PDF · {activityCount} with activities
      </p>
    </div>
  );
}
