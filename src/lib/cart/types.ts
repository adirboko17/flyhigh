import type { PlanKind } from "@/lib/enrollment/planActions";
import type { ProgramKind } from "@/lib/programs";

export type CartItemKind = "class" | PlanKind;

export type CartItem = {
  id: string;
  kind: CartItemKind;
  productId: string;
  title: string;
  /** סכום משוער לתצוגה — הסכום הקובע מחושב בשרת בקופה. */
  listTotal: number;
  childIds: string[];
  includeSelf: boolean;
  participantNames: string[];
  weeklySlotId?: string | null;
  weeklySlotLabel?: string | null;
  sessionIds?: string[];
  isTrial?: boolean;
  quantity?: number;
  programKind?: ProgramKind | null;
  entriesCount?: number | null;
  /** מספר השיעורים בכרטיסיית שיעור פרטי. */
  lessonsCount?: number | null;
  /** חבילת מפגשים שנבחרה בחוג עם כמה כמויות. */
  sessionPackage?: number | null;
  extraHalfHourPrice?: number | null;
};

export const CART_STORAGE_KEY = "flyhigh-cart-v1";
export const CART_MAX_ITEMS = 20;

export function cartItemKey(item: Pick<
  CartItem,
  | "kind"
  | "productId"
  | "childIds"
  | "includeSelf"
  | "weeklySlotId"
  | "sessionIds"
  | "quantity"
  | "isTrial"
  | "lessonsCount"
  | "entriesCount"
  | "sessionPackage"
>) {
  const children = [...item.childIds].filter(Boolean).sort().join(",");
  const slot = item.weeklySlotId ?? "";
  const sessions = [...(item.sessionIds ?? [])].filter(Boolean).sort().join(",");
  const qty = item.quantity ?? 1;
  const trial = item.isTrial ? "trial" : "";
  const lessons = item.lessonsCount ?? "";
  const entries = item.entriesCount ?? "";
  const sessionPackage = item.sessionPackage ?? "";
  return `${item.kind}:${item.productId}:${slot}:${sessions}:${item.includeSelf ? 1 : 0}:${children}:${qty}:${lessons}:${entries}:${sessionPackage}:${trial}`;
}

export function newCartItemId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `cart-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
