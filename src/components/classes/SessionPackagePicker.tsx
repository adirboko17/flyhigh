"use client";

import {
  sessionPackageLabel,
  type SessionPackage,
} from "@/lib/catalog/sessionPackages";
import { cn } from "@/utils/cn";
import { formatCurrency } from "@/utils/format";

export function SessionPackagePicker({
  packages,
  value,
  onChange,
  disabled,
  hint,
}: {
  packages: SessionPackage[];
  value: number | null;
  onChange: (sessions: number) => void;
  disabled?: boolean;
  hint?: string;
}) {
  if (packages.length < 2) return null;

  return (
    <div className="space-y-2">
      <p className="text-sm font-semibold text-ink-800">כמות מפגשים</p>
      {hint && <p className="text-xs leading-relaxed text-ink-500">{hint}</p>}
      <div className="grid gap-2 sm:grid-cols-2">
        {packages.map((pack) => {
          const selected = value === pack.sessions;
          return (
            <button
              key={pack.sessions}
              type="button"
              disabled={disabled}
              onClick={() => onChange(pack.sessions)}
              className={cn(
                "rounded-2xl border px-4 py-3 text-start transition disabled:opacity-50",
                selected
                  ? "border-brand-500 bg-brand-50 text-brand-900"
                  : "border-ink-200 bg-white text-ink-800 hover:border-ink-300"
              )}
            >
              <span className="block text-sm font-semibold">
                {sessionPackageLabel(pack.sessions)}
              </span>
              <span className="mt-0.5 block text-sm tabular-nums">
                {formatCurrency(pack.price)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
