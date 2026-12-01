-- Phase 7: SMART refresh tokens, and "changed since" for bulk exports.

-- A refresh token lets an app the hospital allowed to stay connected (offline_access) get new one-hour
-- tokens without sending the user back through consent, for at most 30 days from the approval. Each use
-- swaps it for a new one; presenting a spent token again revokes the whole connection.
create table app.smart_refresh (
  token_hash bytea primary key,
  grant_id bigint not null references app.smart_grants(id),
  user_id text not null references app.users(id),
  app_id text not null,
  scopes text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz
);
grant select, insert on app.smart_refresh to tessera_app;
grant update (used_at, revoked_at) on app.smart_refresh to tessera_app;

-- When a patient's directory row last changed (records already carry updated_at)
alter table app.patients add column updated_at timestamptz not null default now();
create function app.touch_patient() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
create trigger patients_touch before update on app.patients for each row execute function app.touch_patient();
