"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getUserAndManagedIds } from "@/lib/actions/server-helpers";
import { getBillDateConfiguration } from "@/lib/application-settings";
import { logAuditEvent } from "@/lib/services/auditLogService";
import {
  notifyAgreementChangeApproved,
  notifyAgreementChangeRejected,
} from "@/lib/services/notificationService";
import {
  applyDueRentChanges,
  computeFirstBillDate,
  evaluateChange,
  toDateOnly,
  type ChangeProposal,
} from "@/lib/agreement-changes";

export interface AgreementChangeInput extends ChangeProposal {
  agreementId: string;
  reason?: string;
}

export interface PreviewResult {
  success: boolean;
  error?: string;
  warnings?: string[];
  /** YYYY-MM-DD of the first bill that will carry the new rent. */
  firstBillDate?: string;
  rentChanged?: boolean;
}

type Access =
  | { ok: false; error: string }
  | {
      ok: true;
      currentUser: Awaited<ReturnType<typeof getUserAndManagedIds>>["currentUser"];
      isSuperAdmin: boolean;
    };

/** Shared permission + building-scope check. */
async function checkAccess(
  permission: "agreement:edit" | "agreement:approve",
  buildingId: string | null | undefined,
): Promise<Access> {
  const { currentUser, isSuperAdmin, permissions, managedBuildingIds } =
    await getUserAndManagedIds();

  if (!isSuperAdmin && !permissions.has(permission)) {
    return { ok: false, error: "Access Denied" };
  }
  if (
    !isSuperAdmin &&
    managedBuildingIds &&
    buildingId &&
    !managedBuildingIds.includes(buildingId)
  ) {
    return { ok: false, error: "Access Denied" };
  }
  return { ok: true, currentUser, isSuperAdmin };
}

const loadAgreement = (id: string) =>
  prisma.agreement.findUnique({
    where: { id },
    include: {
      bills: true,
      tenant: true,
      space: { include: { building: true } },
    },
  });

function revalidateAgreementPages(agreementId: string) {
  revalidatePath(`/admin/agreements/${agreementId}`);
  revalidatePath("/admin/agreements");
  revalidatePath("/admin/billing");
}

// ---------------------------------------------------------------------------
// 1. Preview (no saving): warnings + the first bill date
// ---------------------------------------------------------------------------
export async function previewAgreementChangeAction(
  input: AgreementChangeInput,
): Promise<PreviewResult> {
  try {
    const agreement = await loadAgreement(input.agreementId);
    if (!agreement) return { success: false, error: "Agreement not found." };

    const access = await checkAccess("agreement:edit", agreement.space?.buildingId);
    if (!access.ok) return { success: false, error: access.error };

    const billDateConfiguration = await getBillDateConfiguration(
      agreement.space?.buildingId,
    );
    const result = evaluateChange(agreement, input, billDateConfiguration);
    if (!result.ok) return { success: false, error: result.error };

    return {
      success: true,
      warnings: result.warnings,
      firstBillDate: toDateOnly(result.firstBillDate)!,
      rentChanged: result.rentChanged,
    };
  } catch (error: any) {
    console.error("previewAgreementChangeAction:", error);
    return { success: false, error: "Could not check the change." };
  }
}

