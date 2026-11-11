export type SharedCardCharge = {
  id: string;
  amount: number;
  invoicedAmount: number;
  refundedAmount: number;
  remaining: number;
  balanceGranted: number;
  cardcomReference: string | null;
  createdAt: string;
  occurredAt: string;
  subject: string;
  childName: string | null;
  invoiceNumbers: string[];
  refunds: { createdAt: string }[];
  partCount: number;
};

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function uniqueText(values: (string | null | undefined)[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const text = value?.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

/** חיוב אחד בקארדקום שמכסה כמה פריטים בסל מוצג כשורת זיכוי אחת. */
export function groupSharedCardCharges<T extends SharedCardCharge>(rows: T[]): T[] {
  const groups = new Map<string, T[]>();
  const order: string[] = [];

  for (const row of rows) {
    const reference = row.cardcomReference?.trim();
    const key = reference ? `card:${reference}` : `row:${row.id}`;
    const list = groups.get(key);
    if (list) {
      list.push(row);
    } else {
      groups.set(key, [row]);
      order.push(key);
    }
  }

  return order.map((key) => {
    const parts = groups.get(key) ?? [];
    if (parts.length === 1) return { ...parts[0], partCount: 1 };

    const primary = [...parts].sort((a, b) => b.remaining - a.remaining)[0];
    const refunds = parts
      .flatMap((part) => part.refunds)
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    const occurredAt = parts
      .map((part) => part.occurredAt)
      .sort()[0];

    return {
      ...primary,
      amount: round2(parts.reduce((sum, part) => sum + part.amount, 0)),
      invoicedAmount: round2(
        parts.reduce((sum, part) => sum + part.invoicedAmount, 0)
      ),
      refundedAmount: round2(
        parts.reduce((sum, part) => sum + part.refundedAmount, 0)
      ),
      remaining: round2(parts.reduce((sum, part) => sum + part.remaining, 0)),
      balanceGranted: round2(
        parts.reduce((sum, part) => sum + part.balanceGranted, 0)
      ),
      subject: uniqueText(parts.map((part) => part.subject)).join(" · "),
      childName: uniqueText(parts.map((part) => part.childName)).join(", ") || null,
      invoiceNumbers: uniqueText(parts.flatMap((part) => part.invoiceNumbers)),
      refunds,
      occurredAt,
      partCount: parts.length,
    };
  });
}

/** ממלא קודם את החיוב שממנו ביקשו לזכות, ואז את שאר הפריטים באותה עסקה. */
export function allocateRefundPortions(
  parts: { id: string; remaining: number; createdAt: string }[],
  amount: number,
  preferredId: string
): { id: string; amount: number }[] | null {
  const ordered = [...parts].sort((a, b) => {
    if (a.id === preferredId) return -1;
    if (b.id === preferredId) return 1;
    return a.createdAt.localeCompare(b.createdAt);
  });

  let left = round2(amount);
  const portions: { id: string; amount: number }[] = [];
  for (const part of ordered) {
    if (left <= 0) break;
    const slice = round2(Math.min(part.remaining, left));
    if (slice <= 0) continue;
    portions.push({ id: part.id, amount: slice });
    left = round2(left - slice);
  }

  if (left > 0.009) return null;
  return portions;
}
