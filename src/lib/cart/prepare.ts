import {
  childEligibilityError,
  parentGenderError,
  type ClassAudienceFields,
  type ClassGenderPolicy,
} from "@/lib/class-audience";
import type { Enums } from "@/types/database.types";
import type { CartItem } from "@/lib/cart/types";
import {
  parseSessionPackages,
  resolveClassPackagePrice,
} from "@/lib/catalog/sessionPackages";
import {
  countFamilyChildrenInCategory,
  listFamilyChildrenInCategory,
} from "@/lib/enrollment/categorySiblings";
import { countHeldSeats, enrollmentHoldsSeat } from "@/lib/enrollment/holdsSeat";
import { resolveClassParticipants } from "@/lib/enrollment/trainees";
import { classInstallmentsMax } from "@/lib/finance/classPricing";
import { planInstallmentsMax } from "@/lib/finance/installments";
import {
  isElapsedClassSession,
  prorateClassPrice,
} from "@/lib/finance/proratedClassPrice";
import {
  calculateOrderTotal,
  loadFamilyDiscountSettings,
  parseSiblingTiers,
  siblingTiersForCheckout,
  splitAmount,
  splitSiblingAmounts,
} from "@/lib/finance/siblingDiscount";
import {
  activityPeopleCap,
  parseActivityPriceTiers,
  quoteActivityPrice,
  type ActivityPriceTier,
} from "@/lib/finance/activityPricing";
import {
  ACTIVITY_MAX_PEOPLE,
  isActivityProgram,
  isSessionActivity,
  type ProgramKind,
} from "@/lib/programs";
import { chargeDescriptionForCheckout } from "@/lib/enrollment/receiptLabel";
import {
  declarationSchoolYear,
  healthDeclarationErrorFor,
  missingHealthDeclarationChildren,
} from "@/lib/health-declaration";
import { addMonths, todayInIsrael } from "@/lib/scheduling/monthGrid";
import { createSessionReadClient } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import type { PlanKind } from "@/lib/enrollment/planActions";
import {
  isPrivateLessonSeries,
  privateLessonCount,
} from "@/lib/private-lessons/series";
import {
  chooseQuantityPackage,
  packagesFromProduct,
} from "@/lib/catalog/quantityPackages";
import type { Database } from "@/types/database.types";
import {
  loadBookableAppointmentSessions,
  uniqueSessionIds,
} from "@/lib/enrollment/appointmentSessions";
import { appointmentSessionLabel } from "@/lib/classes/bookingMode";
import {
  offersTrialLesson,
  trialLessonAmount,
  trialLessonTitle,
} from "@/lib/classes/trialLesson";

type EnrollmentInsert = Database["public"]["Tables"]["enrollments"]["Insert"];

type Client = Awaited<ReturnType<typeof createClient>>;

export type PreparedCartLine = {
  itemId: string;
  kind: CartItem["kind"];
  title: string;
  listTotal: number;
  participantNames: string[];
  installmentsMax: number | null;
  chargeDescription: string;
  enrollmentRows: EnrollmentInsert[];
  paymentChildIds: (string | null)[];
  paymentAmounts: number[];
  privateLessonQuantity: number | null;
  activityQuantity: number | null;
  poolPassBookingCount: number | null;
  planId: string | null;
};

function childrenEligibilityError(
  cls: Omit<ClassAudienceFields, "gender_policy"> & {
    gender_policy: ClassGenderPolicy;
  },
  children: Parameters<typeof childEligibilityError>[1][],
  slotGenders: ClassGenderPolicy[]
): string | null {
  const genders = slotGenders.length > 0 ? slotGenders : [cls.gender_policy];
  for (const child of children) {
    for (const gender of genders) {
      const eligibilityError = childEligibilityError(
        { ...cls, gender_policy: gender },
        child
      );
      if (eligibilityError) return eligibilityError;
    }
  }
  return null;
}

