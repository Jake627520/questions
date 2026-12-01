import crypto from "crypto";
import { ResponseStatus } from "@prisma/client";
import { NextResponse } from "next/server";

/**
 * Anonymous draft continuation.
 * The raw token lives only in an HttpOnly cookie. The database stores SHA-256.
 * publicToken and responseId are not this secret, and knowing an old responseId
 * never mints a new one.
 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const PUBLIC_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

export function generateDraftCapabilityToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashDraftCapability(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function draftCapabilityCookieName(publicToken: string): string {
  const suffix = crypto.createHash("sha256").update(publicToken).digest("hex").slice(0, 16);
  return `sdc_${suffix}`;
}

export function draftCapabilityCookiePath(publicToken: string): string {
  return `/api/public/surveys/${publicToken}`;
}

export function isDraftCapabilityToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

type CookieReader = {
  cookies: { get: (name: string) => { value: string } | undefined };
};

/** Only the survey-scoped HttpOnly cookie counts. Query, JSON, and custom headers are ignored. */
export function readDraftCapabilityCookie(req: CookieReader, publicToken: string): string | null {
  const value = req.cookies.get(draftCapabilityCookieName(publicToken))?.value;
  return isDraftCapabilityToken(value) ? value : null;
}

export type DraftCapabilityRow = {
  surveyId: string;
  status: ResponseStatus;
  createdById: string | null;
  draftCapabilityHash: string | null;
};

export type DraftAccess = "continue" | "deny" | "finalized";

export function classifyDraftAccess(
  response: DraftCapabilityRow | null,
  surveyId: string,
  presentedToken: string | null
): DraftAccess {
  const presentedHash = hashDraftCapability(
    isDraftCapabilityToken(presentedToken) ? presentedToken : "draft-capability-absent"
  );
  const stored = response?.draftCapabilityHash ?? "";
  const storedIsHash = HASH_PATTERN.test(stored);
  const hashesMatch =
    crypto.timingSafeEqual(Buffer.from(presentedHash), Buffer.from(storedIsHash ? stored : presentedHash)) &&
    storedIsHash &&
    isDraftCapabilityToken(presentedToken);

  if (!response || response.surveyId !== surveyId || response.createdById !== null || !hashesMatch) {
    return "deny";
  }
  if (response.status !== ResponseStatus.IN_PROGRESS) return "finalized";
  return "continue";
}

function capabilityCookieOptions(publicToken: string) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: draftCapabilityCookiePath(publicToken),
  };
}

export function setDraftCapabilityCookie(res: NextResponse, publicToken: string, rawToken: string): void {
  if (!isDraftCapabilityToken(rawToken) || !PUBLIC_TOKEN_PATTERN.test(publicToken)) return;
  res.cookies.set(draftCapabilityCookieName(publicToken), rawToken, capabilityCookieOptions(publicToken));
}

export function clearDraftCapabilityCookie(res: NextResponse, publicToken: string): void {
  if (!PUBLIC_TOKEN_PATTERN.test(publicToken)) return;
  res.cookies.set(draftCapabilityCookieName(publicToken), "", {
    ...capabilityCookieOptions(publicToken),
    maxAge: 0,
  });
}

export function draftNotFoundResponse(): NextResponse {
  return NextResponse.json({ error: "找不到該草稿記錄" }, { status: 404 });
}

export class DraftContinuationDeniedError extends Error {
  constructor() {
    super("draft continuation denied");
    this.name = "DraftContinuationDeniedError";
  }
}
