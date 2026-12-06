/**
 * מיילים אוטומטיים ללקוחות: שני חיסורים רצופים, וחידוש מנוי חצי שנתי.
 * כל מקרה נרשם ב־customer_notice_emails ונשלח פעם אחת.
 */

import { trailingAbsentDates } from "@/lib/admin/alertRules";
import { CONTACT } from "@/lib/constants";
import { getEmailProvider } from "@/lib/integrations/notifications";
import { addDays, todayInIsrael } from "@/lib/scheduling/monthGrid";
import { createAdminClient } from "@/lib/supabase/admin";

/** חלון נוכחות לבניית רצף ההיעדרויות. */
const ATTENDANCE_LOOKBACK_DAYS = 120;
/** המייל יוצא רק אם ההיעדרות האחרונה ברצף עדיין טרייה. */
const ABSENCE_EMAIL_FRESH_DAYS = 7;
/** כמה ימים לפני סיום המנוי נשלח מייל החידוש. */
const RENEWAL_LEAD_DAYS = 14;
/** עוד כמה ימים אחרי הסיום עדיין שולחים, אם הריצה היומית פספסה. */
const RENEWAL_GRACE_DAYS = 7;
const SEMIANNUAL_MONTHS = 6;
const PAGE_SIZE = 1000;

export type CustomerNoticeKind = "absence" | "membership_renewal";

export type CustomerNoticeRunResult = {
  sent: number;
  skipped: number;
  failed: number;
};

type NoticeDraft = {
  kind: CustomerNoticeKind;
  dedupeKey: string;
  parentId: string;
  to: string;
  subject: string;
  html: string;
};

function one<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function siteUrl() {
  return (
    process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://www.al-ha-gova.co.il"
  ).replace(/\/$/, "");
}

export function membershipPurchaseUrl() {
  return `${siteUrl()}/programs#memberships`;
}

function greeting(name: string | null | undefined) {
  const trimmed = name?.trim();
  return trimmed ? `שלום ${trimmed},` : "שלום,";
}

function emailShell(paragraphs: string[]) {
  const body = paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 16px;font-size:16px;color:#1f2433">${paragraph}</p>`
    )
    .join("");

  return `
  <div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;line-height:1.7;background:#f6f7f9;padding:24px">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px;border:1px solid #e2e8f0">
      <p style="margin:0 0 18px;font-size:13px;font-weight:700;letter-spacing:0.02em;color:#0067a6">על הגובה</p>
      ${body}
    </div>
  </div>`;
}

export function absenceNoticeContent(input: {
  parentName: string | null;
  childName: string | null;
}) {
  const missed = input.childName?.trim()
    ? `שמנו לב שלא ראינו את ${escapeHtml(input.childName.trim())} בשני השיעורים האחרונים, ורצינו לדעת שהכול בסדר.`
    : "שמנו לב שלא ראינו אתכם בשני השיעורים האחרונים, ורצינו לדעת שהכול בסדר.";

  return {
    subject: "מתגעגעים אליכם בבריכה",
    html: emailShell([
      escapeHtml(greeting(input.parentName)),
      missed,
      "אם יש משהו שכדאי לנו לדעת או שנוכל לעזור בו, נשמח שתחזרו אלינו. אם כבר עדכנתם אותנו, אפשר להתעלם מההודעה.",
      "מקווים לראות אתכם שוב בקרוב,<br>מורית שפירא וצוות על הגובה",
    ]),
  };
}

export function membershipRenewalContent(input: { customerName: string | null }) {
  const purchaseUrl = membershipPurchaseUrl();
  const safeUrl = escapeHtml(purchaseUrl);

  return {
    subject: "רוצים להמשיך לשחות איתנו?",
    html: emailShell([
      escapeHtml(greeting(input.customerName)),
      "לפי הרישומים שלנו, המנוי החצי שנתי שלכם לבריכה הסתיים או עומד להסתיים בקרוב.",
      `נשמח שתמשיכו ליהנות מהבריכה גם בתקופה הבאה. לרכישת מנוי חדש באתר:<br><a href="${safeUrl}" style="display:inline-block;margin-top:8px;background:#0067a6;color:#ffffff;text-decoration:none;border-radius:999px;padding:12px 20px;font-weight:700">לרכישת מנוי</a>`,
      `אם כבר חידשתם, תודה רבה ואפשר להתעלם מההודעה. לבדיקת מועד סיום המנוי או לכל שאלה אחרת, אנחנו כאן: <a href="tel:${escapeHtml(CONTACT.phone.replace(/[^\d+]/g, ""))}" style="color:#0067a6">${escapeHtml(CONTACT.phone)}</a> או <a href="mailto:${escapeHtml(CONTACT.email)}" style="color:#0067a6">${escapeHtml(CONTACT.email)}</a>.`,
      "להתראות במים,<br>מורית שפירא וצוות על הגובה",
    ]),
  };
}

