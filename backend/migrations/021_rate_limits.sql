-- Phase 7: rate limits shared by every API instance. One token bucket per key (kind|who), refilled and
-- spent in a single atomic statement. Unlogged: fast, and a crash only forgets recent counts.
create unlogged table app.rate_buckets (
  k text primary key,
  tokens double precision not null,
  at timestamptz not null,
  ok boolean not null default true
);
grant select, insert, update, delete on app.rate_buckets to tessera_app;
