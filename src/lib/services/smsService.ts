import "server-only";

/**
 * Thin SMS gateway client. Everything about the gateway is configured with
 * environment variables, so the real endpoint, field names and any key never
 * live in the code:
 *
 *   SMS_API_URL           e.g. http://172.24.5.20/alert.php   (required)
 *   SMS_API_METHOD        GET | POST                           (default POST)
 *   SMS_BODY_FORMAT       form | json  (POST only)             (default form)
 *   SMS_PHONE_FIELD       name of the phone parameter          (default phone)
 *   SMS_MESSAGE_FIELD     name of the message parameter        (default message)
 *   SMS_EXTRA_PARAMS      extra fixed params, e.g. "key=abc&sender=NIB"
 *   SMS_PHONE_FORMAT      local (0911...) | 251 (251911...) | +251  (default local)
 *   SMS_TIMEOUT_MS        request timeout                      (default 8000)
 *   SMS_ENABLED           set to "false" to switch SMS off
 *
 * sendSms never throws: a gateway problem must never break the action that
 * triggered the message (creating a user, approving a change, ...).
 */

export interface SmsResult {
  success: boolean;
  error?: string;
}

/** Accepts 09..., 9..., 2519..., +2519... and returns the configured format. */
export function formatPhoneForSms(raw: string): string {
  const cleaned = raw.replace(/[^\d+]/g, "");
  const national = cleaned.replace(/^\+?251/, "").replace(/^0/, "");
  if (!/^\d{9}$/.test(national)) return cleaned; // unknown shape: send as typed

  const mode = (process.env.SMS_PHONE_FORMAT || "local").toLowerCase();
  if (mode === "251") return `251${national}`;
  if (mode === "+251") return `+251${national}`;
  return `0${national}`;
}

export function maskPhone(phone: string): string {
  return phone.length < 7 ? "***" : `${phone.slice(0, 4)}***${phone.slice(-3)}`;
}

export async function sendSms(
  phone: string | null | undefined,
  message: string,
): Promise<SmsResult> {
  if ((process.env.SMS_ENABLED || "").toLowerCase() === "false") {
    return { success: false, error: "SMS is disabled." };
  }
  const baseUrl = process.env.SMS_API_URL;
  if (!baseUrl) {
    return { success: false, error: "SMS_API_URL is not configured." };
  }
  if (!phone || !phone.trim()) {
    return { success: false, error: "No phone number." };
  }

  const method = (process.env.SMS_API_METHOD || "POST").toUpperCase();
  const phoneField = process.env.SMS_PHONE_FIELD || "phone";
  const messageField = process.env.SMS_MESSAGE_FIELD || "message";
  const timeoutMs = Number(process.env.SMS_TIMEOUT_MS) || 8000;

  const params = new URLSearchParams(process.env.SMS_EXTRA_PARAMS || "");
  params.set(phoneField, formatPhoneForSms(phone));
  params.set(messageField, message);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response: Response;
    if (method === "GET") {
      const url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${params.toString()}`;
      response = await fetch(url, {
        method: "GET",
        signal: controller.signal,
        cache: "no-store",
      });
    } else if ((process.env.SMS_BODY_FORMAT || "form").toLowerCase() === "json") {
      response = await fetch(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(params.entries())),
        signal: controller.signal,
        cache: "no-store",
      });
    } else {
      response = await fetch(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal: controller.signal,
        cache: "no-store",
      });
    }

    if (!response.ok) {
      // Never log the message itself: it can contain a temporary password.
      console.error(`SMS gateway returned HTTP ${response.status} for ${maskPhone(phone)}`);
      return { success: false, error: `Gateway returned HTTP ${response.status}.` };
    }
    return { success: true };
  } catch (error: any) {
    const reason =
      error?.name === "AbortError"
        ? "SMS gateway timed out."
        : error?.cause?.code || error?.message || "SMS request failed.";
    console.error(`SMS to ${maskPhone(phone)} failed: ${reason}`);
    return { success: false, error: String(reason) };
  } finally {
    clearTimeout(timer);
  }
}