// ---------------------------------------------------------------------------
// 2. Request (maker). Nothing on the agreement changes yet.
// ---------------------------------------------------------------------------
export async function requestAgreementChangeAction(
  input: AgreementChangeInput,
): Promise<PreviewResult> {
  try {
    const agreement = await loadAgreement(input.agreementId);
    if (!agreement) return { success: false, error: "Agreement not found." };

    const access = await checkAccess("agreement:edit", agreement.space?.buildingId);
    if (!access.ok) return { success: false, error: access.error };

    if (agreement.status !== "Active") {
      return {
        success: false,
        error: "Only active agreements can be edited.",
      };
    }

    const reason = (input.reason ?? "").trim();
    if (reason.length < 5) {
      return {
        success: false,
        error: "Please enter a reason for this change (at least 5 characters).",
      };
    }

    const existing = await prisma.agreementChange.count({
      where: { agreementId: agreement.id, status: "Pending" },
    });
    if (existing > 0) {
      return {
        success: false,
        error: "This agreement already has a change waiting for approval.",
      };
    }

    const billDateConfiguration = await getBillDateConfiguration(
      agreement.space?.buildingId,
    );
    const result = evaluateChange(agreement, input, billDateConfiguration);
    if (!result.ok) return { success: false, error: result.error };

    const change = await prisma.agreementChange.create({
      data: {
        agreementId: agreement.id,
        buildingId: agreement.space?.buildingId ?? null,
        // New values (null = unchanged)
        newMonthlyRentalPrice: result.rentChanged ? result.newRent : null,
        newEndDate: result.newEndDate,
        newPaymentTermMonths: result.newPaymentTermMonths,
        additionalTermsChanged: result.termsChanged,
        newAdditionalTerms: result.termsChanged ? result.newAdditionalTerms : null,
        // Snapshot of what it is today
        oldMonthlyRentalPrice: result.rentChanged
          ? agreement.monthlyRentalPrice
          : null,
        oldEndDate: result.endChanged ? agreement.endDate : null,
        oldPaymentTermMonths: result.endChanged
          ? agreement.paymentTermMonths
          : null,
        oldAdditionalTerms: result.termsChanged ? agreement.additionalTerms : null,
        effectiveDate: result.effectiveDate,
        firstBillDate: result.firstBillDate,
        reason,
        warnings: result.warnings,
        requestedById: access.currentUser.id,
      },
    });

    await logAuditEvent({
      category: "AGREEMENT",
      action: "CHANGE_REQUESTED",
      actorId: access.currentUser.id,
      actorName: access.currentUser.name || access.currentUser.email,
      targetId: agreement.id,
      targetName: `${agreement.tenant?.name ?? "Unknown tenant"} - ${agreement.space?.spaceIdName ?? ""}`,
      metadata: {
        changeId: change.id,
        rentChanged: result.rentChanged,
        newRent: result.newRent,
        endChanged: result.endChanged,
        termsChanged: result.termsChanged,
        effectiveDate: toDateOnly(result.effectiveDate),
        firstBillDate: toDateOnly(result.firstBillDate),
        reason,
        warnings: result.warnings,
      },
    });

    revalidateAgreementPages(agreement.id);
    return {
      success: true,
      warnings: result.warnings,
      firstBillDate: toDateOnly(result.firstBillDate)!,
      rentChanged: result.rentChanged,
    };
  } catch (error: any) {
    console.error("requestAgreementChangeAction:", error);
    return { success: false, error: "Failed to submit the change request." };
  }
}