type AbsenceBucket = {
  childName: string | null;
  parentName: string | null;
  email: string | null;
  parentId: string | null;
  marks: { date: string; status: string }[];
};

async function loadAbsenceDrafts(classId?: string): Promise<NoticeDraft[]> {
  const admin = createAdminClient();
  const today = todayInIsrael();
  const since = addDays(today, -ATTENDANCE_LOOKBACK_DAYS);
  const freshSince = addDays(today, -ABSENCE_EMAIL_FRESH_DAYS);

  let enrollmentQuery = admin
    .from("enrollments")
    .select("class_id, child_id, parent_id")
    .eq("type", "class")
    .eq("status", "active")
    .not("class_id", "is", null);
  if (classId) enrollmentQuery = enrollmentQuery.eq("class_id", classId);

  const { data: enrollments, error: enrollmentError } = await enrollmentQuery.limit(2000);
  if (enrollmentError) throw new Error(enrollmentError.message);

  const activeClass = new Set<string>();
  for (const row of enrollments ?? []) {
    if (!row.class_id) continue;
    activeClass.add(
      row.child_id
        ? `${row.class_id}:c:${row.child_id}`
        : `${row.class_id}:p:${row.parent_id}`
    );
  }

  const buckets = new Map<string, AbsenceBucket>();
  for (let from = 0; ; from += PAGE_SIZE) {
    let attendanceQuery = admin
      .from("attendance")
      .select(
        "class_id, date, status, child_id, parent_id, children(full_name), profiles(full_name, email)"
      )
      .gte("date", since)
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (classId) attendanceQuery = attendanceQuery.eq("class_id", classId);

    const { data, error } = await attendanceQuery;
    if (error) throw new Error(error.message);
    const batch = data ?? [];

    for (const row of batch) {
      if (!row.class_id || !row.date || !row.status) continue;
      const personKey = row.child_id
        ? `${row.class_id}:c:${row.child_id}`
        : row.parent_id
          ? `${row.class_id}:p:${row.parent_id}`
          : null;
      if (!personKey) continue;

      const child = one(row.children);
      const parent = one(row.profiles);
      const bucket = buckets.get(personKey) ?? {
        childName: child?.full_name ?? null,
        parentName: parent?.full_name ?? null,
        email: parent?.email ?? null,
        parentId: row.parent_id,
        marks: [],
      };
      if (child?.full_name) bucket.childName = child.full_name;
      if (parent?.full_name) bucket.parentName = parent.full_name;
      if (parent?.email) bucket.email = parent.email;
      if (row.parent_id) bucket.parentId = row.parent_id;
      bucket.marks.push({ date: row.date, status: row.status });
      buckets.set(personKey, bucket);
    }

    if (batch.length < PAGE_SIZE) break;
  }

  const drafts: NoticeDraft[] = [];
  for (const [personKey, bucket] of buckets) {
    if (!activeClass.has(personKey) || !bucket.parentId) continue;
    const streak = trailingAbsentDates(bucket.marks);
    if (streak.length < 2) continue;
    const latest = streak[streak.length - 1];
    const started = streak[0];
    if (!latest || !started || latest < freshSince) continue;

    const email = bucket.email?.trim().toLowerCase() ?? "";
    if (!isEmail(email)) continue;

    const content = absenceNoticeContent({
      parentName: bucket.parentName,
      childName: bucket.childName,
    });
    drafts.push({
      kind: "absence",
      dedupeKey: `absence:${personKey}:${started}`,
      parentId: bucket.parentId,
      to: email,
      subject: content.subject,
      html: content.html,
    });
  }

  return drafts;
}

