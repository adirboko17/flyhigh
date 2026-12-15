import { classSlotPeriodPrice } from "@/lib/finance/classPricing";
import {
  normalizePackageDraft,
  parseQuantityPackages,
  type QuantityPackage,
} from "@/lib/catalog/quantityPackages";

/** חבילת מפגשים במחיר כולל, למשל 12 מפגשים ב-900. */
export type SessionPackage = {
  sessions: number;
  price: number;
};

export function parseSessionPackages(value: unknown): SessionPackage[] {
  return parseQuantityPackages(value).map((pack) => ({
    sessions: pack.quantity,
    price: pack.price,
  }));
}

export function sessionPackageDrafts(packages: SessionPackage[]) {
  return packages.map((pack) => ({
    quantity: String(pack.sessions),
    price: String(pack.price),
  }));
}

/** שורות מלאות לתצוגה מקדימה. שורה ריקה לא מסתירה את השאר. */
export function filledSessionPackages(
  rows: { quantity: string; price: string }[]
): SessionPackage[] {
  const filled = rows.filter(
    (row) => row.quantity.trim() !== "" || row.price.trim() !== ""
  );
  const parsed = packagesFromDrafts(filled);
  return parsed.ok ? parsed.packages : [];
}

export function packagesFromDrafts(
  rows: { quantity: string; price: string }[]
): { ok: true; packages: SessionPackage[] } | { ok: false; error: string } {
  const parsed = normalizePackageDraft(rows);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    packages: parsed.packages.map((pack) => ({
      sessions: pack.quantity,
      price: pack.price,
    })),
  };
}

export function serializeSessionPackages(packages: SessionPackage[]): QuantityPackage[] {
  return packages.map((pack) => ({
    quantity: pack.sessions,
    price: pack.price,
  }));
}

export function chooseSessionPackage(
  packages: SessionPackage[],
  requested: number | null | undefined
): SessionPackage | null {
  if (packages.length === 0) return null;
  if (packages.length === 1 && (requested == null || !Number.isFinite(Number(requested)))) {
    return packages[0];
  }
  const sessions = Math.floor(Number(requested));
  return packages.find((pack) => pack.sessions === sessions) ?? null;
}

/** מחיר החיוב וכמה מפגשים נשמרים על ההרשמה. בלי חבילות נשאר מחיר החוג הקיים. */
export function resolveClassPackagePrice(input: {
  packages: SessionPackage[];
  classPrice: number;
  billingMonths?: number | null;
  slotPrice?: number | null;
  requestedSessions?: number | null;
}): { price: number; includedSessions: number | null } | { error: string } {
  if (input.packages.length === 0) {
    return {
      price: classSlotPeriodPrice(
        input.classPrice,
        input.billingMonths,
        input.slotPrice
      ),
      includedSessions: null,
    };
  }
  const chosen = chooseSessionPackage(input.packages, input.requestedSessions);
  if (!chosen) return { error: "נא לבחור כמות מפגשים." };
  return { price: chosen.price, includedSessions: chosen.sessions };
}

export function sessionPackageLabel(sessions: number) {
  return sessions === 1 ? "מפגש אחד" : `${sessions} מפגשים`;
}

export function leadSessionPackage(packages: SessionPackage[]) {
  return packages.reduce(
    (best, pack) => (pack.price < best.price ? pack : best),
    packages[0]
  );
}

/** הארכה מחבילה קצרה לארוכה יותר. המחיר הוא ההפרש בין שני המחירים שהוגדרו. */
export function extensionOffers(
  currentSessions: number | null | undefined,
  packages: SessionPackage[]
): SessionPackage[] {
  const current = Math.floor(Number(currentSessions));
  if (!Number.isInteger(current) || current < 1) return [];
  const currentPack = packages.find((pack) => pack.sessions === current);
  if (!currentPack) return [];
  return packages
    .filter((pack) => pack.sessions > current)
    .map((pack) => ({
      sessions: pack.sessions,
      price: Math.max(0, Math.round((pack.price - currentPack.price) * 100) / 100),
    }));
}

type DatedSession = {
  id?: string;
  session_date: string;
  start_time?: string | null;
  status: string;
  weekly_slot_id?: string | null;
};

/** מספר המפגש בסדרה, מ־1, בלי מפגשים שבוטלו. */
export function billableSessionIndex(
  sessions: DatedSession[],
  target: {
    id?: string;
    session_date: string;
    start_time?: string | null;
    weekly_slot_id?: string | null;
  }
): number | null {
  const slotId = target.weekly_slot_id ?? null;
  const billable = sessions
    .filter((session) => session.status !== "cancelled")
    .filter((session) => (slotId ? session.weekly_slot_id === slotId : true))
    .sort(
      (a, b) =>
        a.session_date.localeCompare(b.session_date) ||
        (a.start_time ?? "").localeCompare(b.start_time ?? "")
    );
  const index = billable.findIndex((session) => {
    if (target.id && session.id) return session.id === target.id;
    return (
      session.session_date === target.session_date &&
      (session.start_time ?? "") === (target.start_time ?? "")
    );
  });
  return index >= 0 ? index + 1 : null;
}

/** NULL על ההרשמה משאיר את כל המפגשים, כמו חוג בלי חבילות. */
export function enrollmentCoversSession(
  includedSessions: number | null | undefined,
  index: number | null
): boolean {
  if (includedSessions == null) return true;
  if (index == null) return true;
  return index <= includedSessions;
}
