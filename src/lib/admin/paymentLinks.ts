"use server";

import { revalidatePath } from "next/cache";
import { assignChildrenToClass } from "@/lib/admin/assignment";
import {
  chooseSessionPackage,
  parseSessionPackages,
  type SessionPackage,
} from "@/lib/catalog/sessionPackages";
import { createAdminDataClient } from "@/lib/admin/dataClient";
import { requireRole } from "@/lib/auth";
import {
  dayLabel,
  isCollectionPaymentMethod,
  type CollectionPaymentMethod,
} from "@/lib/constants";
import {
  enrollmentHoldsSeat,
  type SeatEnrollment,
} from "@/lib/enrollment/holdsSeat";
import { resolveReceiptLabelForCheckout } from "@/lib/enrollment/receiptLabel";
import { linkInstallmentOptions } from "@/lib/finance/installments";
import { isCardcomConfigured } from "@/lib/integrations/cardcom";
import { getPaymentProvider } from "@/lib/integrations/payments";
import { syncEnrollmentPaymentStatus } from "@/lib/payments/splitParts";
import { composeReceiptLine } from "@/lib/receipt-labels";
import { todayInIsrael } from "@/lib/scheduling/monthGrid";
import { createClient } from "@/lib/supabase/server";
import { formatDateShort } from "@/utils/format";

export type PaymentLinkClass = {
  id: string;
  title: string;
  price: number;
  pickOneSlot: boolean;
  appointment: boolean;
  /** חוג לפי גיל או כיתה. החיוב חייב להיות על ילד, לא על ההורה. */
  forChildren: boolean;
  packages: SessionPackage[];
};

export type ClassScheduleChoice = {
  id: string;
  label: string;
  price: number | null;
};

function clock(value: string) {
  return value.slice(0, 5);
}

/** חוגים פעילים שאפשר לפתוח להם לינק תשלום מכרטיס הלקוח. */
export async function listClassesForPaymentLink(): Promise<PaymentLinkClass[]> {
  const supabase = await createAdminDataClient();
  const { data } = await supabase
    .from("classes")
    .select(
      "id, title, price, pick_one_slot, booking_mode, interest_only, status, audience_type, session_packages"
    )
    .in("status", ["active", "full"])
    .eq("interest_only", false)
    .order("title", { ascending: true });

  return (data ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    price: Number(row.price),
    pickOneSlot: row.pick_one_slot && row.booking_mode !== "appointment",
    appointment: row.booking_mode === "appointment",
    forChildren: row.audience_type === "age" || row.audience_type === "grade",
    packages: parseSessionPackages(row.session_packages),
  }));
}

export async function listClassScheduleOptions(classId: string): Promise<{
  slots: ClassScheduleChoice[];
  sessions: ClassScheduleChoice[];
}> {
  const supabase = await createAdminDataClient();
  const [slots, sessions] = await Promise.all([
    supabase
      .from("class_weekly_slots")
      .select("id, day_of_week, start_time, end_time, price")
      .eq("class_id", classId)
      .order("day_of_week", { ascending: true })
      .order("start_time", { ascending: true }),
    supabase
      .from("class_sessions")
      .select("id, session_date, start_time, end_time")
      .eq("class_id", classId)
      .eq("status", "scheduled")
      .gte("session_date", todayInIsrael())
      .order("session_date", { ascending: true })
      .order("start_time", { ascending: true })
      .limit(40),
  ]);

  return {
    slots: (slots.data ?? []).map((slot) => ({
      id: slot.id,
      label: `${dayLabel(slot.day_of_week)} ${clock(slot.start_time)}–${clock(slot.end_time)}`,
      price: slot.price == null ? null : Number(slot.price),
    })),
    sessions: (sessions.data ?? []).map((session) => ({
      id: session.id,
      label: `${formatDateShort(session.session_date)} ${clock(session.start_time)}–${clock(session.end_time)}`,
      price: null,
    })),
  };
}

export type HeldClassRegistration = {
  classId: string;
  childId: string | null;
  includedSessions: number | null;
};

