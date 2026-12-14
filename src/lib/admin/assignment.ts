"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { closeProspectsForRegistration } from "@/lib/admin/closeProspects";
import {
  chooseSessionPackage,
  parseSessionPackages,
} from "@/lib/catalog/sessionPackages";
import {
  DEFERRED_PAYMENT_METHODS,
  isReceiptlessCollectionMethod,
  type CollectionPaymentMethod,
  type DeferredPaymentMethod,
} from "@/lib/constants";
import {
  parseSplitParts,
  splitPartsMatchTotal,
  allocateSplitParts,
  syncEnrollmentPaymentStatus,
  type PaymentSplitPart,
} from "@/lib/payments/splitParts";
import { linkInstallmentOptions } from "@/lib/finance/installments";
import {
  classInstallmentOptions,
  classSlotPeriodPrice,
} from "@/lib/finance/classPricing";
import { splitAmount } from "@/lib/finance/siblingDiscount";
import { getPaymentProvider } from "@/lib/integrations/payments";
import { notifyAdminPayment } from "@/lib/notifications/adminPayment";
import {
  declarationSchoolYear,
  healthDeclarationErrorFor,
  missingHealthDeclarationChildren,
} from "@/lib/health-declaration";
import {
  countHeldSeats,
  enrollmentHoldsSeat,
  isAbandonedCardcomEnrollment,
} from "@/lib/enrollment/holdsSeat";
import {
  chargeDescriptionForCheckout,
  resolveReceiptLabelForCheckout,
} from "@/lib/enrollment/receiptLabel";
import { resolveClassParticipants } from "@/lib/enrollment/trainees";
import { createClient } from "@/lib/supabase/server";

/** "none" — שיבוץ בלי ליצור חיוב. "paid" — כבר שולם (למשל בטלפון). "credit_card" — דף סליקה של קארדקום. */
export type AssignChargeMethod =
  | DeferredPaymentMethod
  | "credit_card"
  | "none"
  | "paid";

export type AssignResult =
  | {
      success: true;
      assigned: number;
      overCapacity: boolean;
      checkoutUrl: string | null;
    }
  | { success: false; error: string };

type AssignCore = {
  classId: string;
  parentId: string;
  childIds: string[];
  /** שיבוץ ההורה עצמו כמתאמן/ת, בלי רשומת ילד. */
  includeSelf?: boolean;
  /** סכום כולל לכל המתאמנים שנבחרו. */
  amount: number;
  method: AssignChargeMethod;
  markPaid: boolean;
  weeklySlotId?: string | null;
  sessionId?: string | null;
  receiptLabelId?: string | null;
  /** פיצול תשלום למנהל בלבד — כמה חיובים עם אמצעי תשלום שונים. */
  splits?: { method: string; amount: number | string }[] | null;
  /** אשראי שנשלח כלינק נשאר בגבייה עד התשלום. */
  officeCollection?: boolean;
  /** כשמועבר — דורס את מספר התשלומים של החוג בדף קארדקום. */
  installmentsCount?: number | string | null;
  /** באשראי: הסכום בסליקה עכשיו. קטן מהסכום המלא — היתרה נשארת בגבייה. */
  chargeNow?: number | string | null;
  /** חבילת מפגשים בחוג שמגדיר כמה כמויות. */
  sessionPackage?: number | null;
};

