import { connection } from "next/server";
import {
  createSessionReadClient,
  getSessionProfile,
  homeForRole,
} from "@/lib/auth";
import { declarationSchoolYear } from "@/lib/health-declaration";
import {
  formatClassAudience,
  formatClassGenderPolicy,
} from "@/lib/class-audience";
import { createClient } from "@/lib/supabase/server";
import { listFamilyChildrenInCategory } from "@/lib/enrollment/categorySiblings";
import {
  loadFamilyDiscountSettings,
  parseSiblingTiers,
  siblingTiersForCheckout,
} from "@/lib/finance/siblingDiscount";
import type { ProratedClassPrice } from "@/lib/finance/proratedClassPrice";
import { isInterestClass } from "@/lib/classes/interest";
import { isAppointmentClass } from "@/lib/classes/bookingMode";
import { offersTrialLesson, trialLessonAmount } from "@/lib/classes/trialLesson";
import {
  parseSessionPackages,
  sessionPackageLabel,
} from "@/lib/catalog/sessionPackages";
import type { PublicClass, PublicClassSession, PublicClassSlot } from "@/types";
import { Badge } from "@/components/ui/Badge";
import { formatCurrency } from "@/utils/format";
import {
  ClassEnrollmentActions,
  GuestEnrollmentActions,
  NonParentEnrollmentNotice,
} from "./ClassEnrollmentActions";
import { ClassFinePrint } from "./ClassFinePrint";
import {
  ClassLateRegistrationBanner,
  ClassPriceAmount,
  ClassPriceNote,
  classPriceLabel,
} from "./ClassPrice";

interface ClassEnrollmentPanelProps {
  cls: PublicClass;
  soldOut: boolean;
  proration: ProratedClassPrice;
  slots?: PublicClassSlot[];
  sessions?: PublicClassSession[];
}

export function ClassEnrollmentPanelFallback() {
  return (
    <aside className="lg:sticky lg:top-24 lg:self-start">
      <div className="rounded-3xl border border-ink-100 bg-white p-5 shadow-card sm:p-6">
        <div className="h-4 w-28 animate-pulse rounded bg-ink-100" />
        <div className="mt-3 h-8 w-40 animate-pulse rounded bg-ink-100" />
        <div className="mt-6 h-12 w-full animate-pulse rounded-2xl bg-ink-100" />
      </div>
    </aside>
  );
}

