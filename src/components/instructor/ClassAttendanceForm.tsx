"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/Button";
import { SessionNotesPanel } from "@/components/classes/SessionNotesPanel";
import {
  SessionNavigator,
  defaultSessionIndex,
  type ClassSessionOption,
} from "@/components/instructor/SessionNavigator";
import {
  dismissProspect,
  listAttendanceProspects,
  saveProspectAttendanceMarks,
  type AttendanceProspect,
} from "@/lib/attendance/prospectAttendance";
import { prospectAppearsOnSession } from "@/lib/attendance/prospectSchedule";
import {
  billableSessionIndex,
  enrollmentCoversSession,
} from "@/lib/catalog/sessionPackages";
import {
  attendanceRecordKey,
  type AttendanceStudent,
} from "@/lib/attendance/students";
import {
  traineeNoun,
  type ClassGenderPolicy,
} from "@/lib/class-audience";
import { sendAbsenceNoticesForClass } from "@/lib/notifications/customerNoticeActions";
import { todayInIsrael } from "@/lib/scheduling/monthGrid";
import { cn } from "@/utils/cn";
import type { Enums } from "@/types";

type Status = Enums<"attendance_status">;

const STATUS_OPTIONS: {
  value: Status;
  label: string;
  active: string;
  title?: string;
}[] = [
  { value: "present", label: "נוכח", active: "bg-aqua-500 text-white" },
  { value: "late", label: "איחור", active: "bg-amber-500 text-white" },
  { value: "absent", label: "נעדר", active: "bg-red-500 text-white" },
  {
    value: "advance_notice",
    label: "עדכון מראש",
    active: "bg-sky-600 text-white",
    title: "ביטול לפחות 24 שעות מראש, ללא חיוב",
  },
];

interface ClassAttendanceFormProps {
  classId: string;
  /** מדריכת החוג; אצל מנהל יכול להיות null אם אין שיוך. */
  instructorId: string | null;
  students: AttendanceStudent[];
  /** כשמוגדר — מציגים רק מפגשים של המועד הזה. */
  weeklySlotId?: string | null;
  /** כמה מועדים של אותה מדריכה באותו חוג. */
  weeklySlotIds?: string[] | null;
  /** מפגש מועדף (למשל התאריך שנלחץ בלוח השנה). */
  preferredDate?: string | null;
  /** הודעה כשאין מפגשים — ברירת מחדל מתאימה למדריכה. */
  emptySessionsHint?: string;
  genderPolicy?: ClassGenderPolicy | null;
  onSaved?: () => void;
}

