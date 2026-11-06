import { NextRequest, NextResponse } from "next/server";
import {
  SESSION_COOKIE_NAME,
  constantTimeEqual,
  createSessionToken,
  isAuthConfigured,
} from "@/lib/auth";

// Simple per-instance rate limiter to protect against automated brute-force attempts
const failedAttempts = new Map<string, { count: number; resetAt: number }>();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 10 * 60 * 1000; // 10 minutes

function getClientIp(req: NextRequest): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown-ip"
  );
}

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const now = Date.now();
  const record = failedAttempts.get(ip);

  if (record && record.resetAt > now && record.count >= MAX_ATTEMPTS) {
    const waitMinutes = Math.ceil((record.resetAt - now) / 60000);
    return NextResponse.json(
      {
        error: `Too many failed attempts. Locked for ${waitMinutes} minute(s).`,
      },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const submittedPasscode =
      typeof body?.passcode === "string" ? body.passcode.trim() : "";

    if (!isAuthConfigured()) {
      if (process.env.NODE_ENV === "production") {
        return NextResponse.json(
          {
            error:
              "Server configuration missing: set APP_ACCESS_PASSCODE and AUTH_SECRET in Vercel Environment Variables.",
          },
          { status: 503 }
        );
      }
      // In local dev without APP_ACCESS_PASSCODE set, allow signing in
      const { token, maxAge } = await createSessionToken();
      const res = NextResponse.json({ ok: true });
      res.cookies.set(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: "strict",
        secure: false,
        path: "/",
        maxAge,
      });
      return res;
    }

    const expectedPasscode = (process.env.APP_ACCESS_PASSCODE || "").trim();

    if (
      !submittedPasscode ||
      !constantTimeEqual(submittedPasscode, expectedPasscode)
    ) {
      // Artificial 450ms delay to slow down automated bots
      await new Promise((r) => setTimeout(r, 450));
      const prevCount = record && record.resetAt > now ? record.count : 0;
      failedAttempts.set(ip, {
        count: prevCount + 1,
        resetAt: now + WINDOW_MS,
      });

      return NextResponse.json(
        { error: "Invalid access passcode." },
        { status: 401 }
      );
    }

    failedAttempts.delete(ip);
    const { token, maxAge } = await createSessionToken();

    const res = NextResponse.json({ ok: true });
    res.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge,
    });
    return res;
  } catch {
    return NextResponse.json(
      { error: "Invalid request payload." },
      { status: 400 }
    );
  }
}
