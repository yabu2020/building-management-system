import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticateT24Request, t24Error } from "@/lib/t24/auth";
import {
  CURRENCY,
  UNPAID_STATUSES,
  computeBillAmounts,
  round2,
} from "@/lib/t24/billing";

export const dynamic = "force-dynamic";

/** "0911..." and "2519..." are treated as the same number. */
function phoneVariants(raw: string): string[] {
  const value = raw.trim();
  const variants = new Set<string>([value]);
  if (value.startsWith("251") && value.length >= 12) {
    variants.add("0" + value.substring(3));
  }
  if (value.startsWith("0") && value.length >= 10) {
    variants.add("251" + value.substring(1));
  }
  return Array.from(variants);
}

/** Branch staff only need enough to recognise the tenant. */
function maskPhone(phone: string): string {
  if (phone.length < 7) return "***";
  return `${phone.slice(0, 4)}***${phone.slice(-3)}`;
}

/**
 * GET /api/t24/rent-obligations
 *
 * Look up a tenant and their outstanding rent bills.
 * Send exactly ONE of: phone | nationalId | tenantId | agreementId
 */
export async function GET(request: NextRequest) {
  const authError = authenticateT24Request(request);
  if (authError) return authError;

  try {
    const params = request.nextUrl.searchParams;
    const search = {
      phone: params.get("phone")?.trim() || null,
      nationalId: params.get("nationalId")?.trim() || null,
      tenantId: params.get("tenantId")?.trim() || null,
      agreementId: params.get("agreementId")?.trim() || null,
    };
    const provided = Object.entries(search).filter(([, v]) => v);
    if (provided.length !== 1) {
      return t24Error(
        400,
        "INVALID_SEARCH",
        "Provide exactly one of: phone, nationalId, tenantId, agreementId.",
      );
    }

    // --- 1. Find the tenant -------------------------------------------------
    let tenant = null;
    if (search.phone) {
      tenant = await prisma.tenant.findFirst({
        where: { phone: { in: phoneVariants(search.phone) } },
      });
    } else if (search.nationalId) {
      tenant = await prisma.tenant.findFirst({
        where: { nationalId: search.nationalId },
      });
    } else if (search.tenantId) {
      tenant = await prisma.tenant.findUnique({
        where: { id: search.tenantId },
      });
    } else if (search.agreementId) {
      const agreement = await prisma.agreement.findUnique({
        where: { id: search.agreementId },
        select: { tenantId: true },
      });
      if (agreement) {
        tenant = await prisma.tenant.findUnique({
          where: { id: agreement.tenantId },
        });
      }
    }

    if (!tenant) {
      return t24Error(404, "TENANT_NOT_FOUND", "No matching tenant was found.");
    }
    if (tenant.status !== "Active") {
      return t24Error(
        422,
        "TENANT_INACTIVE",
        "The tenant record is inactive. Payment is not allowed.",
      );
    }

    // --- 2. Load active agreements with their unpaid bills ------------------
    const now = new Date();
    const [agreements, buildingStatuses] = await Promise.all([
      prisma.agreement.findMany({
        where: {
          tenantId: tenant.id,
          status: "Active",
          ...(search.agreementId ? { id: search.agreementId } : {}),
        },
        include: {
          space: {
            include: {
              building: { include: { penaltyPolicyTiers: true } },
            },
          },
          bills: {
            where: { status: { in: [...UNPAID_STATUSES] } },
            orderBy: { billDate: "asc" },
          },
        },
      }),
      prisma.tenantBuildingStatus.findMany({
        where: { tenantId: tenant.id },
      }),
    ]);
    const buildingStatusById = new Map(
      buildingStatuses.map((s) => [s.buildingId, s.status]),
    );

    // --- 3. Shape the response ---------------------------------------------
    const agreementsOut = agreements
      .filter((ag) => ag.bills.length > 0 && ag.space)
      .map((ag) => {
        const space = ag.space;
        const building = space.building;

        let blockedReason: string | null = null;
        if (building.status !== "Active") {
          blockedReason = "BUILDING_INACTIVE";
        } else if (buildingStatusById.get(building.id) === "Inactive") {
          blockedReason = "TENANT_INACTIVE_IN_BUILDING";
        }

        // Bills must be paid oldest-first. A bill that is already waiting for
        // verification blocks itself and every later bill (no double payment).
        let blocked = blockedReason !== null;
        const bills = ag.bills.map((bill) => {
          const amounts = computeBillAmounts(bill, building, space, now);
          let payable = !blocked;
          if (bill.status === "PendingVerification") {
            payable = false;
            blocked = true;
          }
          return {
            billId: bill.id,
            period: bill.billDate.toISOString().slice(0, 7),
            billDate: bill.billDate.toISOString(),
            dueDate: bill.dueDate.toISOString(),
            status: amounts.status,
            rentAmount: amounts.rentAmount,
            utilityAmount: amounts.utilityAmount,
            penaltyAmount: amounts.penaltyAmount,
            totalAmount: amounts.totalAmount,
            payable,
          };
        });

        return {
          agreementId: ag.id,
          buildingName: building.name,
          spaceName: space.spaceIdName,
          collectionAccountNumber: building.accountNumber,
          currency: CURRENCY,
          payable: blockedReason === null,
          blockedReason,
          mustPayInOrder: true,
          totalOutstanding: round2(
            bills.reduce((sum, b) => sum + b.totalAmount, 0),
          ),
          bills,
        };
      });

    return NextResponse.json({
      success: true,
      tenant: {
        tenantId: tenant.id,
        name: tenant.name,
        phone: maskPhone(tenant.phone),
      },
      asOf: now.toISOString(),
      message:
        agreementsOut.length === 0
          ? "The tenant has no outstanding bills."
          : null,
      agreements: agreementsOut,
    });
  } catch (error) {
    console.error("T24 rent-obligations error:", error);
    return t24Error(500, "INTERNAL_ERROR", "Failed to retrieve rent obligations.");
  }
}