export type ClassOfficeChargeResult =
  | { success: true; checkoutUrl?: string; existingRegistration?: boolean }
  | { success: false; error: string };

const CHARGE_TEXT_MAX = 120;

type HeldEnrollmentRow = SeatEnrollment & {
  id: string;
  class_id: string | null;
  child_id: string | null;
  created_at: string;
  included_sessions: number | null;
  classes: { booking_mode: string } | { booking_mode: string }[] | null;
};

const HELD_ENROLLMENT_SELECT =
  "id, class_id, child_id, included_sessions, status, payment_status, admin_assigned, created_at, classes(booking_mode), payments(status, payment_method, external_reference, office_collection)";

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function parseChargeAmount(value: number | string) {
  const amount = round2(typeof value === "number" ? value : Number(value));
  if (!Number.isFinite(amount)) return null;
  return amount;
}

function classBookingMode(row: HeldEnrollmentRow) {
  const value = row.classes;
  const one = Array.isArray(value) ? value[0] : value;
  return one?.booking_mode ?? null;
}

function sameParticipant(
  childId: string | null,
  selectedChildId: string | null
) {
  return (childId ?? null) === (selectedChildId ?? null);
}

function revalidateClassCharge() {
  revalidatePath("/admin/collections");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/customers");
  revalidatePath("/parent/dashboard");
}

function heldRows(data: unknown) {
  return (data ?? []) as HeldEnrollmentRow[];
}

