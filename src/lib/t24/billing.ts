import type { Prisma } from "@prisma/client";
import { differenceInUtcDays, isAfterUtcDay } from "@/lib/utils";

export const CURRENCY = "ETB";

/** Bill statuses that still need to be paid. */
export const UNPAID_STATUSES = [
  "Pending",
  "Overdue",
  "PendingVerification",
] as const;

export type BuildingWithTiers = Prisma.BuildingGetPayload<{
  include: { penaltyPolicyTiers: true };
}>;

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function parseUtilityBreakdown(
  raw: unknown,
): { name: string; amount: number }[] {
  let items: unknown = raw;
  if (typeof raw === "string") {
    try {
      items = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(items)) return [];
  return items.map((i: any) => ({
    name: String(i?.name ?? ""),
    amount: Number(i?.amount) || 0,
  }));
}

/** Same penalty rules as the Super App billing flow. */
function calculatePenalty(
  billAmount: number,
  daysOverdue: number,
  building: BuildingWithTiers,
  space: { spaceIdName: string; floor: string },
): number {
  if (
    daysOverdue <= 0 ||
    !building.penaltyPolicyTiers ||
    building.penaltyPolicyTiers.length === 0
  ) {
    return 0;
  }

  const allTiers = building.penaltyPolicyTiers;
  const spaceTiers = allTiers.filter(
    (t) =>
      t.scope === "SpecificSpaces" &&
      t.applicableSpaceIdNames?.includes(space.spaceIdName),
  );
  const floorTiers = allTiers.filter(
    (t) => t.scope === "Floor" && t.applicableFloor === space.floor,
  );
  const buildingTiers = allTiers.filter((t) => t.scope === "Building");

  const applicable =
    spaceTiers.length > 0
      ? spaceTiers
      : floorTiers.length > 0
        ? floorTiers
        : buildingTiers;
  if (applicable.length === 0) return 0;

  const sorted = [...applicable].sort((a, b) => a.fromDay - b.fromDay);
  let total = 0;
  const oneTimeApplied = new Set<string>();

  for (let day = 1; day <= daysOverdue; day++) {
    const tier = sorted.find(
      (t) =>
        day >= t.fromDay &&
        (t.toDay === null || t.toDay === undefined || day <= t.toDay),
    );
    if (!tier) continue;

    const feeValue = Number(tier.feeValue);
    let fee = 0;
    if (tier.penaltyType === "Fixed") fee = feeValue;
    else if (tier.penaltyType === "Percentage")
      fee = billAmount * (feeValue / 100);

    if (tier.frequency === "Daily") {
      total += fee;
    } else if (tier.frequency === "OneTime" && !oneTimeApplied.has(tier.id)) {
      total += fee;
      oneTimeApplied.add(tier.id);
    }
  }
  return parseFloat(total.toFixed(2));
}

export interface BillAmounts {
  status: string;
  rentAmount: number;
  utilityAmount: number;
  penaltyAmount: number;
  totalAmount: number;
  utilityBreakdown: { name: string; amount: number }[];
}

/**
 * Amount due for a bill as of a given moment. This mirrors what the tenant
 * sees in the Super App, so branch and Super App amounts always agree.
 */
export function computeBillAmounts(
  bill: {
    status: string;
    dueDate: Date;
    rentAmount: unknown;
    penaltyAmount: unknown;
    totalAmount: unknown;
    utilityBreakdown: unknown;
  },
  building: BuildingWithTiers,
  space: { spaceIdName: string; floor: string },
  asOf: Date,
): BillAmounts {
  let status = bill.status;
  if (status === "Pending" && isAfterUtcDay(asOf, bill.dueDate)) {
    status = "Overdue";
  }

  const rent = Number(bill.rentAmount);
  const utilityBreakdown = parseUtilityBreakdown(bill.utilityBreakdown);
  const utility = utilityBreakdown.reduce((s, u) => s + u.amount, 0);

  let penalty = Number(bill.penaltyAmount ?? 0);
  if (status === "Overdue") {
    const days = differenceInUtcDays(asOf, bill.dueDate);
    if (days > 0) {
      const calculated = calculatePenalty(rent, days, building, space);
      if (calculated > penalty) penalty = calculated;
    }
  }

  // Derive the penalty from the stored total when it was not stored explicitly.
  const storedTotal = Number(bill.totalAmount);
  if (penalty === 0 && storedTotal > rent + utility) {
    penalty = storedTotal - rent - utility;
  }

  return {
    status,
    rentAmount: round2(rent),
    utilityAmount: round2(utility),
    penaltyAmount: round2(penalty),
    totalAmount: round2(rent + utility + penalty),
    utilityBreakdown,
  };
}

/** Status a bill goes back to when a payment fails or is reversed. */
export function revertedStatus(dueDate: Date, asOf: Date): "Pending" | "Overdue" {
  return isAfterUtcDay(asOf, dueDate) ? "Overdue" : "Pending";
}