// ---------------------------------------------------------------------------
// 3. Approve (checker)
// ---------------------------------------------------------------------------
export async function approveAgreementChangeAction(
  changeId: string,
): Promise<{ success: boolean; error?: string; message?: string }> {
  try {
    const change = await prisma.agreementChange.findUnique({
      where: { id: changeId },
    });
    if (!change) return { success: false, error: "Change request not found." };
    if (change.status !== "Pending") {
      return { success: false, error: "This request was already reviewed." };
    }

    const agreement = await loadAgreement(change.agreementId);
    if (!agreement) return { success: false, error: "Agreement not found." };

    const access = await checkAccess("agreement:approve", agreement.space?.buildingId);
    if (!access.ok) return { success: false, error: access.error };

    // Maker-checker: the person who asked cannot approve (super admin excepted).
    if (change.requestedById === access.currentUser.id && !access.isSuperAdmin) {
      return {
        success: false,
        error: "You cannot approve a change that you requested yourself.",
      };
    }
    if (agreement.status !== "Active") {
      return {
        success: false,
        error: "The agreement is no longer active, so this change cannot be applied.",
      };
    }

    // Recalculate with today's schedule: if the request waited, the first
    // affected bill may have moved on. Bills already made are never changed.
    const billDateConfiguration = await getBillDateConfiguration(
      agreement.space?.buildingId,
    );
    const firstBillDate = computeFirstBillDate(
      agreement.nextPaymentDueDate,
      change.effectiveDate,
      billDateConfiguration,
    );

    await prisma.$transaction(async (tx) => {
      const claimed = await tx.agreementChange.updateMany({
        where: { id: change.id, status: "Pending" },
        data: {
          status: "Approved",
          reviewedById: access.currentUser.id,
          reviewedAt: new Date(),
          firstBillDate,
        },
      });
      if (claimed.count !== 1) {
        throw new Error("This request was already reviewed.");
      }

      // End date, term and notes take effect on approval.
      const data: Record<string, unknown> = {};
      if (change.newEndDate) {
        data.endDate = change.newEndDate;
        if (change.newPaymentTermMonths !== null) {
          data.paymentTermMonths = change.newPaymentTermMonths;
        }
      }
      if (change.additionalTermsChanged) {
        data.additionalTerms = change.newAdditionalTerms;
      }
      if (Object.keys(data).length > 0) {
        await tx.agreement.update({ where: { id: agreement.id }, data });
      }

      // Rent: applies now if it already covers the next bill; otherwise it is
      // applied automatically when the first bill on/after the effective date
      // is generated.
      await applyDueRentChanges(agreement.id, agreement.nextPaymentDueDate, tx);
    });

    await logAuditEvent({
      category: "AGREEMENT",
      action: "CHANGE_APPROVED",
      actorId: access.currentUser.id,
      actorName: access.currentUser.name || access.currentUser.email,
      targetId: agreement.id,
      targetName: `${agreement.tenant?.name ?? "Unknown tenant"} - ${agreement.space?.spaceIdName ?? ""}`,
      metadata: { changeId, requestedById: change.requestedById },
    });

    // Tell the tenant and the building owner. Never fails the approval.
    try {
      await notifyAgreementChangeApproved(change.id);
    } catch (error) {
      console.error("Agreement change notification failed:", error);
    }

    revalidateAgreementPages(agreement.id);
    return { success: true, message: "Change approved and notifications sent." };
  } catch (error: any) {
    console.error("approveAgreementChangeAction:", error);
    return {
      success: false,
      error: error?.message || "Failed to approve the change.",
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Reject (checker). Only the requester is told, with the reason.
// ---------------------------------------------------------------------------
export async function rejectAgreementChangeAction(
  changeId: string,
  rejectionReason: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const reason = (rejectionReason ?? "").trim();
    if (reason.length < 3) {
      return { success: false, error: "Please enter the reason for rejecting." };
    }

    const change = await prisma.agreementChange.findUnique({
      where: { id: changeId },
    });
    if (!change) return { success: false, error: "Change request not found." };
    if (change.status !== "Pending") {
      return { success: false, error: "This request was already reviewed." };
    }

    const agreement = await loadAgreement(change.agreementId);
    if (!agreement) return { success: false, error: "Agreement not found." };

    const access = await checkAccess("agreement:approve", agreement.space?.buildingId);
    if (!access.ok) return { success: false, error: access.error };

    const updated = await prisma.agreementChange.updateMany({
      where: { id: change.id, status: "Pending" },
      data: {
        status: "Rejected",
        rejectionReason: reason,
        reviewedById: access.currentUser.id,
        reviewedAt: new Date(),
      },
    });
    if (updated.count !== 1) {
      return { success: false, error: "This request was already reviewed." };
    }

    await logAuditEvent({
      category: "AGREEMENT",
      action: "CHANGE_REJECTED",
      actorId: access.currentUser.id,
      actorName: access.currentUser.name || access.currentUser.email,
      targetId: agreement.id,
      targetName: `${agreement.tenant?.name ?? "Unknown tenant"} - ${agreement.space?.spaceIdName ?? ""}`,
      metadata: { changeId, reason },
    });

    try {
      await notifyAgreementChangeRejected(change.id);
    } catch (error) {
      console.error("Rejection notification failed:", error);
    }

    revalidateAgreementPages(agreement.id);
    return { success: true };
  } catch (error: any) {
    console.error("rejectAgreementChangeAction:", error);
    return { success: false, error: "Failed to reject the change." };
  }
}
