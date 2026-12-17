import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { authenticateT24Request, t24Error } from "@/lib/t24/auth";
import {
  UNPAID_STATUSES,
  computeBillAmounts,
  revertedStatus,
  round2,
} from "@/lib/t24/billing";

export const dynamic = "force-dynamic";

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------
const bodySchema = z
  .object({
    /** T24 transaction reference. Also the idempotency key. */
    t24Reference: z.string().trim().min(1).max(100),
    status: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase())
      .pipe(z.enum(["PAID", "PENDING", "FAILED", "REVERSED"])),
    /** The billId values returned by GET /api/t24/rent-obligations. */
    billIds: z.array(z.string().trim().min(1)).min(1).max(60),
    amount: z.coerce.number().positive().optional(),
    paymentMethod: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase())
      .pipe(z.enum(["CASH", "ACCOUNT_DEBIT"]))
      .optional(),
    branchName: z.string().trim().max(100).optional(),
    tellerId: z.string().trim().max(100).optional(),
    receiptNumber: z.string().trim().max(100).optional(),
    /** ISO 8601 with offset, e.g. 2026-12-16T10:30:00+03:00 */
    paidAt: z.string().datetime({ offset: true }).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === "PAID") {
      for (const field of [
        "amount",
        "paymentMethod",
        "branchName",
        "tellerId",
      ] as const) {
        if (value[field] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when status is PAID.`,
          });
        }
      }
    }
  });

type Body = z.infer<typeof bodySchema>;

const bills_include = {
  agreement: {
    include: {
      tenant: true,
      space: {
        include: { building: { include: { penaltyPolicyTiers: true } } },
      },
    },
  },
} satisfies Prisma.BillInclude;

type LoadedBill = Prisma.BillGetPayload<{ include: typeof bills_include }>;

interface Outcome {
  /** true when this exact request had already been applied before. */
  idempotent: boolean;
  /** Bills whose status changed in this call. */
  updated: Map<string, string>;
}

class ApiProblem extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Thrown when a bill changed between reading it and updating it. */
class ConcurrentUpdateError extends Error {}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const methodLabel = (method?: string) =>
  method === "ACCOUNT_DEBIT" ? "T24_Branch_AccountDebit" : "T24_Branch_Cash";

const branchLabel = (branchName?: string) =>
  branchName ? `NIB Branch - ${branchName}` : "NIB Branch";

const actorLabel = (data: Body) =>
  data.tellerId
    ? `T24 Branch: ${data.tellerId}${data.branchName ? ` (${data.branchName})` : ""}`
    : "T24 Branch";

function auditData(
  bill: LoadedBill,
  data: Body,
  action: string,
  extra: {
    paymentDate?: Date | null;
    rentAmount?: number;
    utilityAmount?: number;
    penaltyAmount?: number;
    totalAmount?: number;
    metadata?: Record<string, unknown>;
  } = {},
): Prisma.AuditLogUncheckedCreateInput {
  const space = bill.agreement.space;
  return {
    category: action === "payment" ? "PAYMENT" : "PAYMENT_EVENT",
    action,
    actorName: actorLabel(data),
    tenantId: bill.tenantId,
    tenantName: bill.agreement.tenant?.name ?? "N/A",
    buildingId: space.buildingId,
    buildingName: space.buildingName,
    spaceName: space.spaceIdName,
    paymentDate: extra.paymentDate ?? null,
    rentAmount: extra.rentAmount,
    utilityAmount: extra.utilityAmount,
    penaltyAmount: extra.penaltyAmount,
    totalAmount: extra.totalAmount,
    transactionId: data.t24Reference,
    toAccountNumber: space.building.accountNumber,
    metadata: {
      source: "T24_BRANCH",
      billId: bill.id,
      agreementId: bill.agreementId,
      t24Reference: data.t24Reference,
      reportedStatus: data.status,
      paymentMethod: data.paymentMethod ?? null,
      branchName: data.branchName ?? null,
      tellerId: data.tellerId ?? null,
      receiptNumber: data.receiptNumber ?? null,
      reason: data.reason ?? null,
      ...extra.metadata,
    } as Prisma.InputJsonValue,
  };
}

/** Best-effort audit entry for a rejected request (never throws). */
async function auditRejection(
  bills: LoadedBill[],
  data: Body,
  code: string,
  metadata: Record<string, unknown>,
) {
  try {
    await prisma.auditLog.create({
      data: auditData(bills[0], data, `T24_REJECTED_${code}`, {
        metadata: { billIds: bills.map((b) => b.id), ...metadata },
      }),
    });
  } catch (error) {
    console.error("T24 payment-status: failed to write rejection audit", error);
  }
}

const allPaidWithRef = (bills: LoadedBill[], ref: string) =>
  bills.every((b) => b.status === "Paid" && b.paymentReference === ref);

/** Bills that must not be touched by another payment. */
function assertNotLockedElsewhere(bills: LoadedBill[], ref: string) {
  const paid = bills.filter((b) => b.status === "Paid");
  if (paid.length > 0) {
    throw new ApiProblem(
      409,
      "BILL_ALREADY_PAID",
      "One or more bills are already paid.",
      { billIds: paid.map((b) => b.id) },
    );
  }
  const locked = bills.filter(
    (b) => b.status === "PendingVerification" && b.paymentReference !== ref,
  );
  if (locked.length > 0) {
    throw new ApiProblem(
      409,
      "PAYMENT_UNDER_VERIFICATION",
      "One or more bills already have a payment waiting for verification.",
      { billIds: locked.map((b) => b.id) },
    );
  }
}

// ---------------------------------------------------------------------------
// Status handlers
// ---------------------------------------------------------------------------
async function handlePaid(
  bills: LoadedBill[],
  data: Body,
  now: Date,
): Promise<Outcome> {
  // Same confirmation received again -> nothing to do.
  if (allPaidWithRef(bills, data.t24Reference)) {
    return { idempotent: true, updated: new Map() };
  }
  assertNotLockedElsewhere(bills, data.t24Reference);

  const paidAt = data.paidAt ? new Date(data.paidAt) : now;
  if (paidAt.getTime() > now.getTime() + 5 * 60 * 1000) {
    throw new ApiProblem(400, "INVALID_PAID_AT", "paidAt cannot be in the future.");
  }

  // Bills must be paid oldest-first: no earlier unpaid bill may be skipped.
  const latestBillDate = new Date(
    Math.max(...bills.map((b) => b.billDate.getTime())),
  );
  const skipped = await prisma.bill.findMany({
    where: {
      agreementId: bills[0].agreementId,
      status: { in: [...UNPAID_STATUSES] },
      billDate: { lt: latestBillDate },
      id: { notIn: bills.map((b) => b.id) },
    },
    select: { id: true },
    orderBy: { billDate: "asc" },
  });
  if (skipped.length > 0) {
    await auditRejection(bills, data, "OUT_OF_ORDER", {
      unpaidEarlierBillIds: skipped.map((b) => b.id),
    });
    throw new ApiProblem(
      422,
      "OUT_OF_ORDER_PAYMENT",
      "Earlier unpaid bills must be paid first.",
      { unpaidEarlierBillIds: skipped.map((b) => b.id) },
    );
  }

  // The amount T24 collected must equal what is due for the selected bills.
  const building = bills[0].agreement.space.building;
  const space = bills[0].agreement.space;
  const computed = new Map(
    bills.map((b) => [b.id, computeBillAmounts(b, building, space, paidAt)]),
  );
  const expectedAmount = round2(
    [...computed.values()].reduce((sum, c) => sum + c.totalAmount, 0),
  );
  if (Math.abs(expectedAmount - (data.amount ?? 0)) > 0.01) {
    await auditRejection(bills, data, "AMOUNT_MISMATCH", {
      expectedAmount,
      receivedAmount: data.amount,
    });
    throw new ApiProblem(
      422,
      "AMOUNT_MISMATCH",
      "The amount does not match the amount due for the selected bills.",
      { expectedAmount, receivedAmount: data.amount },
    );
  }

  const updated = new Map<string, string>();
  await prisma.$transaction(async (tx) => {
    for (const bill of bills) {
      const c = computed.get(bill.id)!;
      const result = await tx.bill.updateMany({
        // Only update if nobody changed the bill since we read it.
        where: { id: bill.id, status: bill.status },
        data: {
          status: "Paid",
          paymentDate: paidAt,
          paymentReference: data.t24Reference,
          paymentMethod: methodLabel(data.paymentMethod),
          bankOrWalletName: branchLabel(data.branchName),
          adminVerifiedPayment: true,
          adminVerificationNotes:
            `Paid at branch via T24. T24 Ref: ${data.t24Reference}.` +
            ` Method: ${data.paymentMethod}. Branch: ${data.branchName}.` +
            ` Teller: ${data.tellerId}.` +
            (data.receiptNumber ? ` Receipt: ${data.receiptNumber}.` : ""),
          penaltyAmount: c.penaltyAmount,
          totalAmount: c.totalAmount,
        },
      });
      if (result.count !== 1) throw new ConcurrentUpdateError();

      await tx.auditLog.create({
        data: auditData(bill, data, "payment", {
          paymentDate: paidAt,
          rentAmount: c.rentAmount,
          utilityAmount: c.utilityAmount,
          penaltyAmount: c.penaltyAmount,
          totalAmount: c.totalAmount,
          metadata: { amountReceived: data.amount },
        }),
      });
      updated.set(bill.id, "Paid");
    }
  });

  return { idempotent: false, updated };
}

async function handlePending(
  bills: LoadedBill[],
  data: Body,
): Promise<Outcome> {
  // A late "pending" must never downgrade a bill that is already paid.
  if (allPaidWithRef(bills, data.t24Reference)) {
    return { idempotent: true, updated: new Map() };
  }
  assertNotLockedElsewhere(bills, data.t24Reference);

  const toLock = bills.filter((b) => b.status !== "PendingVerification");
  if (toLock.length === 0) return { idempotent: true, updated: new Map() };

  const updated = new Map<string, string>();
  await prisma.$transaction(async (tx) => {
    for (const bill of toLock) {
      const result = await tx.bill.updateMany({
        where: { id: bill.id, status: bill.status },
        data: {
          status: "PendingVerification",
          paymentReference: data.t24Reference,
          paymentMethod: methodLabel(data.paymentMethod),
          bankOrWalletName: branchLabel(data.branchName),
          adminVerificationNotes: `Branch payment pending confirmation from T24. T24 Ref: ${data.t24Reference}.`,
        },
      });
      if (result.count !== 1) throw new ConcurrentUpdateError();

      await tx.auditLog.create({
        data: auditData(bill, data, "T24_PENDING"),
      });
      updated.set(bill.id, "PendingVerification");
    }
  });

  return { idempotent: false, updated };
}

async function handleFailed(
  bills: LoadedBill[],
  data: Body,
  now: Date,
): Promise<Outcome> {
  const confirmed = bills.filter(
    (b) => b.status === "Paid" && b.paymentReference === data.t24Reference,
  );
  if (confirmed.length > 0) {
    throw new ApiProblem(
      409,
      "PAYMENT_ALREADY_CONFIRMED",
      "This payment was already confirmed as PAID. Send status REVERSED to undo it.",
      { billIds: confirmed.map((b) => b.id) },
    );
  }

  // Only release bills that this T24 transaction was holding.
  const held = bills.filter(
    (b) =>
      b.status === "PendingVerification" &&
      b.paymentReference === data.t24Reference,
  );
  if (held.length === 0) return { idempotent: true, updated: new Map() };

  const updated = new Map<string, string>();
  await prisma.$transaction(async (tx) => {
    for (const bill of held) {
      const newStatus = revertedStatus(bill.dueDate, now);
      const result = await tx.bill.updateMany({
        where: { id: bill.id, status: bill.status },
        data: {
          status: newStatus,
          paymentReference: null,
          paymentMethod: null,
          bankOrWalletName: null,
          adminVerificationNotes: `Branch payment failed in T24. T24 Ref: ${data.t24Reference}.${data.reason ? ` Reason: ${data.reason}.` : ""}`,
        },
      });
      if (result.count !== 1) throw new ConcurrentUpdateError();

      await tx.auditLog.create({
        data: auditData(bill, data, "T24_FAILED"),
      });
      updated.set(bill.id, newStatus);
    }
  });

  return { idempotent: false, updated };
}

async function handleReversed(
  bills: LoadedBill[],
  data: Body,
  now: Date,
): Promise<Outcome> {
  const otherPaid = bills.filter(
    (b) => b.status === "Paid" && b.paymentReference !== data.t24Reference,
  );
  if (otherPaid.length > 0) {
    throw new ApiProblem(
      409,
      "REFERENCE_MISMATCH",
      "These bills were paid with a different T24 reference.",
      { billIds: otherPaid.map((b) => b.id) },
    );
  }

  const toReverse = bills.filter(
    (b) => b.status === "Paid" && b.paymentReference === data.t24Reference,
  );
  // Nothing is paid with this reference -> already reversed (or never paid).
  if (toReverse.length === 0) return { idempotent: true, updated: new Map() };

  const updated = new Map<string, string>();
  await prisma.$transaction(async (tx) => {
        for (const bill of toReverse) {
      const newStatus = revertedStatus(bill.dueDate, now);
      const result = await tx.bill.updateMany({
        where: { id: bill.id, status: "Paid" },
        data: {
          status: newStatus,
          paymentDate: null,
          paymentReference: null,
          paymentMethod: null,
          bankOrWalletName: null,
          adminVerifiedPayment: false,
          adminVerificationNotes: `Branch payment reversed in T24. T24 Ref: ${data.t24Reference}.${data.reason ? ` Reason: ${data.reason}.` : ""}`,
        },
      });
      if (result.count !== 1) throw new ConcurrentUpdateError();

      // The original payment row is no longer money received: take it out of
      // the Financial Transactions list (it stays in the database).
      const originals = await tx.auditLog.findMany({
        where: {
          category: "PAYMENT",
          action: "payment",
          transactionId: data.t24Reference,
        },
        select: { id: true, metadata: true },
      });
      const originalIds = originals
        .filter(
          (row) =>
            (row.metadata as { billId?: string } | null)?.billId === bill.id,
        )
        .map((row) => row.id);
      if (originalIds.length > 0) {
        await tx.auditLog.updateMany({
          where: { id: { in: originalIds } },
          data: { category: "PAYMENT_REVERSED" },
        });
      }

      await tx.auditLog.create({
        data: auditData(bill, data, "T24_REVERSED", {
          totalAmount: Number(bill.totalAmount),
        }),
      });
      updated.set(bill.id, newStatus);
    }
  });

  return { idempotent: false, updated };
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------
/**
 * POST /api/t24/payment-status
 *
 * T24 reports the outcome of a branch rent collection:
 * PAID | PENDING | FAILED | REVERSED.
 * Safe to retry: the same request can be sent again without side effects.
 */
export async function POST(request: NextRequest) {
  const authError = authenticateT24Request(request);
  if (authError) return authError;

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return t24Error(400, "INVALID_JSON", "Request body must be valid JSON.");
  }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return t24Error(400, "VALIDATION_ERROR", "Invalid request body.", {
      errors: parsed.error.issues.map((i) => ({
        field: i.path.join("."),
        message: i.message,
      })),
    });
  }
  const data = parsed.data;
  const billIds = [...new Set(data.billIds)];
  const now = new Date();

  try {
    const bills = await prisma.bill.findMany({
      where: { id: { in: billIds } },
      include: bills_include,
    });

    const found = new Set(bills.map((b) => b.id));
    const missing = billIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      return t24Error(404, "BILL_NOT_FOUND", "Some bills were not found.", {
        billIds: missing,
      });
    }
    if (new Set(bills.map((b) => b.agreementId)).size !== 1) {
      return t24Error(
        400,
        "MIXED_AGREEMENTS",
        "All bills in one request must belong to the same agreement.",
      );
    }

    let outcome: Outcome;
    switch (data.status) {
      case "PAID":
        outcome = await handlePaid(bills, data, now);
        break;
      case "PENDING":
        outcome = await handlePending(bills, data);
        break;
      case "FAILED":
        outcome = await handleFailed(bills, data, now);
        break;
      case "REVERSED":
        outcome = await handleReversed(bills, data, now);
        break;
    }

    return NextResponse.json({
      success: true,
      status: data.status,
      t24Reference: data.t24Reference,
      idempotent: outcome.idempotent,
      message: outcome.idempotent
        ? "This update was already applied. No changes made."
        : "Payment status updated.",
      bills: bills.map((b) => ({
        billId: b.id,
        status: outcome.updated.get(b.id) ?? b.status,
      })),
    });
  } catch (error) {
    if (error instanceof ApiProblem) {
      return t24Error(error.status, error.code, error.message, error.extra);
    }
    if (error instanceof ConcurrentUpdateError) {
      return t24Error(
        409,
        "CONCURRENT_UPDATE",
        "The bills changed while processing. Please retry the same request.",
      );
    }
    console.error("T24 payment-status error:", error);
    return t24Error(500, "INTERNAL_ERROR", "Failed to update payment status.");
  }
}