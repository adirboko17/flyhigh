"use server";

import { revalidatePath } from "next/cache";
import { getSessionProfile } from "@/lib/auth";
import { revalidatePublicCatalog } from "@/lib/catalog/revalidate";
import { PAYMENT_METHOD, isInvoiceRefundMethod } from "@/lib/constants";
import { subjectLabel } from "@/lib/finance/subject";
import {
  createStandaloneDocument,
  isCardcomConfigured,
  refundCardcomByToken,
  refundCardcomTransaction,
} from "@/lib/integrations/cardcom";
import { loadCustomer } from "@/lib/payments/cardcomCheckout";
import { allocateRefundPortions } from "@/lib/payments/sharedCardCharge";
import {
  grantCustomerBalance,
  grantedAmountsByPayment,
  roundMoney,
} from "@/lib/payments/checkoutBalance";
import { createAdminClient } from "@/lib/supabase/admin";

export type RefundActionResult =
  | { success: true; warning?: string }
  | { success: false; error: string };

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function parseAmount(value: number | string) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return round2(n);
}

function cardcomDealLocked(message: string) {
  return message.includes("בוטל") || message.includes("כבר זוכת");
}

const CARD_DEAL_SELECT =
  "id, amount, status, parent_id, payment_method, receipt_description, external_reference, checkout_id, created_at, payment_checkouts(transaction_id), payment_refunds(amount), payment_receipts(amount), enrollments(type, children(full_name), classes(title), programs(title), pool_passes(title), private_lessons(title))";

type CardDealPayment = {
  id: string;
  amount: number;
  status: string;
  parent_id: string;
  receipt_description: string | null;
  external_reference: string | null;
  checkout_id: string | null;
  created_at: string;
  payment_checkouts: { transaction_id: string | null } | null;
  payment_refunds: { amount: number }[] | null;
  payment_receipts: { amount: number }[] | null;
  enrollments: Parameters<typeof subjectLabel>[0];
};

function cardReferenceOf(payment: {
  external_reference: string | null;
  payment_checkouts: { transaction_id: string | null } | null;
}) {
  return (
    payment.external_reference?.trim() ||
    payment.payment_checkouts?.transaction_id?.trim() ||
    null
  );
}

function collectedOf(payment: {
  amount: number;
  status: string;
  payment_receipts: { amount: number }[] | null;
}) {
  const receiptPaid = round2(
    (payment.payment_receipts ?? []).reduce(
      (sum, receipt) => sum + Number(receipt.amount),
      0
    )
  );
  if (receiptPaid > 0) return receiptPaid;
  if (
    payment.status === "paid" ||
    payment.status === "refunded" ||
    payment.status === "partial"
  ) {
    return Number(payment.amount);
  }
  return 0;
}

