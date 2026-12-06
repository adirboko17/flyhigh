"use client";

import { Field, Select } from "@/components/ui/Input";
import { CARDCOM_MAX_INSTALLMENTS } from "@/lib/finance/installments";

const CHOICES = Array.from(
  { length: CARDCOM_MAX_INSTALLMENTS },
  (_, index) => index + 1
);

export function InstallmentsField({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const count = Math.floor(Number(value));
  const hint =
    count <= 1
      ? "הלינק ייפתח לתשלום אחד."
      : `הלינק ייפתח עם ${count} תשלומים מסומנים. הלקוח יוכל לבחור גם פחות, עד תשלום אחד.`;

  return (
    <Field label="מספר תשלומים" htmlFor={id} hint={hint} required>
      <Select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {CHOICES.map((choice) => (
          <option key={choice} value={choice}>
            {choice === 1 ? "תשלום אחד" : `${choice} תשלומים`}
          </option>
        ))}
      </Select>
    </Field>
  );
}