async function requireHealthDeclarations(
  supabase: Awaited<ReturnType<typeof createSessionReadClient>>,
  parentId: string,
  children: { id: string; full_name: string }[]
): Promise<string | null> {
  if (children.length === 0) return null;
  const { data } = await supabase
    .from("health_declarations")
    .select("child_id")
    .eq("parent_id", parentId)
    .eq("school_year", declarationSchoolYear())
    .in(
      "child_id",
      children.map((child) => child.id)
    );
  const missing = missingHealthDeclarationChildren(
    children,
    (data ?? []).map((row) => row.child_id)
  );
  if (missing.length === 0) return null;
  return healthDeclarationErrorFor(missing.map((child) => child.full_name));
}

function resolveParticipants(childIds: string[], includeSelf: boolean) {
  const uniqueChildIds = [...new Set(childIds.filter(Boolean))];
  const participants: (string | null)[] = [...uniqueChildIds];
  if (includeSelf) participants.push(null);
  return { uniqueChildIds, participants };
}

function normalizeQuantity(
  kind: PlanKind,
  programKind: ProgramKind | null,
  quantity: number | undefined,
  maxPeople = ACTIVITY_MAX_PEOPLE,
  session = false
) {
  if (session || (kind !== "private_lesson" && !isActivityProgram(programKind))) {
    return 1;
  }
  const value = Math.floor(Number(quantity ?? 1));
  if (!Number.isFinite(value) || value < 1 || value > maxPeople) return null;
  return value;
}

type CartParent = {
  id: string;
  full_name: string;
  gender?: Enums<"gender_type"> | null;
};

export async function prepareCartLine(
  supabase: Client,
  profile: CartParent,
  item: CartItem,
  reserved: {
    classSpots: Map<string, number>;
    categoryKids: Map<string, string[]>;
  }
): Promise<{ success: true; line: PreparedCartLine } | { success: false; error: string }> {
  if (item.kind === "class") {
    return prepareClassLine(supabase, profile, item, reserved);
  }
  return preparePlanLine(supabase, profile, item);
}