export function ClassAttendanceForm({
  classId,
  instructorId,
  students,
  weeklySlotId = null,
  weeklySlotIds = null,
  preferredDate = null,
  emptySessionsHint = "לא נמצאו מפגשים מתוכננים. פני למנהל המערכת לעדכון לוח המפגשים.",
  genderPolicy = null,
  onSaved,
}: ClassAttendanceFormProps) {
  const router = useRouter();
  const [sessions, setSessions] = useState<ClassSessionOption[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [marks, setMarks] = useState<Record<string, Status>>({});
  const [persistedMarks, setPersistedMarks] = useState<Record<string, Status>>(
    {}
  );
  const [prospects, setProspects] = useState<AttendanceProspect[]>([]);
  const [prospectMarks, setProspectMarks] = useState<
    Record<string, "arrived" | "no_show">
  >({});
  const [persistedProspectMarks, setPersistedProspectMarks] = useState<
    Record<string, "arrived" | "no_show">
  >({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(false);

  const selectedSession = sessions[selectedIndex];
  const date = selectedSession?.session_date ?? "";
  const sessionIndex = selectedSession
    ? billableSessionIndex(sessions, selectedSession)
    : null;
  const sessionStudents = students.filter((child) => {
    if (
      selectedSession?.weekly_slot_id &&
      child.weekly_slot_id &&
      child.weekly_slot_id !== selectedSession.weekly_slot_id
    ) {
      return false;
    }
    return enrollmentCoversSession(child.includedSessions, sessionIndex);
  });
  const sessionProspects = selectedSession
    ? prospects.filter((prospect) =>
        prospectAppearsOnSession(
          prospect,
          selectedSession.id,
          sessions,
          prospect.visits,
          todayInIsrael()
        )
      )
    : [];
  const markedCount = sessionStudents.filter(
    (child) => marks[child.id] !== undefined
  ).length;
  const markedProspectCount = sessionProspects.filter(
    (prospect) => prospectMarks[prospect.id] !== undefined
  ).length;
  const unmarkedCount = sessionStudents.length - markedCount;
  const hasPersistedMarks =
    sessionStudents.some((child) => persistedMarks[child.id] !== undefined) ||
    sessionProspects.some(
      (prospect) => persistedProspectMarks[prospect.id] !== undefined
    );
  const clearingSavedAttendance =
    markedCount === 0 && markedProspectCount === 0 && hasPersistedMarks;

  useEffect(() => {
    let cancelled = false;

    async function loadSessions() {
      setSessionsLoading(true);
      const supabase = createClient();
      let query = supabase
        .from("class_sessions")
        .select("id, session_date, start_time, end_time, status, weekly_slot_id")
        .eq("class_id", classId)
        .neq("status", "cancelled")
        .order("session_date")
        .order("start_time");
      const slotIds = [
        ...new Set(
          [...(weeklySlotIds ?? []), weeklySlotId].filter(
            (id): id is string => Boolean(id)
          )
        ),
      ];
      if (slotIds.length === 1) {
        query = query.eq("weekly_slot_id", slotIds[0]);
      } else if (slotIds.length > 1) {
        query = query.in("weekly_slot_id", slotIds);
      }
      const { data } = await query;

      if (cancelled) return;

      const list = (data ?? []) as ClassSessionOption[];
      setSessions(list);
      setSelectedIndex(defaultSessionIndex(list, todayInIsrael(), preferredDate));
      setSessionsLoading(false);
    }

    loadSessions();
    return () => {
      cancelled = true;
    };
  }, [classId, weeklySlotId, preferredDate, weeklySlotIds?.join(",")]);

  useEffect(() => {
    let cancelled = false;

    async function loadProspects() {
      const result = await listAttendanceProspects(classId);
      if (cancelled) return;
      setProspects(result.prospects);
    }

    loadProspects();
    return () => {
      cancelled = true;
    };
  }, [classId]);

  useEffect(() => {
    const existing: Record<string, "arrived" | "no_show"> = {};
    for (const prospect of sessionProspects) {
      const visit = prospect.visits.find(
        (item) => item.session_id === selectedSession?.id
      );
      if (visit) existing[prospect.id] = visit.status;
    }
    setProspectMarks(existing);
    setPersistedProspectMarks(existing);
  }, [date, selectedSession?.id, prospects, sessions]);

  useEffect(() => {
    if (students.length === 0 || !date) return;

    let cancelled = false;
    async function loadExisting() {
      setLoading(true);
      setSaved(false);
      const supabase = createClient();
      let query = supabase
        .from("attendance")
        .select("child_id, parent_id, status")
        .eq("class_id", classId)
        .eq("date", date);
      if (selectedSession?.id) {
        query = query.eq("session_id", selectedSession.id);
      }
      const { data } = await query;

      if (cancelled) return;

      const existing: Record<string, Status> = {};
      (data ?? []).forEach((row) => {
        const key = attendanceRecordKey(row);
        if (key) existing[key] = row.status;
      });
      setMarks(existing);
      setPersistedMarks(existing);
      setLoading(false);
    }

    loadExisting();
    return () => {
      cancelled = true;
    };
  }, [classId, date, selectedSession?.id, students.length]);

  function handleSessionChange(index: number) {
    setSelectedIndex(index);
    setSaved(false);
  }

  async function save() {
    if (!date) return;
    setSaving(true);
    setSaved(false);
    const supabase = createClient();
    const rows = sessionStudents
      .filter((child) => marks[child.id] !== undefined)
      .map((child) => ({
        class_id: classId,
        child_id: child.childId,
        parent_id: child.parentId,
        instructor_id: instructorId,
        date,
        session_id: selectedSession?.id ?? null,
        status: marks[child.id]!,
      }));

    const studentMarksChanged = sessionStudents.some(
      (child) => marks[child.id] !== persistedMarks[child.id]
    );
    if (rows.length > 0 || studentMarksChanged) {
      let deleteQuery = supabase
        .from("attendance")
        .delete()
        .eq("class_id", classId)
        .eq("date", date);
      if (selectedSession?.id) {
        deleteQuery = deleteQuery.eq("session_id", selectedSession.id);
      }
      await deleteQuery;
      if (rows.length > 0) {
        await supabase.from("attendance").insert(rows);
      }
      try {
        await sendAbsenceNoticesForClass(classId);
      } catch (error) {
        console.error("[customer-notices]", error);
      }
    }

    if (sessionProspects.length > 0 && selectedSession) {
      const prospectResult = await saveProspectAttendanceMarks({
        classId,
        sessionId: selectedSession.id,
        marks: sessionProspects.map((prospect) => ({
          id: prospect.id,
          status: prospectMarks[prospect.id] ?? "scheduled",
        })),
      });
      if (prospectResult.error) {
        setSaving(false);
        window.alert(prospectResult.error);
        return;
      }
      const sessionId = selectedSession.id;
      setProspects((current) =>
        current.map((prospect) => {
          if (!sessionProspects.some((item) => item.id === prospect.id)) {
            return prospect;
          }
          const next = prospectMarks[prospect.id];
          const visits = prospect.visits.filter(
            (visit) => visit.session_id !== sessionId
          );
          if (next) visits.push({ session_id: sessionId, status: next });
          return { ...prospect, visits };
        })
      );
    }

    const nextMarks: Record<string, Status> = {};
    for (const child of sessionStudents) {
      const status = marks[child.id];
      if (status) nextMarks[child.id] = status;
    }
    const nextProspectMarks: Record<string, "arrived" | "no_show"> = {};
    for (const prospect of sessionProspects) {
      const status = prospectMarks[prospect.id];
      if (status) nextProspectMarks[prospect.id] = status;
    }
    setPersistedMarks(nextMarks);
    setPersistedProspectMarks(nextProspectMarks);
    setSaving(false);
    setSaved(true);
    onSaved?.();
    router.refresh();
  }

  async function removeProspect(prospect: AttendanceProspect) {
    const name = prospect.child_name
      ? `${prospect.full_name} · ${prospect.child_name}`
      : prospect.full_name;
    if (!window.confirm(`להוריד את ${name} מרשימת המתעניינות?`)) return;
    const result = await dismissProspect({ classId, prospectId: prospect.id });
    if (result.error) {
      window.alert(result.error);
      return;
    }
    setProspects((current) => current.filter((item) => item.id !== prospect.id));
    setProspectMarks((current) => {
      const next = { ...current };
      delete next[prospect.id];
      return next;
    });
    router.refresh();
  }

  return (
    <div className="space-y-5">
      {sessionsLoading ? (
        <p className="rounded-xl bg-ink-50 py-8 text-center text-sm text-ink-500">
          טוען מפגשים...
        </p>
      ) : (
        <SessionNavigator
          sessions={sessions}
          selectedIndex={selectedIndex}
          onSelectIndex={handleSessionChange}
        />
      )}

      {!sessionsLoading && sessions.length === 0 ? (
        <p className="rounded-xl border border-dashed border-ink-200 bg-ink-50/50 p-4 text-center text-sm text-ink-500">
          {emptySessionsHint}
        </p>
      ) : (
        <>
          {selectedSession && (
            <SessionNotesPanel sessionId={selectedSession.id} classId={classId} />
          )}

          {sessionStudents.length === 0 && sessionProspects.length === 0 ? (
            <p className="rounded-xl bg-ink-50 p-4 text-center text-sm text-ink-500">
              אין נרשמים או מתעניינים למועד זה.
            </p>
          ) : loading ? (
            <p className="py-6 text-center text-sm text-ink-500">טוען נוכחות...</p>
          ) : (
            <div className="space-y-2">
              {sessionStudents.length > 0 && (
                <p className="text-xs text-ink-500">
                  «עדכון מראש» — ביטול לפחות 24 שעות לפני, ללא חיוב. נספר בכרטיס
                  הלקוח לסוף השנה.
                </p>
              )}
              {sessionStudents.map((child) => {
                const current = marks[child.id];
                return (
                  <div
                    key={child.id}
                    className={cn(
                      "flex flex-col gap-2 rounded-xl border bg-white p-3 md:flex-row md:items-center md:justify-between",
                      current === undefined
                        ? "border-amber-200 bg-amber-50/30"
                        : "border-ink-100"
                    )}
                  >
                    <span className="min-w-0 truncate font-medium text-ink-800">
                      {child.full_name}
                    </span>
                    <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap">
                      {STATUS_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          title={opt.title}
                          onClick={() =>
                            setMarks((m) => {
                              if (m[child.id] === opt.value) {
                                const next = { ...m };
                                delete next[child.id];
                                return next;
                              }
                              return { ...m, [child.id]: opt.value };
                            })
                          }
                          className={cn(
                            "min-h-9 rounded-lg px-2.5 text-sm font-semibold transition-colors sm:flex-none sm:px-3.5",
                            current === opt.value
                              ? opt.active
                              : "bg-ink-100 text-ink-600 hover:bg-ink-200"
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
              {sessionProspects.length > 0 && (
                <div className="space-y-2 pt-2">
                  <p className="text-xs font-semibold text-ink-500">
                    מתעניינות
                  </p>
                  <p className="text-xs leading-relaxed text-ink-500">
                    אחרי סימון, או אם המועד עבר בלי שהגיעה, היא עוברת למפגש הבא
                    עד שתירשם או שתורידו אותה.
                  </p>
                  {sessionProspects.map((prospect) => {
                    const current = prospectMarks[prospect.id];
                    const displayName = prospect.child_name
                      ? `${prospect.full_name} · ${prospect.child_name}`
                      : prospect.full_name;
                    return (
                      <div
                        key={prospect.id}
                        className={cn(
                          "flex flex-col gap-2 rounded-xl border bg-white p-3 md:flex-row md:items-center md:justify-between",
                          current === undefined
                            ? "border-amber-200 bg-amber-50/30"
                            : "border-ink-100"
                        )}
                      >
                        <span className="min-w-0 truncate font-medium text-ink-800">
                          {displayName}
                          <span className="ms-2 text-xs font-semibold text-brand-700">
                            ניסיון
                          </span>
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setProspectMarks((currentMarks) => {
                                if (currentMarks[prospect.id] === "arrived") {
                                  const next = { ...currentMarks };
                                  delete next[prospect.id];
                                  return next;
                                }
                                return { ...currentMarks, [prospect.id]: "arrived" };
                              })
                            }
                            className={cn(
                              "min-h-9 rounded-lg px-3.5 text-sm font-semibold transition-colors",
                              current === "arrived"
                                ? "bg-aqua-500 text-white"
                                : "bg-ink-100 text-ink-600 hover:bg-ink-200"
                            )}
                          >
                            הגיעה
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setProspectMarks((currentMarks) => {
                                if (currentMarks[prospect.id] === "no_show") {
                                  const next = { ...currentMarks };
                                  delete next[prospect.id];
                                  return next;
                                }
                                return { ...currentMarks, [prospect.id]: "no_show" };
                              })
                            }
                            className={cn(
                              "min-h-9 rounded-lg px-3.5 text-sm font-semibold transition-colors",
                              current === "no_show"
                                ? "bg-red-500 text-white"
                                : "bg-ink-100 text-ink-600 hover:bg-ink-200"
                            )}
                          >
                            לא הגיעה
                          </button>
                          <button
                            type="button"
                            onClick={() => void removeProspect(prospect)}
                            className="min-h-9 rounded-lg px-3 text-sm font-semibold text-ink-500 transition-colors hover:bg-ink-100"
                          >
                            הורדה
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {(sessionStudents.length > 0 || sessionProspects.length > 0) && (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={save}
                disabled={
                  saving ||
                  loading ||
                  sessionsLoading ||
                  !date ||
                  (markedCount === 0 &&
                    markedProspectCount === 0 &&
                    !hasPersistedMarks)
                }
              >
                {saving ? "שומר..." : "שמירת נוכחות"}
              </Button>
              {clearingSavedAttendance &&
                !loading &&
                !sessionsLoading &&
                sessions.length > 0 && (
                <span className="text-sm text-ink-500">
                  אין סימונים — השמירה תסיר את הנוכחות שנרשמה
                </span>
              )}
              {unmarkedCount > 0 &&
                !clearingSavedAttendance &&
                !loading &&
                !sessionsLoading &&
                sessions.length > 0 && (
                <span className="text-sm text-ink-500">
                  {unmarkedCount} {traineeNoun(genderPolicy, unmarkedCount)} טרם
                  סומנו — אפשר לשמור ולחזור להשלים
                </span>
              )}
              {saved && (
                <span className="text-sm font-medium text-aqua-600">
                  ✓ הנוכחות נשמרה
                </span>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
