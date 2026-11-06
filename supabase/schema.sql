-- ============================================================================
-- PulseBudget: Debt Payoff & Personal Finance Planner - Supabase Schema
-- Run this in your Supabase SQL Editor to enable Desktop <-> Mobile Cloud Sync.
-- ============================================================================

create table if not exists public.planner_snapshots (
  owner_id text primary key,
  state_json jsonb not null,
  updated_at timestamptz not null default now()
);

-- Enable Row Level Security (RLS) so external anonymous clients have zero access
alter table public.planner_snapshots enable row level security;

-- Only server-side API routes authenticated via your Vercel Edge Session +
-- SUPABASE_SERVICE_ROLE_KEY can read or write snapshots.
create policy "Deny all public anon access"
  on public.planner_snapshots
  for all
  using (false);
