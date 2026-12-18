import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { calculateNextBillingDate } from "@/lib/billing-schedule";
import { toUtcStartOfDay } from "@/lib/utils";

/** Statuses of bills that still have to be paid. */
export const UNPAID_BILL_STATUSES = [
  "Pending",
  "Overdue",
  "PendingVerification",
] as const;

/** Warn when rent changes by more than this percentage (env-configurable). */
export function getRentWarningPercent(): number {
  const value = Number(process.env.RENT_CHANGE_WARNING_PERCENT);
  return Number.isFinite(value) && value > 0 ? value : 20;
}

// ---------------------------------------------------------------------------
// Date + number helpers (everything is date-only, in UTC)
// ---------------------------------------------------------------------------
export function toDateOnly(date: Date | null | undefined): string | null {
  if (!date) return null;
  return date.toISOString().slice(0, 10);
}

export function parseDateOnly(value: string | null | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  // Reject things like 2026-02-31 that JS silently rolls over.
  return date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
    ? date
    : null;
}

export function formatDate(date: Date | string | null | undefined): string {
  if (!date) return "-";
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function formatBirr(value: number | string | Prisma.Decimal): string {
  return `${Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} Birr`;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Whole months from start to end; a part month counts as a full month. */
export function monthsBetween(start: Date, end: Date): number {
  let months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - start.getUTCMonth());
  if (end.getUTCDate() > start.getUTCDate()) months += 1;
  return Math.max(1, months);
}

/**
 * The first bill that will carry the new rent: the first not-yet-generated
 * bill whose date is on or after the effective date. Bills that already exist
 * are never changed (no proration, no regeneration).
 */
export function computeFirstBillDate(
  nextPaymentDueDate: Date,
  effectiveDate: Date,
  billDateConfiguration: number | null,
): Date {
  let date = toUtcStartOfDay(nextPaymentDueDate);
  const effective = toUtcStartOfDay(effectiveDate).getTime();
  for (let i = 0; i < 240 && date.getTime() < effective; i++) {
    date = calculateNextBillingDate(date, billDateConfiguration);
  }
  return date;
}

// ---------------------------------------------------------------------------
// Validating a proposed change
// ---------------------------------------------------------------------------
export interface ChangeProposal {
  /** New monthly rent. Leave undefined to keep the current rent. */
  monthlyRentalPrice?: number;
  /** New end date (YYYY-MM-DD). Leave undefined to keep the current one. */
  endDate?: string;
  /** New notes. Leave undefined to keep the current ones. */
  additionalTerms?: string | null;
  /** Date the change should start (YYYY-MM-DD). */
  effectiveDate: string;
}

export type AgreementForChange = Prisma.AgreementGetPayload<{
  include: { bills: true };
}>;

export type EvaluatedChange =
  | { ok: false; error: string }
  | {
      ok: true;
      rentChanged: boolean;
      endChanged: boolean;
      termsChanged: boolean;
      newRent: number | null;
      newEndDate: Date | null;
      newPaymentTermMonths: number | null;
      newAdditionalTerms: string | null;
      effectiveDate: Date;
      firstBillDate: Date;
      warnings: string[];
    };

export function evaluateChange(
  agreement: AgreementForChange,
  proposal: ChangeProposal,
  billDateConfiguration: number | null,
  now: Date = new Date(),
): EvaluatedChange {
  const effectiveDate = parseDateOnly(proposal.effectiveDate);
  if (!effectiveDate) {
    return { ok: false, error: "Please choose a valid effective date." };
  }

  // --- Rent ---
  const currentRent = Number(agreement.monthlyRentalPrice);
  let newRent: number | null = null;
  let rentChanged = false;
  if (proposal.monthlyRentalPrice !== undefined) {
    const value = Number(proposal.monthlyRentalPrice);
    if (!Number.isFinite(value) || value <= 0) {
      return { ok: false, error: "Monthly rent must be greater than zero." };
    }
    newRent = round2(value);
    rentChanged = Math.abs(newRent - currentRent) >= 0.005;
  }

  // --- End date ---
  let newEndDate: Date | null = null;
  let newPaymentTermMonths: number | null = null;
  let endChanged = false;
  if (proposal.endDate !== undefined) {
    const parsed = parseDateOnly(proposal.endDate);
    if (!parsed) {
      return { ok: false, error: "Please choose a valid end date." };
    }
    if (parsed.getTime() <= agreement.startDate.getTime()) {
      return { ok: false, error: "The end date must be after the start date." };
    }
    const currentEnd = toDateOnly(agreement.endDate);
    endChanged = toDateOnly(parsed) !== currentEnd;
    if (endChanged) {
      newEndDate = parsed;
      newPaymentTermMonths = monthsBetween(agreement.startDate, parsed);
    }
  }

  // --- Notes ---
  let termsChanged = false;
  let newAdditionalTerms: string | null = null;
  if (proposal.additionalTerms !== undefined) {
    const normalized = (proposal.additionalTerms ?? "").trim() || null;
    const current = (agreement.additionalTerms ?? "").trim() || null;
    termsChanged = normalized !== current;
    newAdditionalTerms = normalized;
  }

  if (!rentChanged && !endChanged && !termsChanged) {
    return { ok: false, error: "No changes were made to the agreement." };
  }

  const firstBillDate = computeFirstBillDate(
    agreement.nextPaymentDueDate,
    effectiveDate,
    billDateConfiguration,
  );

  // --- Warnings (they never block the request) ---
  const warnings: string[] = [];

  if (rentChanged && newRent !== null && currentRent > 0) {
    const percent = (Math.abs(newRent - currentRent) / currentRent) * 100;
    const limit = getRentWarningPercent();
    if (percent > limit) {
      warnings.push(
        `Rent changes by ${percent.toFixed(1)}% (${formatBirr(currentRent)} to ${formatBirr(newRent)}), which is more than the ${limit}% limit.`,
      );
    }
  }

  if (effectiveDate.getTime() < toUtcStartOfDay(now).getTime()) {
    warnings.push(
      `The effective date (${formatDate(effectiveDate)}) is in the past.`,
    );
  }

  if (
    endChanged &&
    newEndDate &&
    agreement.endDate &&
    newEndDate.getTime() < agreement.endDate.getTime()
  ) {
    warnings.push(
      `The end date is being shortened from ${formatDate(agreement.endDate)} to ${formatDate(newEndDate)}.`,
    );
  }

  const unpaid = agreement.bills.filter((b) =>
    (UNPAID_BILL_STATUSES as readonly string[]).includes(b.status),
  );
  if (unpaid.length > 0) {
    const total = unpaid.reduce((sum, b) => sum + Number(b.totalAmount), 0);
    const hasPenalty = unpaid.some((b) => Number(b.penaltyAmount ?? 0) > 0);
    warnings.push(
      `This agreement has ${unpaid.length} unpaid bill${unpaid.length === 1 ? "" : "s"} (${formatBirr(total)})${hasPenalty ? " that include penalties" : ""}. They keep their current amounts.`,
    );
  }

  return {
    ok: true,
    rentChanged,
    endChanged,
    termsChanged,
    newRent: rentChanged ? newRent : null,
    newEndDate,
    newPaymentTermMonths,
    newAdditionalTerms,
    effectiveDate,
    firstBillDate,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Applying approved rent changes (used on approval AND when a bill is made)
// ---------------------------------------------------------------------------
type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Copies the newest approved rent whose effective date has been reached onto
 * the agreement. Returns the new rent, or null when nothing was due.
 *
 * Called with the date of the bill being generated, so a change that is
 * approved late simply applies to the next bill that is made: bills that
 * already exist are never touched.
 */
export async function applyDueRentChanges(
  agreementId: string,
  billDate: Date,
  db: Db = prisma,
): Promise<Prisma.Decimal | null> {
  const due = await db.agreementChange.findMany({
    where: {
      agreementId,
      status: "Approved",
      newMonthlyRentalPrice: { not: null },
      rentAppliedAt: null,
      effectiveDate: { lte: billDate },
    },
    orderBy: [{ effectiveDate: "asc" }, { reviewedAt: "asc" }],
  });
  if (due.length === 0) return null;

  const latest = due[due.length - 1];
  await db.agreement.update({
    where: { id: agreementId },
    data: { monthlyRentalPrice: latest.newMonthlyRentalPrice! },
  });
  await db.agreementChange.updateMany({
    where: { id: { in: due.map((d) => d.id) } },
    data: { rentAppliedAt: new Date() },
  });
  return latest.newMonthlyRentalPrice;
}

// ---------------------------------------------------------------------------
// Reading history (used by the agreement page)
// ---------------------------------------------------------------------------
export interface AgreementChangeView {
  id: string;
  status: "Pending" | "Approved" | "Rejected";
  createdAt: string;
  reviewedAt: string | null;
  effectiveDate: string;
  firstBillDate: string | null;
  reason: string;
  rejectionReason: string | null;
  warnings: string[];
  requestedBy: string | null;
  requestedById: string | null;
  reviewedBy: string | null;
  rentApplied: boolean;
  fields: { label: string; oldValue: string; newValue: string }[];
}

type ChangeRow = Prisma.AgreementChangeGetPayload<{
  include: {
    requestedBy: { select: { id: true; name: true; email: true } };
    reviewedBy: { select: { id: true; name: true; email: true } };
  };
}>;

export function describeFields(row: {
  newMonthlyRentalPrice: Prisma.Decimal | null;
  oldMonthlyRentalPrice: Prisma.Decimal | null;
  newEndDate: Date | null;
  oldEndDate: Date | null;
  newPaymentTermMonths: number | null;
  oldPaymentTermMonths: number | null;
  additionalTermsChanged: boolean;
  newAdditionalTerms: string | null;
  oldAdditionalTerms: string | null;
}) {
  const fields: { label: string; oldValue: string; newValue: string }[] = [];
  if (row.newMonthlyRentalPrice !== null) {
    fields.push({
      label: "Monthly rent",
      oldValue:
        row.oldMonthlyRentalPrice !== null
          ? formatBirr(row.oldMonthlyRentalPrice)
          : "-",
      newValue: formatBirr(row.newMonthlyRentalPrice),
    });
  }
  if (row.newEndDate) {
    fields.push({
      label: "End date",
      oldValue: formatDate(row.oldEndDate),
      newValue: formatDate(row.newEndDate),
    });
  }
  if (row.newPaymentTermMonths !== null) {
    fields.push({
      label: "Term",
      oldValue:
        row.oldPaymentTermMonths !== null
          ? `${row.oldPaymentTermMonths} months`
          : "-",
      newValue: `${row.newPaymentTermMonths} months`,
    });
  }
  if (row.additionalTermsChanged) {
    fields.push({
      label: "Notes / additional terms",
      oldValue: row.oldAdditionalTerms || "(none)",
      newValue: row.newAdditionalTerms || "(removed)",
    });
  }
  return fields;
}

export function toChangeView(row: ChangeRow): AgreementChangeView {
  const personName = (
    u: { name: string | null; email: string } | null,
  ): string | null => (u ? u.name?.trim() || u.email : null);

  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    effectiveDate: toDateOnly(row.effectiveDate)!,
    firstBillDate: toDateOnly(row.firstBillDate),
    reason: row.reason,
    rejectionReason: row.rejectionReason,
    warnings: row.warnings,
    requestedBy: personName(row.requestedBy),
    requestedById: row.requestedById,
    reviewedBy: personName(row.reviewedBy),
    rentApplied: row.rentAppliedAt !== null,
    fields: describeFields(row),
  };
}

export async function loadAgreementChanges(
  agreementId: string,
): Promise<AgreementChangeView[]> {
  const rows = await prisma.agreementChange.findMany({
    where: { agreementId },
    include: {
      requestedBy: { select: { id: true, name: true, email: true } },
      reviewedBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toChangeView);
}
