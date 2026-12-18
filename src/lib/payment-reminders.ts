import "server-only";
import { prisma } from "@/lib/prisma";
import { sendSms, maskPhone } from "@/lib/services/smsService";
import { differenceInUtcDays, toUtcStartOfDay } from "@/lib/utils";
import { formatBirr, formatDate } from "@/lib/agreement-changes";

type ReminderType = "DUE_SOON" | "DUE_TODAY" | "OVERDUE";

const intFromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

interface Candidate {
  /** Unique per bill/period/reminder so a reminder is never sent twice. */
  key: string;
  targetId: string;
  tenantId: string;
  tenantName: string;
  buildingId: string | null;
  phone: string;
  type: ReminderType;
  message: string;
}

function buildMessage(
  type: ReminderType,
  where: string,
  dueDate: Date,
  amount: number | null,
  daysOverdue: number,
): string {
  const amountText = amount !== null ? ` of ${formatBirr(amount)}` : "";
  if (type === "DUE_SOON") {
    return `NIB Building: your rent payment${amountText} for ${where} is due on ${formatDate(dueDate)}. Please pay on time to avoid penalties.`;
  }
  if (type === "DUE_TODAY") {
    return `NIB Building: your rent payment${amountText} for ${where} is due today (${formatDate(dueDate)}). Please pay today to avoid penalties.`;
  }
  return `NIB Building: your rent payment${amountText} for ${where} was due on ${formatDate(dueDate)} and is ${daysOverdue} day${daysOverdue === 1 ? "" : "s"} overdue. Please pay now; penalties may apply.`;
}

/**
 * Finds every payment that needs a reminder today and sends one SMS each.
 * Safe to run more than once a day: each reminder is recorded and never
 * repeated. Failed sends are not recorded, so they are retried on the next run.
 */
export async function runPaymentReminders(now: Date = new Date()) {
  const today = toUtcStartOfDay(now);
  const soonDays = intFromEnv("REMINDER_DAYS_BEFORE_DUE", 3);
  const overdueEvery = intFromEnv("OVERDUE_REMINDER_INTERVAL_DAYS", 7);
  const maxPerRun = intFromEnv("REMINDER_MAX_PER_RUN", 500);

  const candidates: Candidate[] = [];

  // --- 1. Generated bills that are not paid yet -----------------------------
  const bills = await prisma.bill.findMany({
    where: {
      status: { in: ["Pending", "Overdue"] },
      agreement: { status: "Active" },
      tenant: { status: "Active" },
    },
    include: {
      tenant: true,
      agreement: { include: { space: { include: { building: true } } } },
    },
  });

  for (const bill of bills) {
    const space = bill.agreement.space;
    if (!bill.tenant.phone || !space) continue;
    const where = `${space.spaceIdName}, ${space.building.name}`;
    const daysUntilDue = differenceInUtcDays(bill.dueDate, today);
    const amount = Number(bill.totalAmount);

    let type: ReminderType | null = null;
    let key = "";
    let daysOverdue = 0;
    if (daysUntilDue === soonDays) {
      type = "DUE_SOON";
      key = `${bill.id}:DUE_SOON`;
    } else if (daysUntilDue === 0) {
      type = "DUE_TODAY";
      key = `${bill.id}:DUE_TODAY`;
    } else if (daysUntilDue < 0) {
      daysOverdue = -daysUntilDue;
      type = "OVERDUE";
      // First reminder on day 1 overdue, then once every N days.
      key = `${bill.id}:OVERDUE:${Math.floor((daysOverdue - 1) / overdueEvery)}`;
    }
    if (!type) continue;

    candidates.push({
      key,
      targetId: bill.id,
      tenantId: bill.tenantId,
      tenantName: bill.tenant.name,
      buildingId: space.buildingId,
      phone: bill.tenant.phone,
      type,
      message: buildMessage(type, where, bill.dueDate, amount, daysOverdue),
    });
  }

  // --- 2. Next payment date coming up, bill not generated yet ----------------
  const agreements = await prisma.agreement.findMany({
    where: {
      status: "Active",
      tenant: { status: "Active" },
      nextPaymentDueDate: { gte: today },
    },
    include: {
      tenant: true,
      space: { include: { building: true } },
      bills: { select: { billDate: true } },
    },
  });

  for (const agreement of agreements) {
    if (!agreement.tenant.phone || !agreement.space) continue;
    const dueDate = agreement.nextPaymentDueDate;
    if (agreement.endDate && dueDate.getTime() >= agreement.endDate.getTime()) {
      continue;
    }
    const daysUntilDue = differenceInUtcDays(dueDate, today);
    const type: ReminderType | null =
      daysUntilDue === soonDays
        ? "DUE_SOON"
        : daysUntilDue === 0
          ? "DUE_TODAY"
          : null;
    if (!type) continue;

    // Skip if a bill for that date already exists (it is handled above).
    const alreadyBilled = agreement.bills.some(
      (b) => toUtcStartOfDay(b.billDate).getTime() === dueDate.getTime(),
    );
    if (alreadyBilled) continue;

    const where = `${agreement.space.spaceIdName}, ${agreement.space.building.name}`;
    candidates.push({
      key: `${agreement.id}:${dueDate.toISOString().slice(0, 10)}:${type}`,
      targetId: agreement.id,
      tenantId: agreement.tenantId,
      tenantName: agreement.tenant.name,
      buildingId: agreement.space.buildingId,
      phone: agreement.tenant.phone,
      type,
      message: buildMessage(type, where, dueDate, null, 0),
    });
  }

  // --- 3. Drop reminders that were already sent ------------------------------
  const sentRows = candidates.length
    ? await prisma.auditLog.findMany({
        where: {
          category: "SMS",
          action: "REMINDER_SENT",
          transactionId: { in: candidates.map((c) => c.key) },
        },
        select: { transactionId: true },
      })
    : [];
  const alreadySent = new Set(sentRows.map((r) => r.transactionId));
  const toSend = candidates
    .filter((c) => !alreadySent.has(c.key))
    .slice(0, maxPerRun);

  // --- 4. Send (a few at a time) and record the successes -------------------
  let sent = 0;
  let failed = 0;
  const CHUNK = 5;
  for (let i = 0; i < toSend.length; i += CHUNK) {
    const chunk = toSend.slice(i, i + CHUNK);
    await Promise.all(
      chunk.map(async (c) => {
        const result = await sendSms(c.phone, c.message);
        if (!result.success) {
          failed++;
          return;
        }
        sent++;
        await prisma.auditLog.create({
          data: {
            category: "SMS",
            action: "REMINDER_SENT",
            targetId: c.targetId,
            targetName: c.tenantName,
            tenantId: c.tenantId,
            tenantName: c.tenantName,
            buildingId: c.buildingId,
            transactionId: c.key,
            metadata: { type: c.type, phone: maskPhone(c.phone) },
          },
        });
      }),
    );
  }

  return {
    checked: candidates.length,
    alreadySent: candidates.length - toSend.length,
    sent,
    failed,
  };
}
