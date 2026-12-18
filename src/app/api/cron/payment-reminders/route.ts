import { NextResponse, type NextRequest } from "next/server";
import crypto from "crypto";
import { runPaymentReminders } from "@/lib/payment-reminders";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  // Vercel Cron sends:  Authorization: Bearer <CRON_SECRET>
  const provided = request.headers.get("authorization") ?? "";
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(`Bearer ${secret}`).digest();
  return crypto.timingSafeEqual(a, b);
}

/** GET /api/cron/payment-reminders  - run once a day. */
export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json(
      { success: false, message: "CRON_SECRET is not configured." },
      { status: 503 },
    );
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ success: false, message: "Unauthorized." }, { status: 401 });
  }

  try {
    const summary = await runPaymentReminders();
    return NextResponse.json({ success: true, ...summary });
  } catch (error) {
    console.error("payment-reminders cron failed:", error);
    return NextResponse.json(
      { success: false, message: "Reminder run failed." },
      { status: 500 },
    );
  }
}