export async function ClassEnrollmentPanel({
  cls,
  soldOut,
  proration,
  slots = [],
  sessions = [],
}: ClassEnrollmentPanelProps) {
  await connection();
  const interestOnly = isInterestClass(cls);
  const appointment = isAppointmentClass(cls);
  const sessionPackages = parseSessionPackages(cls.session_packages);
  const registrationClosed = soldOut || (!interestOnly && proration.hasEnded);
  const profile = await getSessionProfile();

  const supabase = await createClient();
  const [{ data: tiersJson }, familyDiscount] = await Promise.all([
    supabase.rpc("class_sibling_discount_tiers", {
      p_class_id: cls.id,
    }),
    loadFamilyDiscountSettings(supabase),
  ]);
  const siblingTiers = siblingTiersForCheckout(
    cls.category,
    parseSiblingTiers(tiersJson),
    familyDiscount.classCategories
  );

  let enrollmentContent = (
    <GuestEnrollmentActions
      classId={cls.id}
      soldOut={soldOut}
      ended={!interestOnly && proration.hasEnded}
      interestOnly={interestOnly}
    />
  );

  if (profile) {
    if (profile.role !== "parent") {
      enrollmentContent = (
        <NonParentEnrollmentNotice homeHref={homeForRole(profile.role)} />
      );
    } else {
      const healthYear = declarationSchoolYear();
      const reads = await createSessionReadClient();
      const [
        { data: children, error: childrenError },
        { data: enrollments },
        { data: waitlist },
        categorySiblingIds,
        { data: declarations },
      ] = await Promise.all([
          reads
            .from("children")
            .select(
              "id, full_name, birth_date, gender, school_grade, grade_school_year, relationship"
            )
            .eq("parent_id", profile.id)
            .order("created_at"),
          reads
            .from("enrollments")
            .select(
              "id, child_id, status, payment_status, is_trial, children(full_name), class_sessions(session_date, start_time, end_time), payments(payment_method, status)"
            )
            .eq("class_id", cls.id)
            .eq("parent_id", profile.id)
            .neq("status", "cancelled"),
          reads
            .from("waitlist")
            .select("id, child_id, status, children(full_name)")
            .eq("class_id", cls.id)
            .eq("parent_id", profile.id)
            .neq("status", "cancelled"),
          listFamilyChildrenInCategory(
            reads,
            profile.id,
            cls.id,
            cls.category
          ),
          reads
            .from("health_declarations")
            .select("child_id")
            .eq("parent_id", profile.id)
            .eq("school_year", healthYear),
        ]);
      if (childrenError) {
        console.error("ClassEnrollmentPanel children", childrenError.message);
      }

      const declaredIds = new Set(
        (declarations ?? []).map((row) => row.child_id)
      );

      enrollmentContent = (
        <ClassEnrollmentActions
          classId={cls.id}
          classTitle={cls.title}
          classPrice={proration.unitPrice}
          proration={proration}
          billingMonths={cls.billing_months}
          ageMin={cls.age_min}
          ageMax={cls.age_max}
          audienceType={cls.audience_type}
          gradeMin={cls.grade_min}
          gradeMax={cls.grade_max}
          soldOut={soldOut}
          ended={!interestOnly && proration.hasEnded}
          availableSpots={cls.available}
          interestOnly={interestOnly}
          parent={{
            fullName: profile.full_name,
            birthDate: profile.birth_date,
            gender: profile.gender,
          }}
          kids={(children ?? []).map((child) => ({
            ...child,
            hasHealthDeclaration: declaredIds.has(child.id),
          }))}
          enrollments={enrollments ?? []}
          waitlist={waitlist ?? []}
          siblingTiers={siblingTiers}
          categorySiblingIds={categorySiblingIds}
          pickOneSlot={cls.pick_one_slot}
          bookingMode={cls.booking_mode}
          slots={slots}
          sessions={sessions}
          classGenderPolicy={cls.gender_policy}
          trialLessonPrice={
            offersTrialLesson(cls) ? trialLessonAmount(cls) : null
          }
          sessionPackages={parseSessionPackages(cls.session_packages)}
        />
      );
    }
  }

  return (
    <aside className="lg:sticky lg:top-24 lg:self-start">
      <div className="rounded-3xl border border-ink-100 bg-white p-5 shadow-card sm:p-6">
        <p className="text-sm text-ink-500">
          {classPriceLabel(proration, cls.billing_months, interestOnly, appointment)}
        </p>
        <div className="mt-1">
          <ClassPriceAmount
            proration={proration}
            soldOut={registrationClosed}
            size="panel"
            billingMonths={cls.billing_months}
            interestOnly={interestOnly}
            appointment={appointment}
          />
        </div>
        <div className="mt-1">
          <ClassPriceNote
            proration={proration}
            billingMonths={cls.billing_months}
            interestOnly={interestOnly}
            appointment={appointment}
          />
          {sessionPackages.length > 1 && (
            <ul className="mt-2 space-y-1 text-sm text-ink-600">
              {sessionPackages.map((pack) => (
                <li key={pack.sessions} className="flex justify-between gap-3">
                  <span>{sessionPackageLabel(pack.sessions)}</span>
                  <span className="tabular-nums font-semibold text-ink-900">
                    {formatCurrency(pack.price)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <ClassFinePrint text={cls.fine_print} className="mt-2" />
        {!interestOnly && (proration.isLate || proration.hasEnded) && (
          <div className="mt-3">
            <ClassLateRegistrationBanner proration={proration} />
          </div>
        )}

        {soldOut && (
          <div className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {appointment
              ? "אין תורים פנויים כרגע."
              : "החוג מלא. אפשר להצטרף לרשימת המתנה."}
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {cls.category && <Badge tone="brand">{cls.category}</Badge>}
          {cls.level && <Badge tone="info">רמה: {cls.level}</Badge>}
          <Badge tone="neutral">
            {slots.length > 1 &&
            new Set(slots.map((slot) => slot.gender_policy)).size > 1
              ? "מגדר לפי מועד"
              : formatClassGenderPolicy(
                  slots[0]?.gender_policy ?? cls.gender_policy
                )}
          </Badge>
          {cls.audience_type === "grade" && (
            <Badge tone="neutral">{formatClassAudience(cls)}</Badge>
          )}
          {appointment && <Badge tone="info">טיפול לפי תור</Badge>}
          {offersTrialLesson(cls) && (
            <Badge tone="info">שיעור ניסיון {formatCurrency(trialLessonAmount(cls))}</Badge>
          )}
          {interestOnly && <Badge tone="info">הרשמת עניין</Badge>}
          {interestOnly && cls.session_count > 0 && (
            <Badge tone="neutral">{cls.session_count} מפגשים מתוכננים</Badge>
          )}
          {!interestOnly && !appointment && proration.billableCount > 0 && (
            <Badge tone="neutral">
              {proration.isLate
                ? `${proration.remainingCount} מתוך ${proration.billableCount} מפגשים`
                : `${proration.billableCount} מפגשים`}
            </Badge>
          )}
        </div>

        {enrollmentContent}
      </div>
    </aside>
  );
}