export async function refundCardcomPayment(input: {
  paymentId: string;
  amount: number | string;
  note?: string | null;
}): Promise<RefundActionResult> {
  const profile = await getSessionProfile();
  if (profile?.role !== "admin") {
    return { success: false, error: "אין לך הרשאה לבצע פעולה זו." };
  }

  const amount = parseAmount(input.amount);
  if (amount === null || amount <= 0) {
    return { success: false, error: "נא להזין סכום זיכוי חיובי." };
  }

  const admin = createAdminClient();
  const { data: payment } = await admin
    .from("payments")
    .select(CARD_DEAL_SELECT)
    .eq("id", input.paymentId)
    .maybeSingle();

  if (!payment) {
    return { success: false, error: "העסקה לא נמצאה." };
  }
  if (payment.payment_method !== "credit_card") {
    return { success: false, error: "ניתן לזכות מכאן רק עסקאות אשראי." };
  }

  const transactionId = cardReferenceOf(payment);
  if (!transactionId) {
    return {
      success: false,
      error: "לעסקה אין מספר סליקה של קארדקום, ולכן אי אפשר לזכות אותה מכאן.",
    };
  }

  let siblingQuery = admin
    .from("payments")
    .select(CARD_DEAL_SELECT)
    .eq("parent_id", payment.parent_id)
    .eq("payment_method", "credit_card");
  siblingQuery = payment.checkout_id
    ? siblingQuery.or(
        `external_reference.eq.${transactionId},checkout_id.eq.${payment.checkout_id}`
      )
    : siblingQuery.eq("external_reference", transactionId);

  const { data: siblingRows } = await siblingQuery;
  const dealPayments = ((siblingRows ?? []) as CardDealPayment[]).filter(
    (row) => cardReferenceOf(row) === transactionId
  );
  const payments =
    dealPayments.length > 0 ? dealPayments : [payment as CardDealPayment];

  const grantedByPayment = await grantedAmountsByPayment(
    payments.map((row) => row.id)
  );
  const parts = payments.map((row) => {
    const refunded = round2(
      (row.payment_refunds ?? []).reduce(
        (sum, refund) => sum + Number(refund.amount),
        0
      )
    );
    const collected = collectedOf(row);
    const granted = grantedByPayment.get(row.id) ?? 0;
    return {
      ...row,
      createdAt: row.created_at,
      refunded,
      remaining: round2(Math.max(0, collected - refunded - granted)),
    };
  });
  const alreadyRefunded = round2(
    parts.reduce((sum, row) => sum + row.refunded, 0)
  );
  const remaining = round2(parts.reduce((sum, row) => sum + row.remaining, 0));
  if (remaining <= 0) {
    return { success: false, error: "העסקה כבר זוכתה במלואה." };
  }
  if (amount > remaining) {
    return {
      success: false,
      error: `לא ניתן לזכות יותר מהיתרה (${remaining.toFixed(2)} ₪).`,
    };
  }

  const portions = allocateRefundPortions(parts, amount, payment.id);
  if (!portions) {
    return {
      success: false,
      error: `לא ניתן לזכות יותר מהיתרה (${remaining.toFixed(2)} ₪).`,
    };
  }

  let refundTransactionId: string | null = null;
  let cardWarning: string | undefined;
  try {
    const result = await refundCardcomTransaction({
      transactionId,
      amount,
    });
    refundTransactionId = result.refundTransactionId;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "הזיכוי בקארדקום נכשל.";
    if (!cardcomDealLocked(message)) {
      return { success: false, error: message };
    }
    try {
      const result = await refundCardcomByToken({
        transactionId,
        amount,
        alreadyRefunded,
        externalUniqTranId: `fh${transactionId}a${Math.round(alreadyRefunded * 100)}b${Math.round(amount * 100)}t${Date.now()}`,
      });
      refundTransactionId = result.refundTransactionId;
      cardWarning =
        "הזיכוי ירד לכרטיס כזיכוי נפרד, כי אי אפשר לזכות שוב את עסקת התשלומים המקורית.";
    } catch (fallbackError) {
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : message;
      if (fallbackMessage.includes("הרשאה")) {
        return {
          success: false,
          error:
            "הסכום לא ירד לכרטיס. עסקת התשלומים כבר זוכתה חלקית, וזיכוי נוסף דורש בקארדקום את ההרשאה «זיכוי כרטיס או אסימון» על מפתח ה-API. אחרי שמפעילים אותה, אותו כפתור יעבוד.",
        };
      }
      return { success: false, error: fallbackMessage };
    }
  }

  const portionPayments = new Map(parts.map((row) => [row.id, row]));
  const product =
    [
      ...new Set(
        portions
          .map((portion) => {
            const row = portionPayments.get(portion.id);
            return (
              row?.receipt_description?.trim() ||
              subjectLabel(row?.enrollments ?? null) ||
              ""
            );
          })
          .filter(Boolean)
      ),
    ].join(" · ") || "זיכוי";
  const note = input.note?.trim() || null;

  let documentNumber: string | null = null;
  let documentUrl: string | null = null;
  let sentToEmail: string | null = null;
  let documentWarning: string | undefined;

  if (!isCardcomConfigured()) {
    documentWarning =
      "הזיכוי לכרטיס עבר, אבל קארדקום אינו מוגדר להפקת חשבונית זיכוי.";
  } else {
    try {
      const customer = await loadCustomer(payment.parent_id);
      const document = await createStandaloneDocument({
        amount,
        description: `זיכוי · ${product}`.slice(0, 250),
        customer,
        paymentMethodLabel: `זיכוי ${PAYMENT_METHOD.credit_card}`,
        asCash: false,
        comment: note,
        documentType: "TaxInvoiceAndReceiptRefund",
      });
      documentNumber = document.documentNumber;
      documentUrl = document.documentUrl;
      sentToEmail = document.sentToEmail;
    } catch (error) {
      documentWarning =
        error instanceof Error
          ? `הזיכוי לכרטיס עבר, אבל הפקת חשבונית הזיכוי נכשלה: ${error.message}`
          : "הזיכוי לכרטיס עבר, אבל הפקת חשבונית הזיכוי נכשלה.";
    }
  }

  const { error } = await admin.from("payment_refunds").insert(
    portions.map((portion) => ({
      payment_id: portion.id,
      parent_id: payment.parent_id,
      amount: portion.amount,
      external_reference: refundTransactionId,
      note,
      created_by: profile.id,
      document_number: documentNumber,
      document_url: documentUrl,
      sent_to_email: sentToEmail,
    }))
  );

  if (error) {
    return {
      success: false,
      error:
        "הזיכוי עבר בקארדקום, אבל רישום הזיכוי במערכת נכשל. בדקו בממשק קארדקום לפני ניסיון נוסף.",
    };
  }

  if (documentNumber || documentUrl) {
    await admin.from("receipts").insert({
      parent_id: payment.parent_id,
      payment_id: portions[0].id,
      receipt_number: documentNumber,
      receipt_url: documentUrl,
      sent_to_email: sentToEmail,
    });
  }

  revalidatePath("/admin/refunds");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/classes");
  revalidatePath("/admin/calendar");
  revalidatePath("/parent/dashboard");
  await revalidatePublicCatalog();
  const warning = [cardWarning, documentWarning].filter(Boolean).join(" ");
  return { success: true, warning: warning || undefined };
}

