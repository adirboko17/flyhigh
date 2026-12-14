"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/icons/Icon";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Card, CardContent } from "@/components/ui/Card";
import { Field, Input, Select } from "@/components/ui/Input";
import {
  COLLECTION_PAYMENT_METHODS,
  PAYMENT_METHOD,
  isReceiptlessCollectionMethod,
  type CollectionPaymentMethod,
} from "@/lib/constants";
import {
  PURCHASE_GROUP_LABEL,
  PURCHASE_GROUP_ORDER,
  purchaseChargeAmount,
  purchaseOptionLabel,
  type PurchaseProductOption,
} from "@/lib/admin/customerPurchaseCatalog";
import {
  listProductsForCustomerPurchase,
  purchaseProductForCustomer,
} from "@/lib/admin/customerPurchase";
import { createCustomerCharge } from "@/lib/collections/actions";
import {
  createClassOfficeCharge,
  listClassesForPaymentLink,
  listClassScheduleOptions,
  listHeldClassEnrollments,
  type ClassScheduleChoice,
  type HeldClassRegistration,
  type PaymentLinkClass,
} from "@/lib/admin/paymentLinks";
import { InstallmentsField } from "@/components/admin/InstallmentsField";
import { SessionPackagePicker } from "@/components/classes/SessionPackagePicker";
import {
  chooseSessionPackage,
  extensionOffers,
} from "@/lib/catalog/sessionPackages";
import { PaymentLinkResult } from "@/components/admin/PaymentLinkResult";
import { receiptLabelNote, type ReceiptLabelOption } from "@/lib/receipt-labels";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/utils/cn";
import { formatCurrency } from "@/utils/format";

function openCheckoutTab() {
  const tab = window.open("about:blank", "cardcom-checkout");
  if (!tab) return null;
  try {
    tab.document.write(
      `<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>סליקה</title></head><body style="font-family:sans-serif;padding:2rem;text-align:center;color:#334155">פותחים את דף הסליקה...</body></html>`
    );
    tab.document.close();
  } catch {
    // אם אי אפשר לכתוב לכרטיסייה — עדיין ננווט אליה בהמשך.
  }
  return tab;
}

function goToCheckout(url: string, tab: Window | null) {
  if (tab && !tab.closed) {
    tab.location.replace(url);
    return;
  }
  window.location.assign(url);
}

function amountInputValue(price: number) {
  return Number.isInteger(price) ? String(price) : price.toFixed(2);
}