function isAllowedMethod(value: string): value is AssignChargeMethod {
  return (
    value === "none" ||
    value === "paid" ||
    value === "credit_card" ||
    (DEFERRED_PAYMENT_METHODS as readonly string[]).includes(value)
  );
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

/**
 * שיבוץ ידני לחוג מממשק הניהול — ילדים, הורה, או שניהם. בלי בדיקת גיל/מגדר.
 * מותר גם מעבר לתפוסה: המנהל רואה אזהרה, והטריגר במסד מסמן את החוג כמלא.
 */
export async function assignChildrenToClass(
  input: AssignCore
): Promise<AssignResult> {
  await requireRole("admin");
  return runAssignment(input);
}

/** שיבוץ ממתין מרשימת ההמתנה; פרטי הילד וההורה נלקחים מהרשומה עצמה. */
export async function assignWaitlistEntry(input: {
  waitlistId: string;
  amount: number;
  method: AssignChargeMethod;
  markPaid: boolean;
  receiptLabelId?: string | null;
  splits?: { method: string; amount: number | string }[] | null;
  sessionPackage?: number | null;
}): Promise<AssignResult> {
  await requireRole("admin");

  const supabase = await createClient();
  const { data: entry } = await supabase
    .from("waitlist")
    .select("id, class_id, child_id, parent_id, status, weekly_slot_id")
    .eq("id", input.waitlistId)
    .maybeSingle();

  if (!entry || !entry.class_id) {
    return { success: false, error: "רשומת ההמתנה לא נמצאה." };
  }

  if (entry.status === "joined") {
    return { success: false, error: "המתאמן/ת כבר שובץ/ה לחוג הזה." };
  }

  return runAssignment({
    classId: entry.class_id,
    parentId: entry.parent_id,
    childIds: entry.child_id ? [entry.child_id] : [],
    includeSelf: !entry.child_id,
    amount: input.amount,
    method: input.method,
    markPaid: input.markPaid,
    weeklySlotId: entry.weekly_slot_id,
    receiptLabelId: input.receiptLabelId,
    splits: input.splits,
    sessionPackage: input.sessionPackage,
  });
}

async function runAssignment(input: AssignCore): Promise<AssignResult> {
  let splitParts: PaymentSplitPart[] | null = null;
  if (input.splits && input.splits.length > 0) {
    const parsed = parseSplitParts(input.splits);
    if (!parsed.ok) {
      return { success: false, error: parsed.error };
    }
    splitParts = parsed.parts;
  } else if (!isAllowedMethod(input.method)) {
    return { success: false, error: "אמצעי תשלום לא נתמך." };
  }

  const { uniqueChildIds: childIds, participants, includeSelf } =
    resolveClassParticipants(input.childIds, Boolean(input.includeSelf));
  if (participants.length === 0) {
    return { success: false, error: "נא לבחור לפחות מתאמן או מתאמנת." };
  }

  const chosenInstallments =
    input.installmentsCount == null || input.installmentsCount === ""
      ? undefined
      : linkInstallmentOptions(input.installmentsCount);
  if (
    input.installmentsCount != null &&
    input.installmentsCount !== "" &&
    !chosenInstallments
  ) {
    return {
      success: false,
      error: "מספר התשלומים צריך להיות בין 1 ל-12.",
    };
  }

  const total = round2(Math.max(0, Number(input.amount) || 0));
  let payableNow: number | null = null;
  if (input.chargeNow != null && input.chargeNow !== "") {
    const now = round2(Number(input.chargeNow));
    if (!Number.isFinite(now) || now <= 0) {
      return { success: false, error: "נא להזין סכום לחיוב עכשיו." };
    }
    if (now - total > 0.05) {
      return {
        success: false,
        error: "אי אפשר לחייב עכשיו יותר מהסכום המלא.",
      };
    }
    if (splitParts) {
      return {
        success: false,
        error: "אי אפשר לחייב חלק מהסכום כשיש פיצול תשלום.",
      };
    }
    payableNow = now;
  }
  const phonePaid = input.method === "paid";
  if (phonePaid && splitParts) {
    return { success: false, error: "אי אפשר לפצל תשלום שכבר סומן כשולם." };
  }
  if (phonePaid && total <= 0) {
    return { success: false, error: "לסטטוס שולם צריך סכום גדול מאפס." };
  }

  const supabase = await createClient();

  const [{ data: cls }, { data: children }, { data: existing }, { data: parent }] =
    await Promise.all([
      supabase
        .from("classes")
        .select("id, capacity, title, price, billing_months, installments_max, pick_one_slot, booking_mode, interest_only, session_packages")
        .eq("id", input.classId)
        .maybeSingle(),
      childIds.length > 0
        ? supabase
            .from("children")
            .select("id, full_name")
            .eq("parent_id", input.parentId)
            .in("id", childIds)
        : Promise.resolve({ data: [] as { id: string; full_name: string }[] }),
      supabase
        .from("enrollments")
        .select(
          "id, child_id, status, payment_status, admin_assigned, children(full_name), payments(status, payment_method, external_reference, office_collection)"
        )
        .eq("class_id", input.classId)
        .eq("parent_id", input.parentId)
        .neq("status", "cancelled"),
      supabase
        .from("profiles")
        .select("full_name, email, phone")
        .eq("id", input.parentId)
        .maybeSingle(),
    ]);

  if (!cls) {
    return { success: false, error: "החוג לא נמצא." };
  }

  const sessionPackages = parseSessionPackages(cls.session_packages);
  let includedSessions: number | null = null;
  if (
    sessionPackages.length > 0 &&
    cls.booking_mode !== "appointment" &&
    !cls.interest_only
  ) {
    const chosen = chooseSessionPackage(sessionPackages, input.sessionPackage);
    if (!chosen) {
      return { success: false, error: "נא לבחור כמות מפגשים." };
    }
    includedSessions = chosen.sessions;
  }

  const isAppointment = cls.booking_mode === "appointment";
  let weeklySlotId: string | null = input.weeklySlotId ?? null;
  let sessionId: string | null = input.sessionId ?? null;
  let slotPrice: number | null = null;
  if (cls.interest_only) {
    weeklySlotId = null;
    sessionId = null;
  } else if (isAppointment) {
    if (!sessionId) {
      return { success: false, error: "נא לבחור תור לשיבוץ." };
    }
    if (participants.length !== 1) {
      return { success: false, error: "לתור לטיפול משבצים מתאמן אחד." };
    }
    const { data: session } = await supabase
      .from("class_sessions")
      .select("id, weekly_slot_id, status")
      .eq("id", sessionId)
      .eq("class_id", input.classId)
      .maybeSingle();
    if (!session || session.status !== "scheduled") {
      return { success: false, error: "התור שנבחר אינו זמין." };
    }
    sessionId = session.id;
    weeklySlotId = session.weekly_slot_id;
  } else if (cls.pick_one_slot) {
    if (!weeklySlotId) {
      return { success: false, error: "נא לבחור מועד לשיבוץ." };
    }
    const { data: slot } = await supabase
      .from("class_weekly_slots")
      .select("id, price")
      .eq("id", weeklySlotId)
      .eq("class_id", input.classId)
      .maybeSingle();
    if (!slot) {
      return { success: false, error: "המועד שנבחר אינו שייך לחוג זה." };
    }
    weeklySlotId = slot.id;
    slotPrice = slot.price;
  } else {
    weeklySlotId = null;
  }

  if (!parent) {
    return { success: false, error: "הלקוח לא נמצא." };
  }

  if (childIds.length > 0 && (!children || children.length !== childIds.length)) {
    return { success: false, error: "חלק מהילדים אינם משויכים ללקוח שנבחר." };
  }

  if (childIds.length > 0) {
    const { data: declarations } = await supabase
      .from("health_declarations")
      .select("child_id")
      .eq("parent_id", input.parentId)
      .eq("school_year", declarationSchoolYear())
      .in("child_id", childIds);
    const missingHealth = missingHealthDeclarationChildren(
      children ?? [],
      (declarations ?? []).map((row) => row.child_id)
    );
    if (missingHealth.length > 0) {
      return {
        success: false,
        error: healthDeclarationErrorFor(
          missingHealth.map((child) => child.full_name)
        ),
      };
    }
  }

  const holdingExisting = (existing ?? []).filter((row) => {
    if (!enrollmentHoldsSeat(row)) return false;
    if (row.child_id) return childIds.includes(row.child_id);
    return includeSelf;
  });
  if (!isAppointment && holdingExisting.length > 0) {
    const names = holdingExisting
      .map((row) =>
        row.child_id
          ? row.children?.full_name
          : parent.full_name
      )
      .filter(Boolean)
      .join(", ");
    return {
      success: false,
      error: names
        ? `${names} כבר רשומים לחוג הזה.`
        : "חלק מהמתאמנים כבר רשומים לחוג הזה.",
    };
  }

  const leftoverIds = (existing ?? [])
    .filter((row) => {
      if (!isAbandonedCardcomEnrollment(row)) return false;
      if (row.child_id) return childIds.includes(row.child_id);
      return includeSelf;
    })
    .map((row) => row.id);

  if (leftoverIds.length > 0) {
    await supabase.from("payments").delete().in("enrollment_id", leftoverIds);
    await supabase.from("enrollments").delete().in("id", leftoverIds);
  }

  const takenBefore = await countHeldSeats(supabase, input.classId);

  const receiptLabel = await resolveReceiptLabelForCheckout(
    supabase,
    input.receiptLabelId
  );
  if (!receiptLabel.ok) {
    return { success: false, error: receiptLabel.error };
  }
  const chargeDescription = chargeDescriptionForCheckout({
    productTitle: cls.title,
    participantCount: participants.length,
    kind: "class",
    customLabel: receiptLabel.description,
  });

  const isCreditCard =
    !cls.interest_only &&
    !phonePaid &&
    (splitParts
      ? splitParts.some((part) => part.method === "credit_card")
      : input.method === "credit_card");
  const awaitingCardcom = isCreditCard && total > 0;
  const settledNow =
    !cls.interest_only && (phonePaid || (input.markPaid && !awaitingCardcom));
  const listTotal =
    classSlotPeriodPrice(Number(cls.price), cls.billing_months, slotPrice) *
    participants.length;
  const discountPercent =
    listTotal > 0 && total < listTotal
      ? Math.min(100, Math.max(0, round2(((listTotal - total) / listTotal) * 100)))
      : 0;

  const { data: created, error: enrollmentError } = await supabase
    .from("enrollments")
    .insert(
      participants.map((childId) => ({
        parent_id: input.parentId,
        child_id: childId,
        class_id: input.classId,
        weekly_slot_id: weeklySlotId,
        session_id: sessionId,
        type: "class" as const,
        status: "active" as const,
        payment_status: cls.interest_only
          ? ("not_required" as const)
          : phonePaid
            ? ("paid" as const)
            : input.method === "none" || (!settledNow && total <= 0)
              ? ("no_charge" as const)
              : settledNow
                ? ("paid" as const)
                : ("unpaid" as const),
        admin_assigned: true,
        discount_percent: discountPercent,
        included_sessions: includedSessions,
      }))
    )
    .select("id, child_id");

  if (enrollmentError || !created || created.length === 0) {
    return {
      success: false,
      error:
        enrollmentError?.code === "23505"
          ? "התור כבר תפוס."
          : "יצירת ההרשמות נכשלה. נסו שוב.",
    };
  }

  let checkoutUrl: string | null = null;

  if (!cls.interest_only && input.method !== "none" && total > 0) {
    if (splitParts && !splitPartsMatchTotal(splitParts, total)) {
      await supabase
        .from("enrollments")
        .delete()
        .in(
          "id",
          created.map((enrollment) => enrollment.id)
        );
      return {
        success: false,
        error: `סכום חלקי הפיצול חייב להיות ${total.toFixed(2)} ₪.`,
      };
    }

    const shares = splitAmount(total, created.length);
    const allocated = splitParts
      ? allocateSplitParts(splitParts, shares)
      : shares.map((amount) => [
          {
            method: (phonePaid
              ? "external"
              : input.method) as CollectionPaymentMethod,
            amount,
          },
        ]);
    const paidAt = settledNow ? new Date().toISOString() : null;

    const { data: createdPayments, error: paymentError } = await supabase
      .from("payments")
      .insert(
        created.flatMap((enrollment, index) =>
          allocated[index].map((part) => {
            const method = phonePaid ? ("external" as const) : part.method;
            const card = method === "credit_card";
            const partPaid =
              phonePaid ||
              (!card &&
                input.markPaid &&
                isReceiptlessCollectionMethod(method));
            return {
              parent_id: input.parentId,
              enrollment_id: enrollment.id,
              amount: part.amount,
              payment_method: method,
              status: partPaid ? ("paid" as const) : ("pending" as const),
              paid_at: partPaid ? paidAt : null,
              receipt_label_id: receiptLabel.labelId,
              receipt_description: receiptLabel.description ?? chargeDescription,
              office_collection:
                input.officeCollection === true ? true : phonePaid ? true : !card,
            };
          })
        )
      )
      .select("id, payment_method, status");

    if (paymentError || !createdPayments?.length) {
      await supabase
        .from("enrollments")
        .delete()
        .in(
          "id",
          created.map((enrollment) => enrollment.id)
        );
      return { success: false, error: "יצירת החיוב נכשלה. נסו שוב." };
    }

    for (const enrollment of created) {
      await syncEnrollmentPaymentStatus(supabase, enrollment.id);
    }

    if (awaitingCardcom) {
      const cardPayments = createdPayments.filter(
        (payment) => payment.payment_method === "credit_card"
      );
      const cardAmount = round2(
        splitParts
          ? splitParts
              .filter((part) => part.method === "credit_card")
              .reduce((sum, part) => sum + part.amount, 0)
          : total
      );
      const checkoutAmount = payableNow ?? cardAmount;
      if (checkoutAmount - cardAmount > 0.05) {
        await supabase
          .from("payments")
          .delete()
          .in(
            "id",
            createdPayments.map((payment) => payment.id)
          );
        await supabase
          .from("enrollments")
          .delete()
          .in(
            "id",
            created.map((enrollment) => enrollment.id)
          );
        return {
          success: false,
          error: "אי אפשר לחייב עכשיו יותר מהסכום המלא.",
        };
      }
      const charge = await getPaymentProvider().createCharge({
        amount: checkoutAmount,
        description: chargeDescription,
        parentId: input.parentId,
        method: "credit_card",
        paymentIds: cardPayments.map((payment) => payment.id),
        allowPartial: checkoutAmount + 0.05 < cardAmount,
        metadata: {
          classId: input.classId,
          childIds,
          includeSelf,
          adminAssigned: true,
          collections: checkoutAmount + 0.05 < cardAmount,
        },
        installments:
          chosenInstallments ??
          classInstallmentOptions(cls.billing_months, cls.installments_max),
      });

      if (!charge.success || !charge.redirectUrl) {
        await supabase
          .from("payments")
          .delete()
          .in(
            "id",
            createdPayments.map((payment) => payment.id)
          );
        await supabase
          .from("enrollments")
          .delete()
          .in(
            "id",
            created.map((enrollment) => enrollment.id)
          );
        return {
          success: false,
          error: charge.error || "לא הצלחנו לפתוח את דף התשלום. נסו שוב.",
        };
      }

      checkoutUrl = charge.redirectUrl;
    }
  }

  // אשראי ממתין לסליקה — עדיין לא נרשמו, אז לא מסמנים כמי שהצטרפו מההמתנה.
  if (!awaitingCardcom) {
    if (childIds.length > 0) {
      await supabase
        .from("waitlist")
        .update({ status: "joined" })
        .eq("class_id", input.classId)
        .in("child_id", childIds)
        .in("status", ["waiting", "offered"]);
    }
    if (includeSelf) {
      await supabase
        .from("waitlist")
        .update({ status: "joined" })
        .eq("class_id", input.classId)
        .eq("parent_id", input.parentId)
        .is("child_id", null)
        .in("status", ["waiting", "offered"]);
    }
    if (!isAppointment) {
      await closeProspectsForRegistration({
        classId: input.classId,
        parentId: input.parentId,
        childIds: [...childIds, ...(includeSelf ? [null] : [])],
      });
    }
  }

  revalidatePath("/admin");
  revalidatePath("/admin/classes");
  revalidatePath("/admin/activity");
  revalidatePath("/admin/collections");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/customers");

  if (
    input.method !== "none" &&
    input.method !== "paid" &&
    !awaitingCardcom &&
    !settledNow &&
    total > 0
  ) {
    await notifyAdminPayment({
      paid: false,
      parentName: parent.full_name || "לקוח",
      phone: parent.phone,
      email: parent.email,
      product: `שיבוץ ל${cls.title}`,
      amount: total,
      paymentMethod: input.method,
      participants: [
        ...(children ?? []).map((child) => child.full_name),
        ...(includeSelf ? [parent.full_name || "הורה"] : []),
      ],
    });
  }

  return {
    success: true,
    assigned: created.length,
    overCapacity:
      cls.capacity != null &&
      (takenBefore ?? 0) + created.length > cls.capacity,
    checkoutUrl,
  };
}
