import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth";

function getSupabaseAdmin() {
  const url = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URLSUPABASE_URL
  )?.trim();
  const serviceKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY
  )?.trim();
  if (!url || !serviceKey || url === "[SENSITIVE]" || serviceKey === "[SENSITIVE]") {
    return null;
  }

  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

const OWNER_ID = process.env.OWNER_USER_ID?.trim() || "primary-owner";

export async function GET(req: NextRequest) {
  const sessionCookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!(await verifySessionToken(sessionCookie))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return NextResponse.json({
      cloudEnabled: false,
      state: null,
    });
  }

  const { data, error } = await supabase
    .from("planner_snapshots")
    .select("state_json, updated_at")
    .eq("owner_id", OWNER_ID)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { cloudEnabled: true, error: error.message },
      { status: 500 }
    );
  }

  return NextResponse.json({
    cloudEnabled: true,
    state: data?.state_json || null,
    updatedAt: data?.updated_at || null,
  });
}

export async function POST(req: NextRequest) {
  const sessionCookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!(await verifySessionToken(sessionCookie))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return NextResponse.json({
      cloudEnabled: false,
      saved: false,
    });
  }

  try {
    const body = await req.json();
    if (!body?.state || typeof body.state !== "object") {
      return NextResponse.json({ error: "Invalid state" }, { status: 400 });
    }

    const updatedAt = new Date().toISOString();
    const { error } = await supabase.from("planner_snapshots").upsert(
      {
        owner_id: OWNER_ID,
        state_json: body.state,
        updated_at: updatedAt,
      },
      { onConflict: "owner_id" }
    );

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({
      cloudEnabled: true,
      saved: true,
      updatedAt,
    });
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
}