export function CustomerChargeCard({
  customer,
  onPurchased,
}: {
  customer: {
    id: string;
    full_name: string;
    email: string | null;
    phone: string | null;
    receipt_name: string | null;
    children: { id: string; full_name: string }[];
  };
  onPurchased?: () => void;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState("");
  const [chargeNow, setChargeNow] = useState("");
  const [chargeNowEdited, setChargeNowEdited] = useState(false);
  const [method, setMethod] = useState<CollectionPaymentMethod>("credit_card");
  const [description, setDescription] = useState("");
  const [labelId, setLabelId] = useState("");
  const [customText, setCustomText] = useState("");
  const [labels, setLabels] = useState<ReceiptLabelOption[]>([]);
  const [labelsLoading, setLabelsLoading] = useState(true);
  const [products, setProducts] = useState<PurchaseProductOption[]>([]);
  const [classes, setClasses] = useState<PaymentLinkClass[]>([]);
  const [held, setHeld] = useState<HeldClassRegistration[]>([]);
  const [productsLoading, setProductsLoading] = useState(true);
  const [slots, setSlots] = useState<ClassScheduleChoice[]>([]);
  const [sessions, setSessions] = useState<ClassScheduleChoice[]>([]);
  const [slotId, setSlotId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [sessionPackage, setSessionPackage] = useState<number | null>(null);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [productKey, setProductKey] = useState("");
  const [participantId, setParticipantId] = useState("");
  const [peopleCount, setPeopleCount] = useState("1");
  const [suggestedAmount, setSuggestedAmount] = useState("");
  const [autoDescription, setAutoDescription] = useState("");
  const [purchasedTitle, setPurchasedTitle] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingMode, setPendingMode] = useState<"checkout" | "link" | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"card" | "collection" | "link" | null>(null);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [linkAmount, setLinkAmount] = useState(0);
  const [linkBalance, setLinkBalance] = useState(0);
  const [linkSubject, setLinkSubject] = useState<string | null>(null);
  const [chargedExisting, setChargedExisting] = useState(false);
  const [installments, setInstallments] = useState("1");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setAmount("");
    setChargeNow("");
    setChargeNowEdited(false);
    setMethod("credit_card");
    setDescription("");
    setLabelId("");
    setCustomText("");
    setProductKey("");
    setSlotId("");
    setSessionId("");
    setSlots([]);
    setSessions([]);
    setParticipantId("");
    setPeopleCount("1");
    setSuggestedAmount("");
    setAutoDescription("");
    setPurchasedTitle(null);
    setLinkUrl(null);
    setLinkBalance(0);
    setLinkSubject(null);
    setChargedExisting(false);
    setHeld([]);
    setInstallments("1");
    setError(null);
    setDone(null);
    setSaving(false);
    setPendingMode(null);
    setOpen(false);
  }, [customer.id]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    async function load() {
      setLabelsLoading(true);
      setProductsLoading(true);
      const supabase = createClient();
      const [{ data }, productRows, classRows, heldRows] = await Promise.all([
        supabase
          .from("receipt_labels")
          .select("id, label, note")
          .eq("is_active", true)
          .order("sort_order", { ascending: true })
          .order("label", { ascending: true }),
        listProductsForCustomerPurchase().catch(() => []),
        listClassesForPaymentLink().catch(() => []),
        listHeldClassEnrollments(customer.id).catch(() => []),
      ]);
      if (cancelled) return;
      setLabels(data ?? []);
      setProducts(productRows);
      setClasses(classRows);
      setHeld(heldRows);
      setLabelsLoading(false);
      setProductsLoading(false);
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [customer.id, open]);

  const isCard = method === "credit_card";
  const receiptless = isReceiptlessCollectionMethod(method);
  const invoiceName = customer.receipt_name?.trim() || customer.full_name;
  const fieldId = (name: string) => `customer-charge-${customer.id}-${name}`;
  const selectedProduct =
    products.find((option) => option.key === productKey) ?? null;
  const selectedClass =
    classes.find((item) => `class:${item.id}` === productKey) ?? null;
  const enrolledHere = selectedClass
    ? !(selectedClass.forChildren && !participantId) &&
      held.some(
        (row) =>
          row.classId === selectedClass.id &&
          (row.childId ?? "") === participantId
      )
    : false;
  const heldHere = selectedClass
    ? held.find(
        (row) =>
          row.classId === selectedClass.id &&
          (row.childId ?? "") === participantId
      ) ?? null
    : null;
  const extensionChoices = selectedClass
    ? extensionOffers(heldHere?.includedSessions, selectedClass.packages)
    : [];
  const packageChoices = enrolledHere
    ? extensionChoices
    : selectedClass?.packages ?? [];

  useEffect(() => {
    if (!enrolledHere || extensionChoices.length > 0) return;
    setAmount((current) => (current === suggestedAmount ? "" : current));
    setChargeNow((current) => (current === suggestedAmount ? "" : current));
    setSuggestedAmount((current) => (current ? "" : current));
    setDescription((current) =>
      current === autoDescription ? "" : current
    );
    setAutoDescription((current) => (current ? "" : current));
  }, [enrolledHere, suggestedAmount, autoDescription, extensionChoices.length]);

  useEffect(() => {
    if (!selectedClass || (!selectedClass.pickOneSlot && !selectedClass.appointment)) {
      setSlots([]);
      setSessions([]);
      setScheduleLoading(false);
      return;
    }
    let cancelled = false;
    setScheduleLoading(true);
    void listClassScheduleOptions(selectedClass.id)
      .then((schedule) => {
        if (cancelled) return;
        setSlots(schedule.slots);
        setSessions(schedule.sessions);
      })
      .catch(() => {
        if (cancelled) return;
        setSlots([]);
        setSessions([]);
      })
      .finally(() => {
        if (!cancelled) setScheduleLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedClass]);

  function applyProduct(option: PurchaseProductOption | null, people = 1) {
    if (!option) {
      setSuggestedAmount("");
      return;
    }
    const price = purchaseChargeAmount(option, people);
    if (price == null) return;
    const nextAmount = amountInputValue(price);
    const keepCustom = Boolean(amount) && amount !== suggestedAmount;
    if (!keepCustom) {
      setAmount(nextAmount);
      setChargeNow(nextAmount);
      setChargeNowEdited(false);
    }
    setSuggestedAmount(nextAmount);
    setDescription((current) => {
      if (current.trim() && current !== autoDescription) return current;
      return option.title;
    });
    setAutoDescription(option.title);
  }

  function applySuggested(title: string, price: number) {
    const nextAmount = amountInputValue(price);
    const keepCustom = Boolean(amount) && amount !== suggestedAmount;
    if (!keepCustom) {
      setAmount(nextAmount);
      setChargeNow(nextAmount);
      setChargeNowEdited(false);
    }
    setSuggestedAmount(nextAmount);
    setDescription((current) => {
      if (current.trim() && current !== autoDescription) return current;
      return title;
    });
    setAutoDescription(title);
  }

  function chooseProduct(key: string) {
    setProductKey(key);
    setSlotId("");
    setSessionId("");
    setError(null);
    const cls = classes.find((item) => `class:${item.id}` === key);
    if (cls) {
      let nextParticipant = participantId;
      if (cls.forChildren && !customer.children.some((child) => child.id === participantId)) {
        nextParticipant = customer.children.length === 1 ? customer.children[0].id : "";
        setParticipantId(nextParticipant);
      }
      const enrolled = participantIsEnrolled(cls.id, nextParticipant);
      const heldRow = held.find(
        (row) =>
          row.classId === cls.id && (row.childId ?? "") === nextParticipant
      );
      const choices = enrolled
        ? extensionOffers(heldRow?.includedSessions, cls.packages)
        : cls.packages;
      const chosen = choices[0] ?? null;
      setSessionPackage(chosen?.sessions ?? null);
      if (enrolled && !chosen) {
        clearSuggestedCharge();
        return;
      }
      applySuggested(cls.title, chosen?.price ?? cls.price);
      return;
    }
    const option = products.find((item) => item.key === key) ?? null;
    if (!option) {
      if (!amount || amount === suggestedAmount) {
        setAmount("");
        setChargeNow("");
        setChargeNowEdited(false);
      }
      setDescription((current) =>
        current === autoDescription ? "" : current
      );
      setSuggestedAmount("");
      setAutoDescription("");
      return;
    }
    const people = option.pricing === "people" ? option.defaultPeople : 1;
    setPeopleCount(String(people));
    applyProduct(option, people);
  }

  function reset() {
    setAmount("");
    setChargeNow("");
    setChargeNowEdited(false);
    setMethod("credit_card");
    setDescription("");
    setLabelId("");
    setCustomText("");
    setProductKey("");
    setSlotId("");
    setSessionId("");
    setSessionPackage(null);
    setParticipantId("");
    setPeopleCount("1");
    setSuggestedAmount("");
    setAutoDescription("");
    setPurchasedTitle(null);
    setLinkUrl(null);
    setLinkBalance(0);
    setLinkSubject(null);
    setChargedExisting(false);
    setInstallments("1");
    setError(null);
    setDone(null);
  }

  function participantIsEnrolled(classId: string, childId: string) {
    const cls = classes.find((item) => item.id === classId);
    if (cls?.forChildren && !childId) return false;
    return held.some(
      (row) => row.classId === classId && (row.childId ?? "") === childId
    );
  }

  function clearSuggestedCharge() {
    setAmount((current) => (current === suggestedAmount ? "" : current));
    setChargeNow((current) => (current === suggestedAmount ? "" : current));
    setSuggestedAmount("");
    setDescription((current) => (current === autoDescription ? "" : current));
    setAutoDescription("");
  }

  async function submit(mode: "checkout" | "link") {
    if (saving || done) return;

    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setError("נא להזין סכום חיוב חיובי.");
      return;
    }
    const payable = isCard ? Number(chargeNow) : value;
    if (isCard && (!Number.isFinite(payable) || payable <= 0)) {
      setError("נא להזין סכום לחיוב עכשיו.");
      return;
    }
    if (isCard && payable - value > 0.05) {
      setError("אי אפשר לחייב עכשיו יותר מהסכום המלא.");
      return;
    }
    const balance = isCard
      ? Math.round((value - payable) * 100) / 100
      : 0;
    if (
      !selectedProduct &&
      !selectedClass &&
      !description.trim() &&
      !labelId &&
      !customText.trim()
    ) {
      setError("נא לבחור שירות, להזין תיאור, או לבחור שם לקבלה.");
      return;
    }
    if (mode === "link" && !isCard) {
      setError("לינק לתשלום נפתח רק כשאמצעי התשלום הוא אשראי.");
      return;
    }
    if (selectedProduct?.pricing === "people") {
      const people = Math.floor(Number(peopleCount));
      if (purchaseChargeAmount(selectedProduct, people) == null) {
        setError("נא לבחור מספר משתתפים שמופיע במחירון.");
        return;
      }
    }
    if (selectedClass?.pickOneSlot && !enrolledHere && !slotId) {
      setError("נא לבחור מועד לחוג.");
      return;
    }
    if (selectedClass?.appointment && !sessionId) {
      setError("נא לבחור תור.");
      return;
    }
    if (selectedClass?.forChildren && !participantId) {
      setError("בחוג ילדים צריך לבחור את הילד. אי אפשר לרשום את ההורה כמשתתף.");
      return;
    }
    if (
      selectedClass &&
      !selectedClass.appointment &&
      packageChoices.length > 1 &&
      !chooseSessionPackage(packageChoices, sessionPackage)
    ) {
      setError("נא לבחור כמות מפגשים.");
      return;
    }

    const tab = isCard && mode === "checkout" ? openCheckoutTab() : null;
    setSaving(true);
    setPendingMode(mode);
    setError(null);
    const result = selectedClass
      ? await createClassOfficeCharge({
          parentId: customer.id,
          classId: selectedClass.id,
          childId: participantId || null,
          amount: value,
          method,
          weeklySlotId: enrolledHere ? null : slotId || null,
          sessionId: sessionId || null,
          description,
          customText,
          receiptLabelId: labelId || null,
          installments: isCard ? installments : null,
          chargeNow: isCard ? payable : null,
          sessionPackage,
        })
      : selectedProduct
        ? await purchaseProductForCustomer({
            parentId: customer.id,
            kind: selectedProduct.kind,
            planId: selectedProduct.planId,
            childId: participantId || null,
            packageQuantity: selectedProduct.packageQuantity,
            peopleCount:
              selectedProduct.pricing === "people"
                ? Math.floor(Number(peopleCount))
                : null,
            amount: value,
            method,
            receiptLabelId: labelId || null,
            description,
            customText,
            installments: isCard ? installments : null,
            chargeNow: isCard ? payable : null,
          })
        : await createCustomerCharge({
            parentId: customer.id,
            amount: value,
            method,
            receiptLabelId: labelId || null,
            description,
            customText,
            installments: isCard ? installments : null,
            chargeNow: isCard ? payable : null,
          });
    setSaving(false);
    setPendingMode(null);

    if (!result.success || (isCard && !result.checkoutUrl)) {
      try {
        tab?.close();
      } catch {
        // הכרטיסייה אולי כבר נסגרה.
      }
      setError(
        result.success ? "לא הצלחנו ליצור את דף התשלום." : result.error
      );
      return;
    }

    const title = selectedClass?.title ?? selectedProduct?.title ?? null;
    const addedToExisting = Boolean(
      result.success &&
        "existingRegistration" in result &&
        result.existingRegistration
    );
    setChargedExisting(addedToExisting);
    if (title) {
      setPurchasedTitle(title);
      onPurchased?.();
    } else {
      setPurchasedTitle(null);
    }
    if (mode === "link" && result.checkoutUrl) {
      try {
        tab?.close();
      } catch {
        // אין כרטיסייה במצב לינק.
      }
      setLinkUrl(result.checkoutUrl);
      setLinkAmount(payable);
      setLinkBalance(balance);
      setLinkSubject(
        (addedToExisting && description.trim()) ||
          title ||
          description.trim() ||
          "חיוב"
      );
      setDone("link");
    } else if (result.checkoutUrl) {
      goToCheckout(result.checkoutUrl, tab);
      setLinkAmount(payable);
      setLinkBalance(balance);
      setDone("card");
    } else {
      setDone("collection");
    }
    router.refresh();
  }

  const panelId = `customer-charge-${customer.id}`;

  return (
    <Card className="overflow-hidden p-0">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        aria-controls={panelId}
        className="flex w-full items-center gap-3 px-5 py-3.5 text-right hover:bg-ink-50/80"
      >
        <Icon name="wallet" size={18} className="shrink-0 text-ink-500" />
        <span className="min-w-0 flex-1">
          <span className="block font-display text-base font-bold text-ink-900">
            חיוב לקוח
          </span>
          <span className="mt-0.5 block text-xs text-ink-500">
            לינק תשלום לחוג, כרטיסייה, מנוי או כל שירות באתר
          </span>
        </span>
        <Icon
          name="chevron"
          size={18}
          className={cn(
            "shrink-0 text-ink-400 transition-transform",
            open ? "-rotate-90" : "rotate-90"
          )}
        />
      </button>
      {open && (
      <CardContent id={panelId} className="space-y-4 border-t border-ink-100 pt-4">
        {done ? (
          <div className="space-y-4">
            {done === "link" && linkUrl ? (
              <div className="space-y-3">
                {chargedExisting && (
                  <p className="text-sm leading-relaxed text-ink-700">
                    הלינק על ההרשמה הקיימת
                    {purchasedTitle ? ` ב«${purchasedTitle}»` : ""}. לא נפתחה
                    הרשמה חדשה, ואחרי התשלום הסכום נכנס להכנסות החוג.
                  </p>
                )}
                <PaymentLinkResult
                  url={linkUrl}
                  amount={linkAmount}
                  phone={customer.phone}
                  subject={linkSubject}
                  installments={Number(installments)}
                  openBalance={linkBalance}
                />
              </div>
            ) : (
              <p className="text-sm leading-relaxed text-ink-700">
                {chargedExisting
                  ? `החיוב נוסף להרשמה הקיימת${purchasedTitle ? ` ב«${purchasedTitle}»` : ""}. לא נפתחה הרשמה חדשה, והסכום נכנס להכנסות החוג.`
                  : purchasedTitle
                  ? done === "card"
                    ? `«${purchasedTitle}» נרשם על הלקוח. דף הסליקה נפתח — אפשר להזין שם את כרטיס האשראי. אם התשלום לא יושלם, ההרשמה נשארת אצלו כחיוב פתוח.`
                    : `«${purchasedTitle}» נרשם על הלקוח, והחיוב נפתח בעמוד הגבייה.`
                  : done === "card"
                    ? "דף הסליקה של קארדקום נפתח. אפשר להזין שם את כרטיס האשראי של הלקוח. אם התשלום לא יושלם, החיוב נשאר פתוח בעמוד הגבייה."
                    : "החיוב נפתח בעמוד הגבייה. שם רושמים את התקבול או מאשרים את התשלום."}
              </p>
            )}
            {done === "card" && linkBalance > 0.05 && (
              <p className="text-sm leading-relaxed text-ink-700">
                הסליקה היא על {formatCurrency(linkAmount)}. אחרי התשלום יישאר
                חוב של {formatCurrency(linkBalance)} בגבייה.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <ButtonLink href="/admin/collections" size="sm">
                לעמוד הגבייה
              </ButtonLink>
              <Button type="button" variant="outline" size="sm" onClick={reset}>
                חיוב נוסף
              </Button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit(isCard ? "link" : "checkout");
            }}
            className="space-y-4"
          >
            <p className="text-xs text-ink-500">
              {enrolledHere && selectedClass
                ? `${participantId ? customer.children.find((child) => child.id === participantId)?.full_name ?? "המתאמן" : customer.full_name} כבר ב${selectedClass.title}. הסכום ייגבה על ההרשמה הקיימת וייכנס להכנסות החוג, בלי הרשמה נוספת.`
                : "בחרו חוג, כרטיסייה, מנוי או כל שירות באתר, והסכום מתמלא מהמחיר. באשראי אפשר לרשום את הסכום המלא, ולשלוח לינק רק על מה שמשלמים עכשיו."}
            </p>

            <Field
              label="מה קונים"
              htmlFor={fieldId("product")}
              hint={
                enrolledHere
                  ? "אפשר לשנות את הסכום להפרש. ההרשמה לחוג נשארת."
                  : selectedProduct || selectedClass
                  ? "הרכישה נרשמת על הלקוח. הסכום מתמלא מהמחיר, ואפשר לשנות אותו."
                  : "בלי שירות זה חיוב כללי, בלי הרשמה."
              }
            >
              <Select
                id={fieldId("product")}
                value={productKey}
                disabled={saving || productsLoading}
                onChange={(e) => chooseProduct(e.target.value)}
              >
                <option value="">
                  {productsLoading ? "טוען מוצרים..." : "חיוב כללי"}
                </option>
                {classes.length > 0 && (
                  <optgroup label="חוגים">
                    {classes.map((item) => (
                      <option key={item.id} value={`class:${item.id}`}>
                        {item.title} · {formatCurrency(item.price)}
                      </option>
                    ))}
                  </optgroup>
                )}
                {PURCHASE_GROUP_ORDER.map((group) => {
                  const groupOptions = products.filter(
                    (option) => option.group === group
                  );
                  if (groupOptions.length === 0) return null;
                  return (
                    <optgroup key={group} label={PURCHASE_GROUP_LABEL[group]}>
                      {groupOptions.map((option) => (
                        <option key={option.key} value={option.key}>
                          {purchaseOptionLabel(option)}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </Select>
            </Field>

            {(selectedProduct || selectedClass) && (
              <Field label="למי הרכישה" htmlFor={fieldId("participant")}>
                <Select
                  id={fieldId("participant")}
                  value={participantId}
                  disabled={saving}
                  onChange={(e) => {
                    const next = e.target.value;
                    setParticipantId(next);
                    if (!selectedClass) return;
                    const enrolled = participantIsEnrolled(selectedClass.id, next);
                    const heldRow = held.find(
                      (row) =>
                        row.classId === selectedClass.id &&
                        (row.childId ?? "") === next
                    );
                    const choices = enrolled
                      ? extensionOffers(heldRow?.includedSessions, selectedClass.packages)
                      : selectedClass.packages;
                    const chosen = choices[0] ?? null;
                    setSessionPackage(chosen?.sessions ?? null);
                    if (enrolled && !chosen) {
                      clearSuggestedCharge();
                      return;
                    }
                    applySuggested(selectedClass.title, chosen?.price ?? selectedClass.price);
                  }}
                >
                  {selectedClass?.forChildren ? (
                    <option value="" disabled={customer.children.length > 0}>
                      {customer.children.length === 0
                        ? "אין ילד רשום ללקוח"
                        : "בחירת ילד"}
                    </option>
                  ) : (
                    <option value="">{customer.full_name} (הלקוח)</option>
                  )}
                  {customer.children.map((child) => (
                    <option key={child.id} value={child.id}>
                      {child.full_name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}

            {selectedClass && !selectedClass.appointment && packageChoices.length > 1 && (
              <SessionPackagePicker
                packages={packageChoices}
                value={sessionPackage}
                disabled={saving}
                hint={
                  enrolledHere
                    ? "הסכום הוא ההפרש בין המחיר שכבר שולם למחיר החבילה הארוכה."
                    : undefined
                }
                onChange={(sessions) => {
                  setSessionPackage(sessions);
                  const pack = packageChoices.find((item) => item.sessions === sessions);
                  if (pack && selectedClass) {
                    applySuggested(selectedClass.title, pack.price);
                  }
                }}
              />
            )}

            {selectedClass?.pickOneSlot && !enrolledHere && (
              <Field label="מועד" htmlFor={fieldId("slot")} required>
                <Select
                  id={fieldId("slot")}
                  value={slotId}
                  disabled={saving || scheduleLoading}
                  required
                  onChange={(event) => {
                    const next = event.target.value;
                    setSlotId(next);
                    const slot = slots.find((item) => item.id === next);
                    if (
                      slot?.price != null &&
                      selectedClass &&
                      selectedClass.packages.length === 0
                    ) {
                      applySuggested(selectedClass.title, slot.price);
                    }
                  }}
                >
                  <option value="">
                    {scheduleLoading ? "טוען מועדים..." : "בחירת מועד"}
                  </option>
                  {slots.map((slot) => (
                    <option key={slot.id} value={slot.id}>
                      {slot.label}
                      {slot.price != null ? ` · ${formatCurrency(slot.price)}` : ""}
                    </option>
                  ))}
                </Select>
              </Field>
            )}

            {selectedClass?.appointment && (
              <Field label="תור" htmlFor={fieldId("session")} required>
                <Select
                  id={fieldId("session")}
                  value={sessionId}
                  disabled={saving || scheduleLoading}
                  required
                  onChange={(event) => setSessionId(event.target.value)}
                >
                  <option value="">
                    {scheduleLoading ? "טוען תורים..." : "בחירת תור"}
                  </option>
                  {sessions.map((session) => (
                    <option key={session.id} value={session.id}>
                      {session.label}
                    </option>
                  ))}
                </Select>
              </Field>
            )}

            {selectedProduct?.pricing === "people" && (
              <Field
                label="מספר משתתפים"
                htmlFor={fieldId("people")}
                hint="הסכום מתעדכן לפי המחירון. אפשר עדיין לשנות אותו ידנית."
                required
              >
                <Input
                  id={fieldId("people")}
                  type="number"
                  min={1}
                  max={selectedProduct.maxPeople}
                  step={1}
                  value={peopleCount}
                  disabled={saving}
                  required
                  onChange={(e) => {
                    const next = e.target.value;
                    setPeopleCount(next);
                    applyProduct(selectedProduct, Math.floor(Number(next)));
                  }}
                />
              </Field>
            )}

            <Field
              label={isCard ? "סכום מלא (₪)" : "סכום לחיוב (₪)"}
              htmlFor={fieldId("amount")}
              hint={
                enrolledHere
                  ? "אפשר לרשום את ההפרש, לא את מחיר החוג המלא."
                  : isCard
                    ? (selectedProduct || selectedClass) && suggestedAmount
                      ? `מחיר המוצר: ${suggestedAmount} ₪. זה הסכום שנרשם בגבייה.`
                      : "זה הסכום שנרשם בגבייה."
                    : (selectedProduct || selectedClass) && suggestedAmount
                      ? `מחיר המוצר: ${suggestedAmount} ₪`
                      : undefined
              }
              required
            >
              <Input
                id={fieldId("amount")}
                type="number"
                min={0.01}
                step="0.01"
                value={amount}
                onChange={(e) => {
                  const next = e.target.value;
                  setAmount(next);
                  if (!chargeNowEdited) setChargeNow(next);
                }}
                disabled={saving}
                required
              />
            </Field>

            {isCard && (
              <Field
                label="סכום לחיוב עכשיו (₪)"
                htmlFor={fieldId("now")}
                hint={
                  Number(amount) - Number(chargeNow) > 0.05
                    ? `הלינק יהיה על הסכום הזה. ${formatCurrency(Number(amount) - Number(chargeNow))} יישארו בגבייה.`
                    : "הלינק יהיה על הסכום הזה. אפשר להקטין אותו, והיתרה תישאר בגבייה."
                }
                required
              >
                <Input
                  id={fieldId("now")}
                  type="number"
                  min={0.01}
                  step="0.01"
                  max={amount || undefined}
                  value={chargeNow}
                  onChange={(e) => {
                    setChargeNow(e.target.value);
                    setChargeNowEdited(true);
                  }}
                  disabled={saving}
                  required
                />
              </Field>
            )}

            <Field
              label="אמצעי תשלום"
              htmlFor={fieldId("method")}
              hint={
                isCard
                  ? "יצירת לינק שולחת את הלקוח לדף התשלום. אפשר גם לפתוח את הסליקה כאן."
                  : enrolledHere
                  ? "החיוב נפתח על ההרשמה הקיימת. התשלום מושלם בעמוד הגבייה."
                  : selectedProduct || selectedClass
                    ? "הרכישה נרשמת על הלקוח עכשיו. התשלום מושלם בעמוד הגבייה."
                    : "החיוב ייפתח בעמוד הגבייה, ושם משלימים את הרישום."
              }
              required
            >
              <Select
                id={fieldId("method")}
                value={method}
                disabled={saving}
                onChange={(e) =>
                  setMethod(e.target.value as CollectionPaymentMethod)
                }
              >
                {COLLECTION_PAYMENT_METHODS.map((option) => (
                  <option key={option} value={option}>
                    {PAYMENT_METHOD[option]}
                  </option>
                ))}
              </Select>
            </Field>

            {isCard && (
              <InstallmentsField
                id={fieldId("installments")}
                value={installments}
                disabled={saving}
                onChange={setInstallments}
              />
            )}

            <Field
              label="תיאור החיוב"
              htmlFor={fieldId("description")}
              hint={
                labelId
                  ? "שם מהרשימה יופיע על הקבלה במקום התיאור."
                  : "יופיע בגבייה ועל הקבלה, אם לא נבחר שם אחר."
              }
            >
              <Input
                id={fieldId("description")}
                value={description}
                maxLength={120}
                disabled={saving}
                placeholder={
                  enrolledHere
                    ? "לדוגמה: הפרש אירובי 3 חודשים"
                    : "לדוגמה: שיעור פרטי בטלפון"
                }
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>

            <Field
              label="שם על הקבלה"
              htmlFor={fieldId("label")}
              hint="טקסט מהרשימה מחליף את התיאור על החשבונית."
            >
              <Select
                id={fieldId("label")}
                value={labelId}
                disabled={saving || labelsLoading}
                onChange={(e) => setLabelId(e.target.value)}
              >
                <option value="">
                  {description.trim() ? "לפי התיאור" : "בלי שם מהרשימה"}
                </option>
                {labels.map((option) => (
                  <option key={option.id} value={option.id}>
                    {receiptLabelNote(option.note)
                      ? `${option.label} · ${receiptLabelNote(option.note)}`
                      : option.label}
                  </option>
                ))}
              </Select>
            </Field>

            <Field
              label="טקסט מותאם אישית"
              htmlFor={fieldId("custom")}
              hint="מחליף את שם הקבלה לחיוב הזה בלבד. לא נשמר ברשימת התוויות."
            >
              <Input
                id={fieldId("custom")}
                value={customText}
                maxLength={120}
                disabled={saving}
                placeholder="לדוגמה: על שם חברה / שם שלא בתוויות"
                onChange={(e) => setCustomText(e.target.value)}
              />
            </Field>

            {!receiptless && (
              <div className="rounded-2xl bg-ink-50 px-4 py-3 text-sm">
                <p className="text-xs text-ink-500">הקבלה תופק על שם</p>
                <p className="mt-0.5 font-semibold text-ink-900">{invoiceName}</p>
                <p className="mt-2 text-xs text-ink-500">תישלח לאימייל</p>
                {customer.email ? (
                  <p
                    dir="ltr"
                    className="mt-0.5 text-right font-semibold text-ink-900"
                  >
                    {customer.email}
                  </p>
                ) : (
                  <p className="mt-0.5 font-medium text-amber-700">
                    אין אימייל בחשבון — המסמך יופק בלי שליחה
                  </p>
                )}
              </div>
            )}

            {receiptless && (
              <p className="text-sm leading-relaxed text-ink-600">
                {PAYMENT_METHOD[method]} לא מפיק חשבונית. החיוב ייפתח בגבייה, ושם
                מאשרים שהוא שולם.
              </p>
            )}

            {error && (
              <p role="alert" className="text-sm font-medium text-red-600">
                {error}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              {isCard ? (
                <>
                  <Button type="submit" size="sm" disabled={saving}>
                    {saving && pendingMode === "link"
                      ? "יוצר לינק..."
                      : "יצירת לינק לתשלום"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    onClick={() => void submit("checkout")}
                  >
                    {saving && pendingMode === "checkout"
                      ? "פותח סליקה..."
                      : "פתיחת הסליקה אצלי"}
                  </Button>
                </>
              ) : (
                <Button type="submit" size="sm" disabled={saving}>
                  {saving ? "פותח גבייה..." : "פתיחת גבייה"}
                </Button>
              )}
            </div>
          </form>
        )}
      </CardContent>
      )}
    </Card>
  );
}
