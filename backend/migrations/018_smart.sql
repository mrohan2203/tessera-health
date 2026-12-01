-- Phase 6: SMART on FHIR standalone launch with a consent screen.
-- An outside app sends the user to /api/smart/authorize; Tessera shows who is asking and for what; the
-- user approves (all or some scopes) or declines; the app swaps a one-time code (PKCE) for a token.
-- Every approval is a grant the user can see and revoke later, which kills its tokens.

create table app.smart_requests (
  id_hash bytea primary key,               -- hash of the request id the browser carries; the id is never stored
  app_id text not null,
  redirect_uri text not null,
  scope text not null,                     -- requested, already narrowed to what the app is approved for
  state text not null,
  challenge text not null,                 -- PKCE S256 code challenge
  created_at timestamptz not null default now(),
  user_id text references app.users(id),   -- who decided
  decision text check (decision in ('approved', 'declined')),
  granted_scope text,
  code_hash bytea unique,                  -- one-time authorization code, hashed
  code_expires_at timestamptz,
  code_used_at timestamptz,
  grant_id bigint
);
grant select, insert on app.smart_requests to tessera_app;
grant update (user_id, decision, granted_scope, code_hash, code_expires_at, code_used_at, grant_id) on app.smart_requests to tessera_app;
grant delete on app.smart_requests to tessera_app;   -- expired, undecided requests are cleared

create table app.smart_grants (
  id bigserial primary key,
  user_id text not null references app.users(id),
  app_id text not null,
  scopes text not null,
  granted_at timestamptz not null default now(),
  revoked_at timestamptz
);
grant select, insert on app.smart_grants to tessera_app;
grant update (revoked_at) on app.smart_grants to tessera_app;
grant usage on sequence app.smart_grants_id_seq to tessera_app;

alter table app.fhir_tokens add column grant_id bigint references app.smart_grants(id);