async function clearPendingRefund(
  pendingRefundId: string | null | undefined,
  paymentId: string
) {
  if (!pendingRefundId) return;
  const admin = createAdminClient();
  await admin
    .from("pending_refunds")
    .delete()
    .eq("id", pendingRefundId)
    .eq("payment_id", paymentId);
}

/** מוציא זיכוי מזיכוי בהמתנה — אשראי בקארדקום, אחרת חשבונית זיכוי בלבד. */
export async function issuePaymentRefund(input: {
  paymentId: string;
  amount: number | string;
  note?: string | null;
  pendingRefundId?: string | null;
}): Promise<RefundActionResult> {
  const profile = await getSessionProfile();
  if (profile?.role !== "admin") {
    return { success: false, error: "אין לך הרשאה לבצע פעולה זו." };
  }

  const admin = createAdminClient();
  const { data: payment } = await admin
    .from("payments")
    .select(
      "id, amount, status, parent_id, payment_method, receipt_description, external_reference, checkout_id, payment_checkouts(transaction_id)"
    )
    .eq("id", input.paymentId)
    .maybeSingle();

  if (!payment) {
    return { success: false, error: "העסקה לא נמצאה." };
  }

  const transactionId =
    payment.external_reference?.trim() ||
    payment.payment_checkouts?.transaction_id?.trim() ||
    null;

  if (payment.payment_method === "credit_card" && transactionId) {
    const result = await refundCardcomPayment({
      paymentId: input.paymentId,
      amount: input.amount,
      note: input.note,
    });
    if (result.success) {
      await clearPendingRefund(input.pendingRefundId, payment.id);
    }
    return result;
  }

  const result = await issueOfficeCreditInvoice({
    paymentId: payment.id,
    amount: input.amount,
    note: input.note,
  });
  if (result.success) {
    await clearPendingRefund(input.pendingRefundId, payment.id);
  }
  return result;
}

/**
 * מפיק חשבונית זיכוי (מס-קבלה) בלי החזר לכרטיס — כמו בעמוד הזיכויים
 * לתשלום מזומן / העברה / פייבוקס.
 */
