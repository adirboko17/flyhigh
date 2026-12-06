import { addMonths } from "@/lib/scheduling/monthGrid";

/**
 * כשתאריך ההתחלה זז ותאריך הסיום נשאר הישן, הסיום מתקדם לפי אורך המנוי.
 * סיום שכבר עודכן (גם ידנית) נשמר כמו שנשלח.
 */
export function membershipEndAfterStartChange(input: {
  previousStart: string | null;
  previousEnd: string | null;
  nextStart: string;
  nextEnd: string;
  durationMonths: number;
}): string {
  const duration = Math.floor(input.durationMonths);
  const startChanged = (input.previousStart ?? "") !== input.nextStart;
  const endUntouched = input.nextEnd === (input.previousEnd ?? "");
  if (startChanged && endUntouched && duration > 0) {
    return addMonths(input.nextStart, duration);
  }
  return input.nextEnd;
}