/** הרשמות חוג שתופסות מקום. תור חדש לא נחשב הרשמה קיימת. */
export async function listHeldClassEnrollments(
  parentId: string
): Promise<HeldClassRegistration[]> {
  const supabase = await createAdminDataClient();
  const { data } = await supabase
    .from("enrollments")
    .select(HELD_ENROLLMENT_SELECT)
    .eq("parent_id", parentId)
    .eq("type", "class")
    .in("status", ["active", "pending"]);

  const seen = new Set<string>();
  const result: HeldClassRegistration[] = [];
  for (const row of heldRows(data)) {
    if (!row.class_id || classBookingMode(row) === "appointment") continue;
    if (!enrollmentHoldsSeat(row)) continue;
    const key = `${row.class_id}:${row.child_id ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      classId: row.class_id,
      childId: row.child_id,
      includedSessions: row.included_sessions,
    });
  }
  return result;
}

async function findHeldClassEnrollment(
  supabase: Awaited<ReturnType<typeof createClient>>,
  input: { parentId: string; classId: string; childId: string | null }
) {
  const { data } = await supabase
    .from("enrollments")
    .select(HELD_ENROLLMENT_SELECT)
    .eq("parent_id", input.parentId)
    .eq("class_id", input.classId)
    .eq("type", "class")
    .in("status", ["active", "pending"])
    .order("created_at", { ascending: false });

  const matches = heldRows(data).filter(
    (row) =>
      classBookingMode(row) !== "appointment" &&
      enrollmentHoldsSeat(row) &&
      sameParticipant(row.child_id, input.childId)
  );
  matches.sort((a, b) => {
    if (a.status === b.status) return 0;
    return a.status === "active" ? -1 : 1;
  });
  return matches[0] ?? null;
}

/**
 * חיוב נוסף על הרשמה קיימת — בלי הרשמה שנייה.
 * ההרשמה נשארת, והכסף נספר על קטגוריית החוג.
 */
async function chargeExistingClassEnrollment(input: {
  parentId: string;
  enrollmentId: string;
  classTitle: string;
  amount: number;
  method: CollectionPaymentMethod;
  description: string;
  customText: string;
  receiptLabelId: string | null;
  installments: ReturnType<typeof linkInstallmentOptions>;
  chargeNow: number | null;
}): Promise<ClassOfficeChargeResult> {
  const supabase = await createClient();
  const resolved = await resolveReceiptLabelForCheckout(
    supabase,
    input.receiptLabelId
  );
  if (!resolved.ok) return { success: false, error: resolved.error };

  const receiptDescription =
    resolved.description ?? (input.description || input.classTitle);
  const line = composeReceiptLine({
    base: receiptDescription,
    customText: input.customText,
    fallback: input.classTitle,
  });

  const { data: created, error } = await supabase
    .from("payments")
    .insert({
      parent_id: input.parentId,
      enrollment_id: input.enrollmentId,
      amount: input.amount,
      payment_method: input.method,
      status: "pending",
      office_collection: true,
      receipt_label_id: resolved.labelId,
      receipt_description: receiptDescription,
      receipt_custom_text: input.customText || null,
    })
    .select("id")
    .single();

  if (error || !created) {
    return { success: false, error: "יצירת החיוב נכשלה. נסו שוב." };
  }

  const paymentId = created.id;
  await syncEnrollmentPaymentStatus(supabase, input.enrollmentId);

  async function undo() {
    await supabase.from("payments").delete().eq("id", paymentId);
    await syncEnrollmentPaymentStatus(supabase, input.enrollmentId);
  }

  if (input.method === "credit_card") {
    if (!isCardcomConfigured()) {
      await undo();
      return {
        success: false,
        error: "קארדקום אינו מוגדר — לא ניתן לחייב באשראי.",
      };
    }

    const checkoutAmount = input.chargeNow ?? input.amount;
    const charge = await getPaymentProvider().createCharge({
      amount: checkoutAmount,
      description: line,
      parentId: input.parentId,
      method: "credit_card",
      paymentIds: [created.id],
      allowPartial: checkoutAmount + 0.05 < input.amount,
      installments: input.installments,
      metadata: {
        collections: true,
      },
    });

    if (!charge.success || !charge.redirectUrl) {
      await undo();
      return {
        success: false,
        error: charge.error || "לא הצלחנו לפתוח את דף התשלום.",
      };
    }

    revalidateClassCharge();
    return {
      success: true,
      checkoutUrl: charge.redirectUrl,
      existingRegistration: true,
    };
  }

  revalidateClassCharge();
  return { success: true, existingRegistration: true };
}

/**
 * רושם חוג על הלקוח ופותח דף תשלום של קארדקום.
 * אם המתאמן כבר רשום לחוג, נפתח חיוב על ההרשמה הקיימת בלי הרשמה נוספת.
 * באשראי מוחזר לינק. בשאר האמצעים החיוב נפתח בגבייה.
 */
export async function createClassOfficeCharge(input: {
  parentId: string;
  classId: string;
  childId: string | null;
  amount: number | string;
  method: CollectionPaymentMethod;
  weeklySlotId?: string | null;
  sessionId?: string | null;
  description?: string;
  customText?: string;
  receiptLabelId?: string | null;
  installments?: number | string | null;
  /** באשראי: הסכום בלינק. קטן מהסכום המלא — היתרה נשארת בגבייה. */
  chargeNow?: number | string | null;
  /** חבילה חדשה, או הארכה לחבילה ארוכה יותר על הרשמה קיימת. */
  sessionPackage?: number | null;
}): Promise<ClassOfficeChargeResult> {
  await requireRole("admin");

  if (!isCollectionPaymentMethod(input.method)) {
    return { success: false, error: "אמצעי התשלום שנבחר אינו תקין." };
  }

  const classMethod =
    input.method === "credit_card" ||
    input.method === "cash" ||
    input.method === "bank_transfer" ||
    input.method === "maccabi" ||
    input.method === "amit"
      ? input.method
      : null;
  if (!classMethod) {
    return {
      success: false,
      error: "לחוג אפשר אשראי, מזומן, העברה, מכבי או עמית.",
    };
  }

  const amount = parseChargeAmount(input.amount);
  if (amount === null || amount <= 0) {
    return { success: false, error: "נא להזין סכום חיוב חיובי." };
  }
  if (amount > 99_999_999.99) {
    return { success: false, error: "הסכום גבוה מדי." };
  }

  const cardInstallments =
    input.method === "credit_card" &&
    input.installments != null &&
    input.installments !== ""
      ? linkInstallmentOptions(input.installments)
      : null;
  if (
    input.method === "credit_card" &&
    input.installments != null &&
    input.installments !== "" &&
    !cardInstallments
  ) {
    return {
      success: false,
      error: "מספר התשלומים צריך להיות בין 1 ל-12.",
    };
  }

  let chargeNow: number | null = null;
  if (
    input.method === "credit_card" &&
    input.chargeNow != null &&
    input.chargeNow !== ""
  ) {
    const now = parseChargeAmount(input.chargeNow);
    if (now === null || now <= 0) {
      return { success: false, error: "נא להזין סכום לחיוב עכשיו." };
    }
    if (now - amount > 0.05) {
      return {
        success: false,
        error: "אי אפשר לחייב עכשיו יותר מהסכום המלא.",
      };
    }
    chargeNow = now;
  }

  const description = (input.description ?? "").trim();
  const customText = (input.customText ?? "").trim();
  if (
    description.length > CHARGE_TEXT_MAX ||
    customText.length > CHARGE_TEXT_MAX
  ) {
    return {
      success: false,
      error: `התיאור והטקסט המותאם יכולים להכיל עד ${CHARGE_TEXT_MAX} תווים.`,
    };
  }

  const supabase = await createClient();
  const { data: cls } = await supabase
    .from("classes")
    .select("id, title, booking_mode, audience_type, session_packages")
    .eq("id", input.classId)
    .maybeSingle();

  if (!cls) {
    return { success: false, error: "החוג לא נמצא." };
  }

  const childClass =
    cls.audience_type === "age" || cls.audience_type === "grade";
  if (childClass && !input.childId) {
    return {
      success: false,
      error: "בחוג ילדים צריך לבחור את הילד. אי אפשר לרשום את ההורה כמשתתף.",
    };
  }

  if (cls.booking_mode !== "appointment") {
    const existing = await findHeldClassEnrollment(supabase, {
      parentId: input.parentId,
      classId: input.classId,
      childId: input.childId,
    });
    if (existing) {
      const packages = parseSessionPackages(cls.session_packages);
      const chosen =
        input.sessionPackage == null
          ? null
          : chooseSessionPackage(packages, input.sessionPackage);
      if (input.sessionPackage != null && !chosen) {
        return { success: false, error: "נא לבחור כמות מפגשים." };
      }
      const currentSessions = existing.included_sessions;
      const extendTo =
        chosen &&
        currentSessions != null &&
        chosen.sessions > currentSessions
          ? chosen.sessions
          : null;
      if (extendTo != null) {
        const { error: extendError } = await supabase
          .from("enrollments")
          .update({ included_sessions: extendTo })
          .eq("id", existing.id);
        if (extendError) {
          return { success: false, error: "לא הצלחנו להאריך את המפגשים." };
        }
      }
      const charged = await chargeExistingClassEnrollment({
        parentId: input.parentId,
        enrollmentId: existing.id,
        classTitle: cls.title,
        amount,
        method: input.method,
        description,
        customText,
        receiptLabelId: input.receiptLabelId ?? null,
        installments: cardInstallments,
        chargeNow,
      });
      if (!charged.success && extendTo != null) {
        await supabase
          .from("enrollments")
          .update({ included_sessions: currentSessions })
          .eq("id", existing.id);
      }
      return charged;
    }
  }

  const result = await assignChildrenToClass({
    classId: input.classId,
    parentId: input.parentId,
    childIds: input.childId ? [input.childId] : [],
    includeSelf: !input.childId,
    amount,
    method: classMethod,
    markPaid: false,
    weeklySlotId: input.weeklySlotId,
    sessionId: input.sessionId,
    officeCollection: input.method === "credit_card",
    receiptLabelId: input.receiptLabelId,
    installmentsCount:
      input.method === "credit_card" ? input.installments : null,
    chargeNow: input.method === "credit_card" ? input.chargeNow : null,
    sessionPackage: input.sessionPackage,
  });

  if (!result.success) return result;
  if (input.method === "credit_card" && !result.checkoutUrl) {
    return { success: false, error: "לא הצלחנו לפתוח את דף התשלום." };
  }

  return { success: true, checkoutUrl: result.checkoutUrl ?? undefined };
}