async function prepareClassLine(
  supabase: Client,
  profile: CartParent,
  item: CartItem,
  reserved: {
    classSpots: Map<string, number>;
    categoryKids: Map<string, string[]>;
  }
): Promise<{ success: true; line: PreparedCartLine } | { success: false; error: string }> {
  const classId = item.productId;
  const { uniqueChildIds, participants, includeSelf } = resolveClassParticipants(
    item.childIds,
    item.includeSelf
  );
  if (participants.length === 0) {
    return { success: false, error: `נא לבחור מתאמנים ל${item.title}.` };
  }

  const reads = await createSessionReadClient();
  const [{ data: cls }, { data: children }, { data: existingEnrollments }] =
    await Promise.all([
      supabase
        .from("classes")
        .select(
          "id, title, price, billing_months, installments_max, pick_one_slot, booking_mode, category, capacity, status, gender_policy, audience_type, age_min, age_max, grade_min, grade_max, interest_only, trial_lesson_price, session_packages"
        )
        .eq("id", classId)
        .in("status", ["active", "full"])
        .maybeSingle(),
      uniqueChildIds.length > 0
        ? reads
            .from("children")
            .select(
              "id, full_name, gender, birth_date, school_grade, grade_school_year, relationship"
            )
            .eq("parent_id", profile.id)
            .in("id", uniqueChildIds)
        : Promise.resolve({ data: [] }),
      reads
        .from("enrollments")
        .select(
          "child_id, status, payment_status, admin_assigned, is_trial, session_id, payments(status, payment_method, external_reference, office_collection)"
        )
        .eq("class_id", classId)
        .eq("parent_id", profile.id)
        .neq("status", "cancelled"),
    ]);

  if (!cls) {
    return { success: false, error: `${item.title} אינו זמין להרשמה.` };
  }
  if (cls.interest_only) {
    return {
      success: false,
      error: `ההרשמה ל${cls.title} היא ללא תשלום. רעננו את העמוד ונסו שוב.`,
    };
  }

  if (item.isTrial) {
    return prepareTrialClassLine(
      supabase,
      reads,
      profile,
      item,
      cls,
      children ?? [],
      uniqueChildIds,
      participants,
      includeSelf,
      reserved
    );
  }

  if (cls.booking_mode === "appointment") {
    if (participants.length !== 1) {
      return {
        success: false,
        error: `ל${cls.title} בוחרים מתאמן אחד לכל הזמנה.`,
      };
    }

    const booked = await loadBookableAppointmentSessions(
      supabase,
      classId,
      uniqueSessionIds(item.sessionIds)
    );
    if ("error" in booked) {
      return { success: false, error: booked.error };
    }

    const reservedSessions = reserved.classSpots;
    for (const session of booked.sessions) {
      const key = `${classId}:session:${session.id}`;
      if ((reservedSessions.get(key) ?? 0) > 0) {
        return {
          success: false,
          error: `התור ${appointmentSessionLabel(session.session_date, session.start_time, session.end_time)} כבר נמצא בסל.`,
        };
      }
    }

    const appointmentChildren = children ?? [];
    if (appointmentChildren.length !== uniqueChildIds.length) {
      return { success: false, error: "אחד או יותר מהילדים שנבחרו אינם תקינים." };
    }
    const eligibilityError = childrenEligibilityError(cls, appointmentChildren, []);
    if (eligibilityError) return { success: false, error: eligibilityError };
    if (includeSelf) {
      const parentError = parentGenderError(
        profile.full_name,
        profile.gender,
        cls.gender_policy,
        []
      );
      if (parentError) return { success: false, error: parentError };
    }

    const healthError = await requireHealthDeclarations(
      reads,
      profile.id,
      appointmentChildren
    );
    if (healthError) return { success: false, error: healthError };

    const unitPrice = Number(cls.price) || 0;
    const listTotal = unitPrice * booked.sessions.length;
    const names = [
      ...appointmentChildren.map((child) => child.full_name),
      ...(includeSelf ? [profile.full_name] : []),
    ];
    const participantId = participants[0] ?? null;

    for (const session of booked.sessions) {
      reservedSessions.set(`${classId}:session:${session.id}`, 1);
    }

    return {
      success: true,
      line: {
        itemId: item.id,
        kind: "class",
        title: cls.title,
        listTotal,
        participantNames: names,
        installmentsMax: null,
        chargeDescription: chargeDescriptionForCheckout({
          productTitle: cls.title,
          participantCount: booked.sessions.length,
          kind: "class",
          customLabel: null,
        }),
        enrollmentRows: booked.sessions.map((session) => ({
          parent_id: profile.id,
          child_id: participantId,
          class_id: classId,
          weekly_slot_id: session.weekly_slot_id,
          session_id: session.id,
          type: "class" as const,
          status: "active" as const,
          discount_percent: 0,
        })),
        paymentChildIds: booked.sessions.map(() => participantId),
        paymentAmounts: booked.sessions.map(() => unitPrice),
        privateLessonQuantity: null,
        activityQuantity: null,
        poolPassBookingCount: null,
        planId: null,
      },
    };
  }

  let weeklySlotId: string | null = null;
  let slotGenders: ClassGenderPolicy[] = [];
  let slotPrice: number | null = null;
  if (cls.pick_one_slot) {
    if (!item.weeklySlotId) {
      return { success: false, error: `נא לבחור מועד ל${cls.title}.` };
    }
    const { data: slot } = await supabase
      .from("class_weekly_slots")
      .select("id, gender_policy, price")
      .eq("id", item.weeklySlotId)
      .eq("class_id", classId)
      .maybeSingle();
    if (!slot) {
      return { success: false, error: `המועד שנבחר ל${cls.title} אינו תקין.` };
    }
    weeklySlotId = slot.id;
    slotGenders = [slot.gender_policy];
    slotPrice = slot.price;
  } else {
    const { data: slots } = await supabase
      .from("class_weekly_slots")
      .select("gender_policy")
      .eq("class_id", classId);
    if (slots && slots.length > 0) {
      slotGenders = [...new Set(slots.map((row) => row.gender_policy))];
    }
  }

  const selectedChildren = children ?? [];
  if (selectedChildren.length !== uniqueChildIds.length) {
    return { success: false, error: "אחד או יותר מהילדים שנבחרו אינם תקינים." };
  }

  const healthError = await requireHealthDeclarations(
    reads,
    profile.id,
    selectedChildren
  );
  if (healthError) return { success: false, error: healthError };

  const eligibilityError = childrenEligibilityError(
    cls,
    selectedChildren,
    slotGenders
  );
  if (eligibilityError) return { success: false, error: eligibilityError };

  if (includeSelf) {
    const parentError = parentGenderError(
      profile.full_name,
      profile.gender,
      cls.gender_policy,
      slotGenders
    );
    if (parentError) return { success: false, error: parentError };
  }

  const holdingEnrollments = (existingEnrollments ?? []).filter(
    (enrollment) => enrollmentHoldsSeat(enrollment) && !enrollment.is_trial
  );
  const alreadyEnrolled = new Set(
    holdingEnrollments.map((row) => row.child_id).filter(Boolean) as string[]
  );
  if (uniqueChildIds.some((id) => alreadyEnrolled.has(id))) {
    return { success: false, error: `אחד או יותר כבר רשומים ל${cls.title}.` };
  }
  if (
    includeSelf &&
    holdingEnrollments.some((enrollment) => enrollment.child_id == null)
  ) {
    return { success: false, error: `ההורה כבר רשום ל${cls.title}.` };
  }

  const takenCount = await countHeldSeats(supabase, classId, weeklySlotId);
  const reservedKey = `${classId}:${weeklySlotId ?? "all"}`;
  const reservedSpots = reserved.classSpots.get(reservedKey) ?? 0;
  if (cls.capacity != null) {
    const available = cls.capacity - (takenCount ?? 0) - reservedSpots;
    if (participants.length > available) {
      return {
        success: false,
        error:
          available <= 0
            ? `${cls.title} מלא.`
            : `אין מספיק מקומות ב${cls.title} לכל המתאמנים שבסל.`,
      };
    }
  }

  const [{ data: tiersJson }, categorySiblingIds, familyDiscount] = await Promise.all([
    supabase.rpc("class_sibling_discount_tiers", { p_class_id: classId }),
    listFamilyChildrenInCategory(reads, profile.id, classId, cls.category),
    loadFamilyDiscountSettings(supabase),
  ]);

  let sessionsQuery = supabase
    .from("class_sessions")
    .select("session_date, start_time, status")
    .eq("class_id", classId);
  if (weeklySlotId) sessionsQuery = sessionsQuery.eq("weekly_slot_id", weeklySlotId);
  const { data: sessions } = await sessionsQuery;
  const priced = resolveClassPackagePrice({
    packages: parseSessionPackages(cls.session_packages),
    classPrice: Number(cls.price),
    billingMonths: cls.billing_months,
    slotPrice,
    requestedSessions: item.sessionPackage,
  });
  if ("error" in priced) return { success: false, error: priced.error };
  const proration = prorateClassPrice(
    priced.price,
    sessions ?? [],
    todayInIsrael()
  );
  if (proration.hasEnded) {
    return { success: false, error: `${cls.title} כבר הסתיים.` };
  }

  const categoryKey = cls.category ?? "";
  const extraFromCart = reserved.categoryKids.get(categoryKey) ?? [];
  const alreadyEnrolledCount = countFamilyChildrenInCategory(
    [...categorySiblingIds, ...extraFromCart],
    uniqueChildIds
  );
  const order = calculateOrderTotal(
    proration.unitPrice,
    participants.length,
    siblingTiersForCheckout(
      cls.category,
      parseSiblingTiers(tiersJson),
      familyDiscount.classCategories
    ),
    alreadyEnrolledCount + participants.length
  );
  const childAmounts = splitSiblingAmounts(
    proration.unitPrice,
    participants.length,
    order.percent,
    alreadyEnrolledCount,
    order.total
  );

  reserved.classSpots.set(reservedKey, reservedSpots + participants.length);
  reserved.categoryKids.set(categoryKey, [
    ...extraFromCart,
    ...uniqueChildIds,
    ...(includeSelf ? ["__self__"] : []),
  ]);

  const names = [
    ...selectedChildren.map((child) => child.full_name),
    ...(includeSelf ? [profile.full_name] : []),
  ];

  return {
    success: true,
    line: {
      itemId: item.id,
      kind: "class",
      title: cls.title,
      listTotal: order.total,
      participantNames: names,
      installmentsMax: classInstallmentsMax(
        cls.billing_months,
        cls.installments_max
      ),
      chargeDescription: chargeDescriptionForCheckout({
        productTitle: cls.title,
        participantCount: participants.length,
        kind: "class",
        customLabel: null,
      }),
      enrollmentRows: participants.map((childId, index) => {
        const paysFull =
          order.percent <= 0 || (alreadyEnrolledCount === 0 && index === 0);
        return {
          parent_id: profile.id,
          child_id: childId,
          class_id: classId,
          weekly_slot_id: weeklySlotId,
          type: "class" as const,
          status: "active" as const,
          discount_percent: paysFull ? 0 : order.percent,
          included_sessions: priced.includedSessions,
        };
      }),
      paymentChildIds: participants,
      paymentAmounts: childAmounts,
      privateLessonQuantity: null,
      activityQuantity: null,
      poolPassBookingCount: null,
      planId: null,
    },
  };
}

