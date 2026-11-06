/**
 * Zero-dependency Web Crypto (HMAC-SHA256) authentication utilities.
 * Runs natively in both Vercel Edge Middleware and Next.js Server Routes.
 */

export const SESSION_COOKIE_NAME = "pb_auth_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 days

function getSigningSecret(): string {
  const secret = process.env.AUTH_SECRET || process.env.APP_ACCESS_PASSCODE;
  if (secret && secret.trim().length >= 8) {
    return secret.trim();
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SECURITY ERROR: AUTH_SECRET and APP_ACCESS_PASSCODE must be set in production."
    );
  }
  return "dev-only-local-fallback-secret-do-not-use-in-prod";
}

export function isAuthConfigured(): boolean {
  const passcode = process.env.APP_ACCESS_PASSCODE?.trim();
  return Boolean(passcode && passcode.length > 0 && passcode !== "[SENSITIVE]");
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);

  if (aBytes.length !== bBytes.length) {
    let diff = aBytes.length ^ bBytes.length;
    for (let i = 0; i < aBytes.length; i++) {
      diff |= aBytes[i] ^ (bBytes[i % Math.max(1, bBytes.length)] || 0);
    }
    return false;
  }

  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

async function hmacSha256Hex(message: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(message)
  );
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Creates a signed session token: `${expiresAtUnix}.${hmacHex}`
 */
export async function createSessionToken(): Promise<{
  token: string;
  maxAge: number;
}> {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = `owner:${expiresAt}`;
  const sig = await hmacSha256Hex(payload, getSigningSecret());
  return {
    token: `${expiresAt}.${sig}`,
    maxAge: SESSION_TTL_SECONDS,
  };
}

/**
 * Verifies a signed session token from cookie.
 */
export async function verifySessionToken(
  token: string | undefined | null
): Promise<boolean> {
  // In local development, if APP_ACCESS_PASSCODE is not set yet, allow local preview
  // while showing a clear banner in the UI. In production on Vercel, always enforce auth.
  if (!isAuthConfigured() && process.env.NODE_ENV !== "production") {
    return true;
  }

  if (!token || typeof token !== "string") {
    return false;
  }

  const parts = token.split(".");
  if (parts.length !== 2) {
    return false;
  }

  const [expiresAtStr, providedSig] = parts;
  const expiresAt = Number(expiresAtStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
    return false;
  }

  try {
    const payload = `owner:${expiresAt}`;
    const expectedSig = await hmacSha256Hex(payload, getSigningSecret());
    return constantTimeEqual(providedSig, expectedSig);
  } catch {
    return false;
  }
}
