"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Field, Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { StatCard } from "@/components/ui/StatCard";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { PAYMENT_METHOD, PAYMENT_STATUS } from "@/lib/constants";
import {
  dismissPendingRefund,
  grantPaymentAsCustomerBalance,
  issueOfficeCreditInvoice,
  issuePaymentRefund,
  refundCardcomPayment,
} from "@/lib/payments/refundActions";
import {
  loadRefundRemovalOptions,
  removeRefundedEnrollments,
  type RefundRemovalOption,
} from "@/lib/payments/refundRemoval";
import type { Enums } from "@/types/database.types";
import { formatCurrency, formatDate } from "@/utils/format";

export type RefundLine = {
  id: string;
  amount: number;
  createdAt: string;
  note: string | null;
  documentNumber: string | null;
  documentUrl: string | null;
  sentToEmail: string | null;
};

export type PendingRefund = {
  id: string;
  paymentId: string;
  amount: number;
  note: string | null;
  createdAt: string;
  parentName: string;
  phone: string | null;
  email: string | null;
  subject: string;
  childName: string | null;
  paymentMethod: Enums<"payment_method"> | null;
  paymentAmount: number;
  remaining: number;
  balanceGranted: number;
  cardcomReference: string | null;
};

export type RefundTransaction = {
  id: string;
  amount: number;
  invoicedAmount: number;
  refundedAmount: number;
  remaining: number;
  status: Enums<"payment_status">;
  paidAt: string | null;
  createdAt: string;
  paymentMethod: Enums<"payment_method"> | null;
  cardcomReference: string | null;
  invoiceNumbers: string[];
  parentName: string;
  phone: string | null;
  email: string | null;
  subject: string;
  childName: string | null;
  refunds: RefundLine[];
  balanceGranted: number;
  occurredAt: string;
  /** כמה חיובים בסל יושבים על אותה עסקת אשראי. */
  partCount: number;
};

function normalize(value: string | null) {
  return (value ?? "").toLowerCase().trim().replace(/[\s\-()]/g, "");
}

function refundBadge(transaction: RefundTransaction): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  if (transaction.remaining <= 0) {
    return { label: "זוכה במלואו", tone: "neutral" };
  }
  if (transaction.refundedAmount > 0) {
    return { label: "זוכה חלקית", tone: "warning" };
  }
  return { label: PAYMENT_STATUS.paid.label, tone: "success" };
}

interface RefundsListProps {
  transactions: RefundTransaction[];
  pendingRefunds: PendingRefund[];
  monthTitle: string;
}