type TrialClassRow = {
  id: string;
  title: string;
  price: number;
  billing_months: number | null;
  pick_one_slot: boolean;
  booking_mode: Enums<"class_booking_mode">;
  category: string | null;
  capacity: number | null;
  status: Enums<"class_status">;
  gender_policy: ClassGenderPolicy;
  audience_type: Enums<"class_audience_type">;
  age_min: number | null;
  age_max: number | null;
  grade_min: number | null;
  grade_max: number | null;
  interest_only: boolean;
  trial_lesson_price: number | null;
};

async function prepareTrialClassLine(
  supabase: Client,
  reads: Awaited<ReturnType<typeof createSessionReadClient>>,
  profile: CartParent,
  item: CartItem,
  cls: TrialClassRow,
  children: {
    id: string;
    full_name: string;
    gender: Enums<"gender_type"> | null;
    birth_date: string | null;
    school_grade: number | null;
    grade_school_year: number | null;
  }[],
  uniqueChildIds: string[],
  participants: (string | null)[],
  includeSelf: boolean,
  reserved: {
    classSpots: Map<string, number>;
    categoryKids: Map<string, string[]>;
  }
): Promise<{ success: true; line: PreparedCartLine } | { success: false; error: string }> {
  if (!offersTrialLesson(cls)) {
    return { success: false, error: `אין שיעור ניסיון ל${cls.title}.` };
  }
  if (participants.length !== 1) {
    return {
      success: false,
      error: `לשיעור ניסיון ב${cls.title} בוחרים מתאמן אחד.`,
    };
  }

  const sessionIds = uniqueSessionIds(item.sessionIds);
  if (sessionIds.length !== 1) {
    return { success: false, error: `נא לבחור מועד לשיעור הניסיון ב${cls.title}.` };
  }

  const { data: session } = await supabase
    .from("class_sessions")
    .select("id, class_id, session_date, start_time, end_time, status, weekly_slot_id")
    .eq("id", sessionIds[0])
    .eq("class_id", cls.id)
    .maybeSingle();

  if (!session) {
    return { success: false, error: `המועד שנבחר ל${cls.title} אינו תקין.` };
  }
  if (session.status !== "scheduled") {
    return { success: false, error: "המועד שנבחר אינו זמין." };
  }
  if (isElapsedClassSession(session, todayInIsrael())) {
    return { success: false, error: "לא ניתן לקבוע שיעור ניסיון למועד שכבר עבר." };
  }

  const slotGenders: ClassGenderPolicy[] = [];
  if (session.weekly_slot_id) {
    const { data: slot } = await supabase
      .from("class_weekly_slots")
      .select("gender_policy")
      .eq("id", session.weekly_slot_id)
      .eq("class_id", cls.id)
      .maybeSingle();
    if (slot) slotGenders.push(slot.gender_policy);
  }

  if (children.length !== uniqueChildIds.length) {
    return { success: false, error: "אחד או יותר מהילדים שנבחרו אינם תקינים." };
  }
  const eligibilityError = childrenEligibilityError(cls, children, slotGenders);
  if (eligibilityError) return { success: false, error: eligibilityError };
  if (includeSelf) {
    const parentError = parentGenderError(
      profile.full_name,
      profile.gender,
      cls.gender_policy,
      slotGenders
    );
    if (parentError) return { success: false, error: parentError };
  }

  const healthError = await requireHealthDeclarations(reads, profile.id, children);
  if (healthError) return { success: false, error: healthError };

  const { data: existing } = await reads
    .from("enrollments")
    .select(
      "child_id, session_id, is_trial, status, payment_status, admin_assigned, payments(status, payment_method, external_reference, office_collection)"
    )
    .eq("class_id", cls.id)
    .eq("parent_id", profile.id)
    .neq("status", "cancelled");

  const holding = (existing ?? []).filter((row) => enrollmentHoldsSeat(row));
  const participantId = participants[0] ?? null;
  const alreadyFull = holding.some(
    (row) =>
      !row.is_trial &&
      (participantId == null ? row.child_id == null : row.child_id === participantId)
  );
  if (alreadyFull) {
    return {
      success: false,
      error: `${children[0]?.full_name ?? profile.full_name} כבר רשום/ה ל${cls.title}.`,
    };
  }
  const alreadyThisSession = holding.some(
    (row) =>
      row.is_trial &&
      row.session_id === session.id &&
      (participantId == null ? row.child_id == null : row.child_id === participantId)
  );
  if (alreadyThisSession) {
    return {
      success: false,
      error: `כבר נקבע שיעור ניסיון במועד הזה ל${cls.title}.`,
    };
  }

  const reservedKey = `${cls.id}:session:${session.id}`;
  const reservedSeriesKey = `${cls.id}:${
    cls.pick_one_slot ? session.weekly_slot_id ?? "all" : "all"
  }`;
  const reservedTrials = reserved.classSpots.get(reservedKey) ?? 0;
  const reservedSeries = reserved.classSpots.get(reservedSeriesKey) ?? 0;
  const seriesTaken = await countHeldSeats(
    supabase,
    cls.id,
    cls.pick_one_slot ? session.weekly_slot_id : null
  );
  const sessionTaken = await countHeldSeats(supabase, cls.id, null, session.id);
  if (cls.capacity != null) {
    const available =
      cls.capacity - seriesTaken - sessionTaken - reservedTrials - reservedSeries;
    if (available < 1) {
      return {
        success: false,
        error: `אין מקום במועד שנבחר לשיעור ניסיון ב${cls.title}.`,
      };
    }
  }
  reserved.classSpots.set(reservedKey, reservedTrials + 1);

  const unitPrice = trialLessonAmount(cls);
  const names = [
    ...children.map((child) => child.full_name),
    ...(includeSelf ? [profile.full_name] : []),
  ];
  const title = trialLessonTitle(cls.title);
  const sessionLabel = appointmentSessionLabel(
    session.session_date,
    session.start_time,
    session.end_time
  );

  return {
    success: true,
    line: {
      itemId: item.id,
      kind: "class",
      title,
      listTotal: unitPrice,
      participantNames: names,
      installmentsMax: null,
      chargeDescription: chargeDescriptionForCheckout({
        productTitle: title,
        participantCount: 1,
        kind: "class",
        customLabel: `${title} · ${sessionLabel}`,
      }),
      enrollmentRows: [
        {
          parent_id: profile.id,
          child_id: participantId,
          class_id: cls.id,
          weekly_slot_id: session.weekly_slot_id,
          session_id: session.id,
          type: "class" as const,
          status: "active" as const,
          discount_percent: 0,
          is_trial: true,
        },
      ],
      paymentChildIds: [participantId],
      paymentAmounts: [unitPrice],
      privateLessonQuantity: null,
      activityQuantity: null,
      poolPassBookingCount: null,
      planId: null,
    },
  };
}

