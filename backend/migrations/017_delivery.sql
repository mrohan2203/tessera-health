-- Phase 6: delivering the outbox.
-- A message to a role fans out to one delivery per person, so a retry never re-sends to someone who
-- already got it. Addresses are looked up at send time and never stored here or in the audit log.

-- Staff contact details for pager, email and SMS. Staff contact details are not health data.
alter table app.users add column email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$');
alter table app.users add column sms text check (sms is null or sms ~ '^\+[1-9][0-9]{7,14}$');   -- E.164; pager and SMS
grant update (email, sms) on app.users to tessera_app;

alter table app.outbox add column expanded_at timestamptz;   -- recipients worked out
grant update (expanded_at) on app.outbox to tessera_app;

create table app.deliveries (
  id bigserial primary key,
  outbox_id bigint not null references app.outbox(id),
  recipient text not null,                 -- a user id, or patient:<token>
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'skipped')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,                         -- provider error code only, never an address
  provider_ref text,                       -- the provider's message id
  sent_at timestamptz,
  unique (outbox_id, recipient)
);
create index deliveries_due on app.deliveries (next_attempt_at) where status = 'pending';
grant select, insert on app.deliveries to tessera_app;
grant update (status, attempts, next_attempt_at, last_error, provider_ref, sent_at) on app.deliveries to tessera_app;
grant usage on sequence app.deliveries_id_seq to tessera_app;

-- A patient's mobile number for an SMS, for the delivery worker only. The patients table stays behind
-- row-level security; this hands out one encrypted number (and the wrapped key to open it) by token,
-- and only when the caller has identified itself as the delivery worker.
create function app.message_contact(p_token text) returns table (dek_wrapped bytea, phone_enc bytea)
  language sql stable security definer set search_path = app, pg_temp as $$
  select p.dek_wrapped, p.phone_enc from app.patients p
  where p.token = p_token and current_setting('app.role', true) = 'system-messaging'
$$;
revoke all on function app.message_contact(text) from public;
grant execute on function app.message_contact(text) to tessera_app;