async function loadMembershipDrafts(): Promise<NoticeDraft[]> {
  const admin = createAdminClient();
  const today = todayInIsrael();
  const earliest = addDays(today, -RENEWAL_GRACE_DAYS);
  const latest = addDays(today, RENEWAL_LEAD_DAYS);

  const { data, error } = await admin
    .from("enrollments")
    .select(
      "id, ends_on, parent_id, child_id, profiles(full_name, email), programs(kind, duration_months)"
    )
    .eq("type", "program")
    .eq("status", "active")
    .not("ends_on", "is", null)
    .gte("ends_on", earliest);

  if (error) throw new Error(error.message);

  const semiannual = (data ?? []).filter((row) => {
    const program = one(row.programs);
    return (
      program?.kind === "membership" &&
      program.duration_months === SEMIANNUAL_MONTHS &&
      Boolean(row.ends_on)
    );
  });

  const due = semiannual.filter((row) => row.ends_on && row.ends_on <= latest);
  const drafts: NoticeDraft[] = [];
  const seen = new Set<string>();

  for (const row of due) {
    if (!row.ends_on) continue;
    const renewed = semiannual.some(
      (other) =>
        other.id !== row.id &&
        other.parent_id === row.parent_id &&
        (other.child_id ?? null) === (row.child_id ?? null) &&
        Boolean(other.ends_on && other.ends_on > row.ends_on)
    );
    if (renewed) continue;

    const parent = one(row.profiles);
    const email = parent?.email?.trim().toLowerCase() ?? "";
    if (!isEmail(email)) continue;

    const dedupeKey = `membership:${row.parent_id}:${row.ends_on}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const content = membershipRenewalContent({
      customerName: parent?.full_name ?? null,
    });
    drafts.push({
      kind: "membership_renewal",
      dedupeKey,
      parentId: row.parent_id,
      to: email,
      subject: content.subject,
      html: content.html,
    });
  }

  return drafts;
}

async function alreadySent(keys: string[]) {
  if (keys.length === 0) return new Set<string>();
  const admin = createAdminClient();
  const sent = new Set<string>();

  for (let index = 0; index < keys.length; index += 100) {
    const chunk = keys.slice(index, index + 100);
    const { data, error } = await admin
      .from("customer_notice_emails")
      .select("dedupe_key")
      .in("dedupe_key", chunk);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) sent.add(row.dedupe_key);
  }

  return sent;
}

async function rememberSent(notice: NoticeDraft) {
  const admin = createAdminClient();
  const { error } = await admin.from("customer_notice_emails").insert({
    kind: notice.kind,
    dedupe_key: notice.dedupeKey,
    parent_id: notice.parentId,
    to_email: notice.to,
    subject: notice.subject,
  });

  if (error && error.code !== "23505") {
    console.error("[customer-notices] log failed", {
      kind: notice.kind,
      code: error.code,
    });
  }
}

export async function sendDueCustomerNotices(options?: {
  classId?: string;
  kinds?: CustomerNoticeKind[];
}): Promise<CustomerNoticeRunResult> {
  const kinds = options?.kinds ?? ["absence", "membership_renewal"];
  const drafts: NoticeDraft[] = [];

  if (kinds.includes("absence")) {
    drafts.push(...(await loadAbsenceDrafts(options?.classId)));
  }
  if (kinds.includes("membership_renewal") && !options?.classId) {
    drafts.push(...(await loadMembershipDrafts()));
  }

  const sentKeys = await alreadySent(drafts.map((draft) => draft.dedupeKey));
  const pending = drafts.filter((draft) => !sentKeys.has(draft.dedupeKey));
  const provider = getEmailProvider();
  const result: CustomerNoticeRunResult = {
    sent: 0,
    skipped: drafts.length - pending.length,
    failed: 0,
  };

  for (const notice of pending) {
    try {
      const sent = await provider.send({
        to: notice.to,
        subject: notice.subject,
        html: notice.html,
        replyTo: CONTACT.email,
      });
      if (!sent.success) {
        result.failed += 1;
        console.error("[customer-notices] send failed", { kind: notice.kind });
        continue;
      }
      await rememberSent(notice);
      result.sent += 1;
    } catch (error) {
      result.failed += 1;
      console.error("[customer-notices]", error);
    }
  }

  return result;
}
