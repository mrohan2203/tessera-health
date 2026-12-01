-- Phase 7: which kind of deployment this database belongs to, written once by the first migrate run.
-- The API refuses to start, and the seed refuses to run, when the settings say otherwise, so a
-- staging configuration can never put synthetic patients into a production database.
create table public.deployment (
  singleton boolean primary key default true check (singleton),
  kind text not null check (kind in ('development', 'staging', 'production')),
  marked_at timestamptz not null default now()
);
grant select on public.deployment to tessera_app;
