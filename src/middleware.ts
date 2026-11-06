import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth";

const PUBLIC_PATHS = [
  "/login",
  "/api/auth/login",
  "/robots.txt",
  "/manifest.json",
  "/icon.svg",
  "/icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-icon.png",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
  "/favicon-32x32.png",
];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Allow Next.js static assets and public auth login route
  if (
    pathname.startsWith("/_next/") ||
    pathname === "/favicon.ico" ||
    PUBLIC_PATHS.includes(pathname)
  ) {
    const res = NextResponse.next();
    res.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive, nosnippet");
    return res;
  }

  // Block suspicious automated user-agents (scrapers / external bots) immediately
  const ua = (req.headers.get("user-agent") || "").toLowerCase();
  if (
    ua.includes("gptbot") ||
    ua.includes("claudebot") ||
    ua.includes("ccbot") ||
    ua.includes("bytespider") ||
    ua.includes("perplexitybot")
  ) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const isValid = await verifySessionToken(token);

  if (!isValid) {
    // Return 401 JSON for API endpoints
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Unauthorized. Valid session required." },
        {
          status: 401,
          headers: { "X-Robots-Tag": "noindex, nofollow" },
        }
      );
    }

    // Redirect browser visitors to /login
    const loginUrl = req.nextUrl.clone();
    loginUrl.pathname = "/login";
    return NextResponse.redirect(loginUrl);
  }

  const res = NextResponse.next();
  res.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive, nosnippet");
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