export function RefundsList({
  transactions,
  pendingRefunds,
  monthTitle,
}: RefundsListProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<RefundTransaction | null>(null);
  const [activePending, setActivePending] = useState<PendingRefund | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removal, setRemoval] = useState<RefundRemovalOption[] | null>(null);

  async function offerRemoval(paymentId: string) {
    const options = await loadRefundRemovalOptions(paymentId);
    if (options.length > 0) setRemoval(options);
  }

  const visible = useMemo(() => {
    const q = normalize(query);
    if (!q) return transactions;
    return transactions.filter(
      (row) =>
        normalize(row.parentName).includes(q) ||
        normalize(row.phone).includes(q) ||
        normalize(row.email).includes(q) ||
        normalize(row.childName).includes(q) ||
        normalize(row.subject).includes(q) ||
        normalize(
          row.paymentMethod ? PAYMENT_METHOD[row.paymentMethod] : null
        ).includes(q) ||
        row.invoiceNumbers.some((number) => normalize(number).includes(q))
    );
  }, [transactions, query]);

  const totals = useMemo(() => {
    return visible.reduce(
      (acc, row) => ({
        charged: acc.charged + row.amount,
        refunded: acc.refunded + row.refundedAmount,
        remaining: acc.remaining + row.remaining,
      }),
      { charged: 0, refunded: 0, remaining: 0 }
    );
  }, [visible]);

  const current = active
    ? (transactions.find((row) => row.id === active.id) ?? active)
    : null;

  const currentPending = activePending
    ? (pendingRefunds.find((row) => row.id === activePending.id) ?? activePending)
    : null;

  return (
    <div className="space-y-6">
      {pendingRefunds.length > 0 && (
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-100 bg-amber-50/70 px-4 py-4 sm:px-5">
            <div>
              <h2 className="font-display text-lg font-bold text-ink-900">
                זיכויים בהמתנה
              </h2>
              <p className="text-sm text-ink-500">
                לקוחות שהוסרו אחרי תשלום — אפשר להוציא זיכוי או למחוק מהרשימה
              </p>
            </div>
            <Badge tone="warning">{pendingRefunds.length}</Badge>
          </div>
          <ul className="divide-y divide-ink-100">
            {pendingRefunds.map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5 sm:px-5"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-ink-900">{row.parentName}</p>
                  <p className="mt-0.5 truncate text-sm text-ink-500">
                    {row.subject}
                    {row.childName ? ` · ${row.childName}` : ""}
                  </p>
                  {row.note && (
                    <p className="mt-0.5 text-xs text-ink-400">{row.note}</p>
                  )}
                </div>
                <div className="text-end">
                  <p className="font-display text-lg font-bold tabular-nums text-ink-900">
                    {formatCurrency(row.amount)}
                  </p>
                  <p className="text-xs text-ink-400">
                    {row.paymentMethod
                      ? PAYMENT_METHOD[row.paymentMethod]
                      : "תשלום"}
                    {" · "}
                    {formatDate(row.createdAt)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={busyId !== null}
                    onClick={() => {
                      setError(null);
                      setActivePending(row);
                    }}
                  >
                    הוצאת זיכוי
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="border-red-200 text-red-700 hover:bg-red-50"
                    disabled={busyId !== null}
                    onClick={() => {
                      if (
                        !window.confirm(
                          "להסיר את הזיכוי בהמתנה בלי להוציא זיכוי?"
                        )
                      ) {
                        return;
                      }
                      setBusyId(`dismiss:${row.id}`);
                      void dismissPendingRefund({ pendingRefundId: row.id }).then(
                        (result) => {
                          setBusyId(null);
                          if (!result.success) {
                            setError(result.error ?? "המחיקה נכשלה.");
                            return;
                          }
                          router.refresh();
                        }
                      );
                    }}
                  >
                    {busyId === `dismiss:${row.id}` ? "מוחק..." : "הסרה"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          label="חשבוניות מס קבלה"
          value={String(visible.length)}
          icon="🧾"
          tone="brand"
          hint={monthTitle}
        />
        <StatCard
          label="ניתן לזיכוי"
          value={formatCurrency(totals.remaining)}
          icon="↩️"
          tone="amber"
          hint={`${visible.filter((row) => row.remaining > 0).length} עסקאות פתוחות לזיכוי`}
        />
        <StatCard
          label="זוכה"
          value={formatCurrency(totals.refunded)}
          icon="✅"
          tone="aqua"
          hint="סכום שכבר הופקה לו חשבונית זיכוי"
        />
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-ink-100 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <div>
            <h2 className="font-display text-lg font-bold text-ink-900">
              חשבוניות מס קבלה
            </h2>
            <p className="text-sm text-ink-400">
              אשראי, מזומן, העברה בנקאית ופייבוקס — אפשר להוציא חשבונית זיכוי
            </p>
          </div>
          <div className="w-full sm:max-w-sm">
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="חיפוש לפי שם, חשבונית, טלפון או מייל"
              aria-label="חיפוש עסקאות"
            />
          </div>
        </div>

        {error && (
          <p className="border-b border-red-100 bg-red-50 px-5 py-3 text-sm text-red-700">
            {error}
          </p>
        )}

        {visible.length > 0 ? (
          <Table>
            <THead>
              <TR>
                <TH>הורה</TH>
                <TH className="hidden md:table-cell">עבור</TH>
                <TH className="hidden lg:table-cell">אמצעי</TH>
                <TH>סכום</TH>
                <TH className="hidden sm:table-cell">סטטוס</TH>
                <TH className="hidden lg:table-cell">תאריך</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {visible.map((row) => {
                const badge = refundBadge(row);
                return (
                  <TR key={row.id}>
                    <TD>
                      <p className="max-w-[10rem] truncate font-semibold text-ink-900 sm:max-w-none">
                        {row.parentName}
                      </p>
                      <p className="mt-0.5 text-xs text-ink-400" dir="ltr">
                        {row.phone || row.email || "—"}
                      </p>
                      {row.paymentMethod && (
                        <p className="mt-0.5 text-xs text-ink-400 lg:hidden">
                          {PAYMENT_METHOD[row.paymentMethod]}
                        </p>
                      )}
                      {row.partCount > 1 && (
                        <p className="mt-0.5 text-xs text-ink-400 md:hidden">
                          עסקה אחת בכרטיס
                        </p>
                      )}
                    </TD>
                    <TD className="hidden max-w-[16rem] text-ink-600 md:table-cell">
                      <p className="truncate">
                        {row.subject}
                        {row.childName ? ` · ${row.childName}` : ""}
                      </p>
                      {row.partCount > 1 && (
                        <p className="text-xs text-ink-400">עסקה אחת בכרטיס</p>
                      )}
                    </TD>
                    <TD className="hidden whitespace-nowrap text-ink-600 lg:table-cell">
                      {row.paymentMethod
                        ? PAYMENT_METHOD[row.paymentMethod]
                        : "תשלום"}
                    </TD>
                    <TD className="whitespace-nowrap">
                      <p className="font-medium">{formatCurrency(row.amount)}</p>
                      {row.invoiceNumbers.length > 0 && (
                        <p className="text-xs text-ink-400">
                          חשבונית {row.invoiceNumbers.join(", ")}
                        </p>
                      )}
                      {row.refundedAmount > 0 && (
                        <p className="text-xs text-ink-400">
                          זוכה {formatCurrency(row.refundedAmount)}
                          {row.remaining > 0
                            ? ` · נותר ${formatCurrency(row.remaining)}`
                            : ""}
                        </p>
                      )}
                    </TD>
                    <TD className="hidden sm:table-cell">
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </TD>
                    <TD className="hidden whitespace-nowrap text-ink-500 lg:table-cell">
                      {formatDate(row.paidAt ?? row.createdAt)}
                    </TD>
                    <TD className="text-end">
                      <Button
                        type="button"
                        size="sm"
                        variant={row.remaining > 0 ? "primary" : "outline"}
                        disabled={busyId !== null}
                        onClick={() => {
                          setError(null);
                          setActive(row);
                        }}
                      >
                        {row.remaining > 0 ? "זיכוי" : "היסטוריה"}
                      </Button>
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        ) : (
          <EmptyState
            title={
              query
                ? "אין תוצאות לחיפוש"
                : "אין חשבוניות מס קבלה בחודש זה"
            }
            description={
              query
                ? "נסו שם, מספר חשבונית, טלפון, אמצעי תשלום או כתובת מייל."
                : "יופיעו כאן תשלומים שעליהם הופקה חשבונית — אשראי, מזומן, העברה או פייבוקס."
            }
            icon="🧾"
            className="rounded-none border-0 bg-transparent"
          />
        )}
      </Card>

      {current && (
        <RefundDialog
          transaction={current}
          busy={busyId !== null}
          onClose={() => setActive(null)}
          onBusy={setBusyId}
          onError={setError}
          onDone={() => {
            setActive(null);
            router.refresh();
          }}
          onRefunded={offerRemoval}
        />
      )}

      {currentPending && (
        <PendingRefundDialog
          pending={currentPending}
          busy={busyId !== null}
          onClose={() => setActivePending(null)}
          onBusy={setBusyId}
          onError={setError}
          onDone={() => {
            setActivePending(null);
            router.refresh();
          }}
          onRefunded={offerRemoval}
        />
      )}

      {removal && (
        <RefundRemovalDialog
          options={removal}
          busy={busyId !== null}
          onClose={() => setRemoval(null)}
          onBusy={setBusyId}
          onError={setError}
          onDone={() => {
            setRemoval(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

function PendingRefundDialog({
  pending,
  busy,
  onClose,
  onBusy,
  onError,
  onDone,
  onRefunded,
}: {
  pending: PendingRefund;
  busy: boolean;
  onClose: () => void;
  onBusy: (id: string | null) => void;
  onError: (message: string | null) => void;
  onDone: () => void;
  onRefunded: (paymentId: string) => Promise<void>;
}) {
  const suggested = Math.min(pending.amount, pending.remaining);
  const [amount, setAmount] = useState(String(suggested));
  const [note, setNote] = useState(pending.note ?? "");
  const [localError, setLocalError] = useState<string | null>(null);

  async function submit() {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setLocalError("נא להזין סכום זיכוי חיובי.");
      return;
    }
    if (value > pending.remaining) {
      setLocalError(
        `לא ניתן לזכות יותר מהיתרה (${formatCurrency(pending.remaining)}).`
      );
      return;
    }

    setLocalError(null);
    onError(null);
    onBusy(pending.id);
    const result = await issuePaymentRefund({
      paymentId: pending.paymentId,
      amount: value,
      note: note.trim() || null,
      pendingRefundId: pending.id,
    });
    onBusy(null);

    if (!result.success) {
      const message = result.error ?? "הזיכוי נכשל. נסו שוב.";
      setLocalError(message);
      onError(message);
      return;
    }
    if (result.warning) {
      onError(result.warning);
    }
    await onRefunded(pending.paymentId);
    onDone();
  }

  async function grantBalance() {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setLocalError("נא להזין סכום חיובי.");
      return;
    }
    if (value > pending.remaining) {
      setLocalError(
        `לא ניתן להעביר יותר מהיתרה (${formatCurrency(pending.remaining)}).`
      );
      return;
    }

    setLocalError(null);
    onError(null);
    onBusy(pending.id);
    const result = await grantPaymentAsCustomerBalance({
      paymentId: pending.paymentId,
      amount: value,
      note: note.trim() || null,
      pendingRefundId: pending.id,
    });
    onBusy(null);

    if (!result.success) {
      const message = result.error ?? "העברה ליתרה נכשלה. נסו שוב.";
      setLocalError(message);
      onError(message);
      return;
    }
    onDone();
  }

  const methodLabel = pending.paymentMethod
    ? PAYMENT_METHOD[pending.paymentMethod]
    : "תשלום";

  return (
    <Modal
      open
      onClose={onClose}
      title="הוצאת זיכוי בהמתנה"
      description={`${pending.parentName} · ${pending.subject}`}
    >
      <div className="space-y-5">
        {pending.note && (
          <p className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-ink-700">
            {pending.note}
          </p>
        )}
        <div className="grid grid-cols-2 gap-2 rounded-2xl bg-ink-50 p-3 text-center">
          <div>
            <p className="text-xs text-ink-500">שולם</p>
            <p className="font-display text-base font-bold tabular-nums">
              {formatCurrency(pending.paymentAmount)}
            </p>
          </div>
          <div>
            <p className="text-xs text-ink-500">מוצע לזיכוי</p>
            <p className="font-display text-base font-bold tabular-nums text-amber-700">
              {formatCurrency(suggested)}
            </p>
          </div>
        </div>
        <Field
          label="סכום לזיכוי (₪)"
          required
          hint="אפשר להשאיר את הסכום היחסי או להקליד סכום אחר, עד היתרה ששולמה."
        >
          <Input
            type="number"
            min={0.01}
            step="0.01"
            max={pending.remaining}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={busy}
          />
        </Field>
        <Field label="הערה (אופציונלי)">
          <Input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
          />
        </Field>
        <p className="text-xs text-ink-500">
          {pending.cardcomReference
            ? "הזיכוי יוחזר לכרטיס האשראי בקארדקום ותופק חשבונית זיכוי. אפשר במקום זה להעביר את הסכום ליתרה באתר, בלי החזר ובלי חשבונית זיכוי."
            : `תופק חשבונית זיכוי עבור תשלום ב${methodLabel}. ההחזר הכספי עצמו יטופל מול הלקוח. אפשר במקום זה להעביר את הסכום ליתרה באתר.`}
        </p>
        {localError && (
          <p className="text-sm text-red-600" role="alert">
            {localError}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            חזרה
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void grantBalance()}
          >
            {busy ? "מעביר..." : "העברה ליתרה באתר"}
          </Button>
          <Button
            type="button"
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? "מוציא זיכוי..." : "הוצאת זיכוי"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function RefundDialog({
  transaction,
  busy,
  onClose,
  onBusy,
  onError,
  onDone,
  onRefunded,
}: {
  transaction: RefundTransaction;
  busy: boolean;
  onClose: () => void;
  onBusy: (id: string | null) => void;
  onError: (message: string | null) => void;
  onDone: () => void;
  onRefunded: (paymentId: string) => Promise<void>;
}) {
  const canRefund = transaction.remaining > 0;
  const [amount, setAmount] = useState(String(transaction.remaining));
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  async function submit(fullRemaining: boolean) {
    const value = fullRemaining ? transaction.remaining : Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setLocalError("נא להזין סכום זיכוי חיובי.");
      return;
    }
    if (value > transaction.remaining) {
      setLocalError(
        `לא ניתן לזכות יותר מהיתרה (${formatCurrency(transaction.remaining)}).`
      );
      return;
    }

    setLocalError(null);
    onError(null);
    onBusy(transaction.id);
    const result = transaction.cardcomReference
      ? await refundCardcomPayment({
          paymentId: transaction.id,
          amount: value,
          note: note.trim() || null,
        })
      : await issueOfficeCreditInvoice({
          paymentId: transaction.id,
          amount: value,
          note: note.trim() || null,
        });
    onBusy(null);

    if (!result.success) {
      const message = result.error ?? "הזיכוי נכשל. נסו שוב.";
      setLocalError(message);
      onError(message);
      return;
    }
    if (result.warning) {
      onError(result.warning);
    }
    await onRefunded(transaction.id);
    onDone();
  }

  async function grantBalance() {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setLocalError("נא להזין סכום חיובי.");
      return;
    }
    if (value > transaction.remaining) {
      setLocalError(
        `לא ניתן להעביר יותר מהיתרה (${formatCurrency(transaction.remaining)}).`
      );
      return;
    }

    setLocalError(null);
    onError(null);
    onBusy(transaction.id);
    const result = await grantPaymentAsCustomerBalance({
      paymentId: transaction.id,
      amount: value,
      note: note.trim() || null,
    });
    onBusy(null);

    if (!result.success) {
      const message = result.error ?? "העברה ליתרה נכשלה. נסו שוב.";
      setLocalError(message);
      onError(message);
      return;
    }
    onDone();
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={
        canRefund
          ? transaction.cardcomReference
            ? "זיכוי לכרטיס אשראי"
            : "חשבונית זיכוי"
          : "היסטוריית זיכויים"
      }
      description={`${transaction.parentName} · ${transaction.subject}${
        transaction.paymentMethod
          ? ` · ${PAYMENT_METHOD[transaction.paymentMethod]}`
          : ""
      }`}
    >
      <div className="space-y-5">
        <div className="rounded-2xl bg-ink-50 px-4 py-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <span className="text-ink-500">סכום העסקה</span>
            <span className="font-semibold text-ink-900">
              {formatCurrency(transaction.amount)}
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-3">
            <span className="text-ink-500">כבר זוכה</span>
            <span className="font-semibold text-ink-900">
              {formatCurrency(transaction.refundedAmount)}
            </span>
          </div>
          {transaction.balanceGranted > 0 && (
            <div className="mt-1.5 flex items-center justify-between gap-3">
              <span className="text-ink-500">הועבר ליתרה באתר</span>
              <span className="font-semibold text-aqua-800">
                {formatCurrency(transaction.balanceGranted)}
              </span>
            </div>
          )}
          <div className="mt-1.5 flex items-center justify-between gap-3">
            <span className="text-ink-500">יתרה לזיכוי</span>
            <span className="font-display font-bold text-ink-900">
              {formatCurrency(transaction.remaining)}
            </span>
          </div>
          {transaction.partCount > 1 && (
            <p className="mt-2 text-xs leading-5 text-ink-500">
              זה חיוב אחד בכרטיס על {transaction.partCount} פריטים. הזיכוי יורד
              פעם אחת מאותה עסקה.
            </p>
          )}
        </div>

        {canRefund && (
          <div className="rounded-2xl border border-ink-100 px-4 py-3 text-sm">
            <p className="text-xs text-ink-500">
              {transaction.cardcomReference
                ? "חשבונית זיכוי והחזר כספים תישלח לאימייל"
                : "חשבונית הזיכוי תישלח לאימייל"}
            </p>
            {transaction.email ? (
              <p dir="ltr" className="mt-0.5 text-right font-semibold text-ink-900">
                {transaction.email}
              </p>
            ) : (
              <p className="mt-0.5 font-medium text-amber-700">
                אין אימייל בחשבון הלקוח — המסמך יופק בלי שליחה
              </p>
            )}
          </div>
        )}

        {canRefund && (
          <>
            <Field
              label="סכום לזיכוי"
              htmlFor="refund-amount"
              hint={
                transaction.cardcomReference
                ? "ניתן לזכות חלקית או את כל היתרה. הכסף חוזר לכרטיס, ותופק חשבונית זיכוי. אחר כך אפשר לבחור אם להסיר מהחוג או מהרכישה."
                : "ניתן לזכות חלקית או את כל היתרה. תופק חשבונית זיכוי, וההחזר הכספי יטופל מול הלקוח. אחר כך אפשר לבחור אם להסיר מהחוג או מהרכישה."
              }
            >
              <Input
                id="refund-amount"
                type="number"
                min={0.01}
                max={transaction.remaining}
                step="0.01"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                disabled={busy}
              />
            </Field>
            <Field label="הערה (לא חובה)" htmlFor="refund-note">
              <Input
                id="refund-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="למשל: ביטול הרשמה"
                disabled={busy}
              />
            </Field>
          </>
        )}

        {transaction.refunds.length > 0 && (
          <div>
            <p className="mb-2 text-sm font-semibold text-ink-800">
              זיכויים קודמים
            </p>
            <ul className="space-y-2">
              {transaction.refunds.map((refund) => (
                <li
                  key={refund.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-ink-100 px-3 py-2 text-sm"
                >
                  <div>
                    <p className="font-medium text-ink-900">
                      {formatCurrency(refund.amount)}
                    </p>
                    {refund.note && (
                      <p className="text-xs text-ink-400">{refund.note}</p>
                    )}
                    {refund.documentNumber && (
                      <p className="text-xs text-ink-500">
                        חשבונית זיכוי והחזר כספים {refund.documentNumber}
                        {refund.sentToEmail ? ` · נשלח ל־${refund.sentToEmail}` : ""}
                      </p>
                    )}
                    {refund.documentUrl && (
                      <a
                        href={refund.documentUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-xs font-semibold text-brand-600 hover:text-brand-700"
                      >
                        צפייה במסמך
                      </a>
                    )}
                  </div>
                  <p className="whitespace-nowrap text-xs text-ink-400">
                    {formatDate(refund.createdAt)}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}

        {localError && (
          <p className="text-sm font-medium text-red-600">{localError}</p>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            סגירה
          </Button>
          {canRefund && (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void grantBalance()}
              >
                העברה ליתרה באתר
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void submit(false)}
              >
                זיכוי חלקי
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy}
                onClick={() => void submit(true)}
              >
                זיכוי מלא של היתרה
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function RefundRemovalDialog({
  options,
  busy,
  onClose,
  onBusy,
  onError,
  onDone,
}: {
  options: RefundRemovalOption[];
  busy: boolean;
  onClose: () => void;
  onBusy: (id: string | null) => void;
  onError: (message: string | null) => void;
  onDone: () => void;
}) {
  const [selected, setSelected] = useState(() =>
    options.filter((option) => option.onThisCharge).map((option) => option.enrollmentId)
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const allSelected = options.every((option) => selected.includes(option.enrollmentId));

  function toggle(enrollmentId: string) {
    setSelected((current) =>
      current.includes(enrollmentId)
        ? current.filter((id) => id !== enrollmentId)
        : [...current, enrollmentId]
    );
  }

  async function confirm() {
    if (selected.length === 0) {
      setLocalError("סמנו לפחות הרשמה אחת, או השאירו הכול.");
      return;
    }
    setLocalError(null);
    onError(null);
    onBusy("removal");
    const result = await removeRefundedEnrollments(selected);
    onBusy(null);
    if (!result.success) {
      const message = result.error ?? "ההסרה נכשלה. נסו שוב.";
      setLocalError(message);
      onError(message);
      return;
    }
    if (result.warning) onError(result.warning);
    onDone();
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title="להסיר מהחוג או מהרכישה?"
      description="הזיכוי כבר הופק. אפשר להסיר רק את מי שמסומן, או להשאיר את ההרשמה כמו שהיא."
      className="max-w-lg"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-semibold text-ink-800">מה להסיר</p>
          {options.length > 1 && (
            <button
              type="button"
              className="text-sm font-semibold text-brand-700 hover:text-brand-800"
              disabled={busy}
              onClick={() =>
                setSelected(
                  allSelected ? [] : options.map((option) => option.enrollmentId)
                )
              }
            >
              {allSelected ? "ניקוי הסימון" : "סימון הכול"}
            </button>
          )}
        </div>
        <ul className="space-y-2">
          {options.map((option) => {
            const checked = selected.includes(option.enrollmentId);
            return (
              <li key={option.enrollmentId}>
                <label className="flex items-start gap-3 rounded-xl border border-ink-100 px-3 py-2.5 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1 h-4 w-4 accent-brand-600"
                    checked={checked}
                    disabled={busy}
                    onChange={() => toggle(option.enrollmentId)}
                  />
                  <span>
                    <span className="font-semibold text-ink-900">{option.participant}</span>
                    <span className="mt-0.5 block text-ink-500">
                      {option.kindLabel} · {option.title}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        {localError && (
          <p className="text-sm font-medium text-red-600" role="alert">
            {localError}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            להשאיר
          </Button>
          <Button
            type="button"
            variant="danger"
            disabled={busy || selected.length === 0}
            onClick={() => void confirm()}
          >
            {busy ? "מסיר..." : "הסרת המסומנים"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
