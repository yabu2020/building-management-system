import crypto from "crypto";
import { NextResponse, type NextRequest } from "next/server";

/** Standard JSON error body used by every T24 endpoint. */
export function t24Error(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return NextResponse.json(
    { success: false, code, message, ...extra },
    { status },
  );
}

/**
 * Server-to-server authentication for the T24 integration.
 * The T24 side must send the shared secret in the `x-api-key` header.
 * Returns a ready-made error response when the request is not allowed,
 * or `null` when the caller is authenticated.
 */
export function authenticateT24Request(
  request: NextRequest,
): NextResponse | null {
  const expectedKey = process.env.T24_API_KEY;
  if (!expectedKey) {
    console.error("T24 API: T24_API_KEY is not configured.");
    return t24Error(
      503,
      "SERVICE_NOT_CONFIGURED",
      "The service is not configured.",
    );
  }

  const providedKey = request.headers.get("x-api-key") ?? "";

  // Hash both values so the comparison is constant-time and length-safe.
  const expectedHash = crypto.createHash("sha256").update(expectedKey).digest();
  const providedHash = crypto.createHash("sha256").update(providedKey).digest();

  if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
    return t24Error(401, "UNAUTHORIZED", "Invalid or missing API key.");
  }
  return null;
}