export async function issueOfficeCreditInvoice(input: {
  paymentId: string;
  amount: number | string;
  note?: string | null;
}): Promise<RefundActionResult> {
  const profile = await getSessionProfile();
  if (profile?.role !== "admin") {
    return { success: false, error: "אין לך הרשאה לבצע פעולה זו." };
  }

  const amount = parseAmount(input.amount);
  if (amount === null || amount <= 0) {
    return { success: false, error: "נא להזין סכום זיכוי חיובי." };
  }

  const admin = createAdminClient();
  const { data: payment } = await admin
    .from("payments")
    .select(
      "id, amount, parent_id, payment_method, receipt_description, enrollments(type, children(full_name), classes(title), programs(title), pool_passes(title), private_lessons(title)), payment_receipts(amount), receipts(receipt_number), payment_refunds(amount)"
    )
    .eq("id", input.paymentId)
    .maybeSingle();

  if (!payment) {
    return { success: false, error: "העסקה לא נמצאה." };
  }

  if (!isInvoiceRefundMethod(payment.payment_method)) {
    return {
      success: false,
      error: "לחיוב הזה לא הופקה חשבונית מס-קבלה, ולכן אי אפשר להוציא חשבונית זיכוי.",
    };
  }

  const alreadyRefunded = round2(
    (payment.payment_refunds ?? []).reduce(
      (sum, refund) => sum + Number(refund.amount),
      0
    )
  );
  const receiptPaid = round2(
    (payment.payment_receipts ?? []).reduce(
      (sum, receipt) => sum + Number(receipt.amount),
      0
    )
  );
  const hasIssuedInvoice = (payment.receipts ?? []).some((doc) =>
    Boolean(doc.receipt_number?.trim())
  );
  const invoiced =
    receiptPaid > 0
      ? receiptPaid
      : hasIssuedInvoice
        ? Number(payment.amount)
        : 0;
  if (invoiced <= 0) {
    return {
      success: false,
      error: "לחיוב הזה לא הופקה חשבונית מס-קבלה, ולכן אי אפשר להוציא חשבונית זיכוי.",
    };
  }
  const granted = (await grantedAmountsByPayment([payment.id])).get(payment.id) ?? 0;
  const remaining = round2(Math.max(0, invoiced - alreadyRefunded - granted));
  if (remaining <= 0) {
    return { success: false, error: "העסקה כבר זוכתה במלואה." };
  }
  if (amount > remaining) {
    return {
      success: false,
      error: `לא ניתן לזכות יותר מהיתרה (${remaining.toFixed(2)} ₪).`,
    };
  }

  if (!isCardcomConfigured()) {
    return {
      success: false,
      error: "קארדקום אינו מוגדר — לא ניתן להפיק חשבונית זיכוי.",
    };
  }

  const product =
    payment.receipt_description?.trim() ||
    subjectLabel(payment.enrollments) ||
    "זיכוי";
  const note = input.note?.trim() || null;
  const methodLabel =
    (payment.payment_method && PAYMENT_METHOD[payment.payment_method]) ||
    "תשלום";

  let documentNumber: string | null = null;
  let documentUrl: string | null = null;
  let sentToEmail: string | null = null;

  try {
    const customer = await loadCustomer(payment.parent_id);
    const document = await createStandaloneDocument({
      amount,
      description: `זיכוי · ${product}`.slice(0, 250),
      customer,
      paymentMethodLabel: `זיכוי ${methodLabel}`,
      asCash: payment.payment_method === "cash",
      comment: note,
      documentType: "TaxInvoiceAndReceiptRefund",
    });
    documentNumber = document.documentNumber;
    documentUrl = document.documentUrl;
    sentToEmail = document.sentToEmail;
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "הפקת חשבונית הזיכוי נכשלה.",
    };
  }

  const { error } = await admin.from("payment_refunds").insert({
    payment_id: payment.id,
    parent_id: payment.parent_id,
    amount,
    note,
    created_by: profile.id,
    document_number: documentNumber,
    document_url: documentUrl,
    sent_to_email: sentToEmail,
  });

  if (error) {
    return {
      success: false,
      error: documentNumber
        ? `החשבונית הופקה בקארדקום (מס׳ ${documentNumber}) אך רישום הזיכוי נכשל.`
        : "רישום הזיכוי נכשל. נסו שוב.",
    };
  }

  if (documentNumber || documentUrl) {
    await admin.from("receipts").insert({
      parent_id: payment.parent_id,
      payment_id: payment.id,
      receipt_number: documentNumber,
      receipt_url: documentUrl,
      sent_to_email: sentToEmail,
    });
  }

  revalidatePath("/admin/refunds");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/classes");
  revalidatePath("/admin/collections");
  revalidatePath("/parent/dashboard");
  return { success: true };
}

