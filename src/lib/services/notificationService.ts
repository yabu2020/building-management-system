import "server-only";
import { prisma } from "@/lib/prisma";
import { sendSms, maskPhone, type SmsResult } from "@/lib/services/smsService";
import { sendEmail } from "@/lib/services/emailService";
import { logAuditEvent } from "@/lib/services/auditLogService";
import { describeFields, formatDate } from "@/lib/agreement-changes";

interface SendOutcome {
  recipient: string;
  channel: "sms" | "email" | "in-app";
  success: boolean;
  error?: string;
}

const appUrl = () => process.env.NEXT_PUBLIC_BASE_URL || process.env.NEXTAUTH_URL;

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

async function trySms(
  recipient: string,
  phone: string | null | undefined,
  message: string,
): Promise<SendOutcome> {
  const result: SmsResult = await sendSms(phone, message);
  return { recipient, channel: "sms", success: result.success, error: result.error };
}

async function tryEmail(
  recipient: string,
  to: string | null | undefined,
  subject: string,
  html: string,
): Promise<SendOutcome> {
  if (!to) {
    return { recipient, channel: "email", success: false, error: "No email address." };
  }
  const result = await sendEmail({ to, subject, html });
  return { recipient, channel: "email", success: result.success, error: result.error };
}

// ---------------------------------------------------------------------------
// New account: phone number + temporary password
// ---------------------------------------------------------------------------
export async function sendCredentialsSms(
  phone: string,
  tempPassword: string,
): Promise<SmsResult> {
  const url = appUrl();
  const message =
    `NIB Building Management: your account is ready. ` +
    `Username: ${phone}. Temporary password: ${tempPassword}. ` +
    `${url ? `Log in at ${url} and change` : "Log in and change"} your password.`;
  return sendSms(phone, message);
}

// ---------------------------------------------------------------------------
// Agreement change approved -> tenant + building owner
// ---------------------------------------------------------------------------
export async function notifyAgreementChangeApproved(changeId: string) {
  const change = await prisma.agreementChange.findUnique({
    where: { id: changeId },
    include: {
      agreement: {
        include: { tenant: true, space: { include: { building: true } } },
      },
    },
  });
  if (!change || !change.agreement.tenant || !change.agreement.space) return [];

  const { tenant, space } = change.agreement;
  const building = space.building;
  const where = `${space.spaceIdName}, ${building.name}`;

  // Plain-language lines. Always say WHEN the change starts.
  const lines: string[] = [];
  if (change.newMonthlyRentalPrice !== null) {
    const fmt = (v: unknown) => Number(v).toLocaleString("en-US");
    lines.push(
      `Monthly rent changes from ${change.oldMonthlyRentalPrice !== null ? fmt(change.oldMonthlyRentalPrice) : "-"} to ${fmt(change.newMonthlyRentalPrice)} Birr. ` +
        `The new rent starts with the bill dated ${formatDate(change.firstBillDate)} ` +
        `(effective date ${formatDate(change.effectiveDate)}).`,
    );
  }
  if (change.newEndDate) {
    lines.push(
      `The agreement end date changes from ${formatDate(change.oldEndDate)} to ${formatDate(change.newEndDate)}, starting ${formatDate(change.effectiveDate)}.`,
    );
  }
  if (change.additionalTermsChanged) {
    lines.push("The additional terms were updated.");
  }

  const outcomes: SendOutcome[] = [];

  // Tenant: in-app message + SMS
  try {
    await prisma.tenantMessage.create({
      data: {
        tenantId: tenant.id,
        buildingId: building.id,
        subject: "Your rental agreement was updated",
        body: `Your agreement for ${where} was updated. ${lines.join(" ")}`,
      },
    });
    outcomes.push({ recipient: "tenant", channel: "in-app", success: true });
  } catch (error: any) {
    outcomes.push({
      recipient: "tenant",
      channel: "in-app",
      success: false,
      error: error?.message,
    });
  }
  outcomes.push(
    await trySms(
      "tenant",
      tenant.phone,
      `NIB Building: your rental agreement for ${where} was updated. ${lines.join(" ")}`,
    ),
  );

  // Building owner: SMS + email
  outcomes.push(
    await trySms(
      "owner",
      building.ownerPhone,
      `NIB Building: the agreement of ${tenant.name} for ${where} was updated. ${lines.join(" ")}`,
    ),
  );
  const rows = describeFields(change)
    .map(
      (f) =>
        `<tr><td>${escapeHtml(f.label)}</td><td>${escapeHtml(f.oldValue)}</td><td>${escapeHtml(f.newValue)}</td></tr>`,
    )
    .join("");
  outcomes.push(
    await tryEmail(
      "owner",
      building.ownerEmail,
      `Agreement updated: ${tenant.name} - ${where}`,
      `<h2>Agreement updated</h2>
       <p>The agreement of <strong>${escapeHtml(tenant.name)}</strong> for ${escapeHtml(where)} was updated.</p>
       <table border="1" cellpadding="6" cellspacing="0">
         <tr><th>Field</th><th>Before</th><th>After</th></tr>${rows}
       </table>
       <p>${lines.map(escapeHtml).join("<br/>")}</p>`,
    ),
  );

  await logAuditEvent({
    category: "AGREEMENT",
    action: "NOTIFIED",
    actorId: change.reviewedById,
    targetId: change.agreementId,
    targetName: `${tenant.name} - ${where}`,
    metadata: {
      changeId,
      outcome: "approved",
      results: outcomes.map((o) => ({
        recipient: o.recipient,
        channel: o.channel,
        success: o.success,
        error: o.error ?? null,
      })),
    },
  });
  return outcomes;
}

// ---------------------------------------------------------------------------
// Agreement change rejected -> the requester only (not the owner or tenant)
// ---------------------------------------------------------------------------
export async function notifyAgreementChangeRejected(changeId: string) {
  const change = await prisma.agreementChange.findUnique({
    where: { id: changeId },
    include: {
      requestedBy: { select: { id: true, name: true, email: true, phoneNumber: true } },
      agreement: {
        include: { tenant: true, space: { include: { building: true } } },
      },
    },
  });
  if (!change || !change.requestedBy) return [];

  const { tenant, space } = change.agreement;
  const target = `${tenant?.name ?? "Unknown tenant"} - ${space?.spaceIdName ?? ""}, ${space?.building.name ?? ""}`;
  const reason = change.rejectionReason || "No reason was given.";

  const outcomes: SendOutcome[] = [];
  outcomes.push(
    await trySms(
      "requester",
      change.requestedBy.phoneNumber,
      `NIB Building: your agreement change request for ${target} was rejected. Reason: ${reason}`,
    ),
  );
  outcomes.push(
    await tryEmail(
      "requester",
      change.requestedBy.email,
      `Agreement change rejected: ${target}`,
      `<h2>Agreement change rejected</h2>
       <p>Your change request for <strong>${escapeHtml(target)}</strong> was rejected.</p>
       <p><strong>Reason:</strong> ${escapeHtml(reason)}</p>`,
    ),
  );

  await logAuditEvent({
    category: "AGREEMENT",
    action: "NOTIFIED",
    actorId: change.reviewedById,
    targetId: change.agreementId,
    targetName: target,
    metadata: {
      changeId,
      outcome: "rejected",
      recipient: maskPhone(change.requestedBy.phoneNumber),
      results: outcomes.map((o) => ({
        recipient: o.recipient,
        channel: o.channel,
        success: o.success,
        error: o.error ?? null,
      })),
    },
  });
  return outcomes;
}
