"use server";

import { getCurrentInstructor, getSessionProfile } from "@/lib/auth";
import { sendDueCustomerNotices } from "@/lib/notifications/customerNotices";
import { createAdminClient } from "@/lib/supabase/admin";

const EMPTY = { sent: 0, skipped: 0, failed: 0 };

async function instructorOwnsClass(profileId: string, classId: string) {
  const instructor = await getCurrentInstructor();
  if (!instructor || instructor.profile_id !== profileId) return false;

  const admin = createAdminClient();
  const [{ data: owned }, { data: slot }] = await Promise.all([
    admin
      .from("classes")
      .select("id")
      .eq("id", classId)
      .eq("instructor_id", instructor.id)
      .maybeSingle(),
    admin
      .from("class_weekly_slots")
      .select("id")
      .eq("class_id", classId)
      .eq("instructor_id", instructor.id)
      .limit(1)
      .maybeSingle(),
  ]);

  return Boolean(owned || slot);
}

/** אחרי שמירת נוכחות: שולח מייל היעדרות למי שצבר שני חיסורים רצופים. */
export async function sendAbsenceNoticesForClass(classId: string) {
  const profile = await getSessionProfile();
  if (!profile || (profile.role !== "admin" && profile.role !== "instructor")) {
    return EMPTY;
  }
  if (!classId) return EMPTY;

  if (profile.role === "instructor") {
    const allowed = await instructorOwnsClass(profile.id, classId);
    if (!allowed) return EMPTY;
  }

  return sendDueCustomerNotices({ classId, kinds: ["absence"] });
}