/**
 * מעביר סכום ששולם ליתרה באתר, בלי החזר לכרטיס ובלי חשבונית זיכוי.
 * הלקוח יכול להשתמש ביתרה ברכישה הבאה.
 */
export async function grantPaymentAsCustomerBalance(input: {
  paymentId: string;
  amount: number | string;
  note?: string | null;
  pendingRefundId?: string | null;
}): Promise<RefundActionResult> {
  const profile = await getSessionProfile();
  if (profile?.role !== "admin") {
    return { success: false, error: "אין לך הרשאה לבצע פעולה זו." };
  }

  const amount = parseAmount(input.amount);
  if (amount === null || amount <= 0) {
    return { success: false, error: "נא להזין סכום חיובי." };
  }

  const admin = createAdminClient();
  const { data: payment } = await admin
    .from("payments")
    .select(
      "id, amount, status, parent_id, payment_refunds(amount), payment_receipts(amount)"
    )
    .eq("id", input.paymentId)
    .maybeSingle();

  if (!payment) {
    return { success: false, error: "העסקה לא נמצאה." };
  }

  const alreadyRefunded = round2(
    (payment.payment_refunds ?? []).reduce(
      (sum, refund) => sum + Number(refund.amount),
      0
    )
  );
  const receiptPaid = round2(
    (payment.payment_receipts ?? []).reduce(
      (sum, receipt) => sum + Number(receipt.amount),
      0
    )
  );
  const collected =
    receiptPaid > 0
      ? receiptPaid
      : payment.status === "paid" ||
          payment.status === "refunded" ||
          payment.status === "partial"
        ? Number(payment.amount)
        : 0;
  const granted = (await grantedAmountsByPayment([payment.id])).get(payment.id) ?? 0;
  const remaining = roundMoney(Math.max(0, collected - alreadyRefunded - granted));
  if (remaining <= 0) {
    return { success: false, error: "לא נשאר סכום שאפשר להעביר ליתרה." };
  }
  if (amount > remaining) {
    return {
      success: false,
      error: `לא ניתן להעביר יותר מהיתרה (${remaining.toFixed(2)} ₪).`,
    };
  }

  try {
    await grantCustomerBalance({
      parentId: payment.parent_id,
      amount,
      note: input.note?.trim() || "העברה ליתרה באתר",
      createdBy: profile.id,
      sourcePaymentId: payment.id,
    });
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "העברה ליתרה נכשלה. נסו שוב.",
    };
  }

  await clearPendingRefund(input.pendingRefundId, payment.id);
  revalidatePath("/admin/refunds");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/customers");
  revalidatePath("/parent/dashboard");
  return { success: true };
}

/** מוחק זיכוי בהמתנה בלי להוציא זיכוי. */
export async function dismissPendingRefund(input: {
  pendingRefundId: string;
}): Promise<RefundActionResult> {
  const profile = await getSessionProfile();
  if (profile?.role !== "admin") {
    return { success: false, error: "אין לך הרשאה לבצע פעולה זו." };
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from("pending_refunds")
    .delete()
    .eq("id", input.pendingRefundId);

  if (error) {
    return { success: false, error: "מחיקת הזיכוי בהמתנה נכשלה. נסו שוב." };
  }

  revalidatePath("/admin/refunds");
  return { success: true };
}