async function preparePlanLine(
  supabase: Client,
  profile: CartParent,
  item: CartItem
): Promise<{ success: true; line: PreparedCartLine } | { success: false; error: string }> {
  const kind = item.kind as PlanKind;
  const planId = item.productId;
  const { uniqueChildIds, participants } = resolveParticipants(
    item.childIds,
    item.includeSelf
  );
  if (participants.length === 0) {
    return { success: false, error: `נא לבחור למי מיועד ${item.title}.` };
  }

  let title = item.title;
  let price = 0;
  let durationMonths: number | null = null;
  let programKind: ProgramKind | null = null;
  let priceTiers: ActivityPriceTier[] = [];
  let extraHalfHourPrice: number | null = item.extraHalfHourPrice ?? null;
  let entriesCount: number | null = item.entriesCount ?? null;
  let lessonsCount: number | null = item.lessonsCount ?? null;
  let durationMinutes: number | null = null;
  let requiresSchedule = false;
  let quantityTiers: unknown = null;

  if (kind === "program") {
    const { data } = await supabase
      .from("programs")
      .select("id, title, price, duration_months, duration_minutes, kind, price_tiers, extra_half_hour_price, requires_schedule")
      .eq("id", planId)
      .eq("status", "active")
      .maybeSingle();
    if (!data) return { success: false, error: `${item.title} אינו זמין לרכישה.` };
    title = data.title;
    price = Number(data.price);
    durationMonths = data.duration_months;
    programKind = data.kind;
    priceTiers = parseActivityPriceTiers(data.price_tiers);
    extraHalfHourPrice = data.extra_half_hour_price;
    durationMinutes = data.duration_minutes;
    requiresSchedule = data.requires_schedule;
  } else if (kind === "pool_pass") {
    const { data } = await supabase
      .from("pool_passes")
      .select("id, title, price, entries_count, price_tiers, requires_schedule")
      .eq("id", planId)
      .eq("status", "active")
      .maybeSingle();
    if (!data) return { success: false, error: `${item.title} אינו זמין לרכישה.` };
    title = data.title;
    price = Number(data.price);
    entriesCount = data.entries_count;
    quantityTiers = data.price_tiers;
    requiresSchedule = data.requires_schedule;
  } else {
    const { data } = await supabase
      .from("private_lessons")
      .select("id, title, price, price_tiers, requires_schedule, lessons_count")
      .eq("id", planId)
      .eq("status", "active")
      .maybeSingle();
    if (!data) return { success: false, error: `${item.title} אינו זמין לרכישה.` };
    title = data.title;
    price = Number(data.price);
    lessonsCount = data.lessons_count;
    quantityTiers = data.price_tiers;
    requiresSchedule = data.requires_schedule;
  }

  let fixedPackage = false;
  if (kind === "pool_pass" || kind === "private_lesson") {
    const packages = packagesFromProduct(
      kind === "pool_pass" ? entriesCount : lessonsCount,
      price,
      quantityTiers
    );
    if (packages.length > 1) {
      const chosen = chooseQuantityPackage(
        packages,
        kind === "pool_pass" ? item.entriesCount : item.lessonsCount
      );
      if (!chosen) {
        return { success: false, error: `נא לבחור חבילה ל${title}.` };
      }
      price = chosen.price;
      if (kind === "pool_pass") entriesCount = chosen.quantity;
      else lessonsCount = chosen.quantity;
      fixedPackage = true;
    }
  }

  const isActivity = isActivityProgram(programKind);
  const isSession = isSessionActivity({
    kind: programKind,
    durationMinutes,
    hasGroupPricing: priceTiers.length > 0,
  });
  const lessonSeries =
    kind === "private_lesson" &&
    !fixedPackage &&
    isPrivateLessonSeries(lessonsCount);
  const quantity =
    fixedPackage || lessonSeries
      ? 1
      : normalizeQuantity(
        kind,
        programKind,
        item.quantity,
        activityPeopleCap(priceTiers),
        isSession
      );
  if (quantity === null) {
    return { success: false, error: `הכמות שנבחרה ל${title} אינה תקינה.` };
  }

  let selectedChildren: { id: string; full_name: string }[] = [];
  if (uniqueChildIds.length > 0) {
    const reads = await createSessionReadClient();
    const { data: children } = await reads
      .from("children")
      .select("id, full_name")
      .eq("parent_id", profile.id)
      .in("id", uniqueChildIds);
    if (!children || children.length !== uniqueChildIds.length) {
      return { success: false, error: "אחד או יותר מהילדים שנבחרו אינם תקינים." };
    }
    selectedChildren = children;
  }

  if (kind === "program" && !isActivity) {
    const today = todayInIsrael();
    const { data: existing } = await supabase
      .from("enrollments")
      .select("child_id, ends_on")
      .eq("program_id", planId)
      .eq("parent_id", profile.id)
      .eq("status", "active");
    const taken = new Set(
      (existing ?? [])
        .filter((row) => !row.ends_on || row.ends_on >= today)
        .map((row) => row.child_id as string | null)
    );
    if (participants.some((participant) => taken.has(participant))) {
      return { success: false, error: `אחד או יותר כבר רשומים ל${title}.` };
    }
  }

  const listTotal = isSession
    ? Math.round(price * participants.length * 100) / 100
    : isActivity
      ? quoteActivityPrice(quantity, price, priceTiers)?.amount ?? null
      : Math.round(price * quantity * participants.length * 100) / 100;
  if (listTotal === null) {
    return { success: false, error: `מספר המשתתפים ב${title} אינו במחירון.` };
  }

  const activityChildId =
    item.includeSelf || uniqueChildIds.length !== 1 ? null : uniqueChildIds[0];
  const amounts = splitAmount(listTotal, isActivity ? 1 : participants.length);
  const membershipStart =
    kind === "program" && !isActivity ? todayInIsrael() : null;
  const membershipEnd =
    kind === "program" && !isActivity && durationMonths
      ? addMonths(membershipStart!, durationMonths)
      : null;

  const enrollmentRows = isActivity
    ? [
        {
          parent_id: profile.id,
          child_id: activityChildId,
          class_id: null,
          program_id: planId,
          pool_pass_id: null,
          private_lesson_id: null,
          type: kind,
          status: "active" as const,
          starts_on: null,
          ends_on: null,
          people_count: isSession ? participants.length : quantity,
        },
      ]
    : participants.map((childId) => ({
        parent_id: profile.id,
        child_id: childId,
        class_id: null,
        program_id: kind === "program" ? planId : null,
        pool_pass_id: kind === "pool_pass" ? planId : null,
        private_lesson_id: kind === "private_lesson" ? planId : null,
        type: kind,
        status: "active" as const,
        starts_on: membershipStart,
        ends_on: membershipEnd,
        people_count: fixedPackage
          ? kind === "private_lesson"
            ? privateLessonCount(lessonsCount)
            : Math.max(1, entriesCount ?? 1)
          : null,
      }));

  const names = [
    ...selectedChildren.map((child) => child.full_name),
    ...(item.includeSelf ? [profile.full_name] : []),
  ];

  return {
    success: true,
    line: {
      itemId: item.id,
      kind,
      title,
      listTotal,
      participantNames: names,
      installmentsMax: planInstallmentsMax({
        kind,
        programKind,
        title,
        entriesCount,
        extraHalfHourPrice,
      }),
      chargeDescription: chargeDescriptionForCheckout({
        productTitle: title,
        participantCount: isActivity
          ? isSession
            ? participants.length
            : quantity
          : participants.length,
        kind: "plan",
        customLabel: null,
      }),
      enrollmentRows,
      paymentChildIds: isActivity ? [activityChildId] : participants,
      paymentAmounts: amounts,
      privateLessonQuantity:
        kind === "private_lesson" && requiresSchedule
          ? fixedPackage || lessonSeries
            ? privateLessonCount(lessonsCount)
            : quantity
          : null,
      activityQuantity:
        kind === "program" && requiresSchedule
          ? isActivity
            ? isSession
              ? participants.length
              : quantity
            : 1
          : null,
      poolPassBookingCount:
        kind === "pool_pass" && requiresSchedule
          ? Math.max(1, entriesCount ?? 1)
          : null,
      planId,
    },
  };
}
