-- Phase 7: replies to appointment-reminder texts. Amazon SNS posts each inbound SMS to the API; a reply
-- of C (or CONFIRM, YES, Y) confirms the appointment the last reminder to that number was about.
-- Phone numbers are never stored: each sent SMS keeps only a keyed hash of its number, so a reply can be
-- matched to it.

alter table app.outbox add column ref text;                    -- what the message is about, e.g. appts|<key>
alter table app.deliveries add column addr_idx bytea;          -- keyed hash (blind index) of the SMS number
grant update (addr_idx) on app.deliveries to tessera_app;
create index deliveries_addr on app.deliveries (addr_idx) where addr_idx is not null;

-- Inbound messages: kept to recognise replays (SNS message id) and to show what happened; the text of a
-- reply is not kept, only what it was understood as.
create table app.inbound_sms (
  message_id text primary key,
  received_at timestamptz not null default now(),
  matched_delivery bigint references app.deliveries(id),
  understood text not null                 -- confirm, unknown, no-match
);
grant select, insert on app.inbound_sms to tessera_app;
grant update (understood, matched_delivery) on app.inbound_sms to tessera_app;

-- Confirmations, kept apart from the encrypted appointment record and merged in when it is read. Visible
-- only to someone who can see that appointment (row-level security through app.records).
create table app.appt_confirmations (
  patient_id text not null references app.patients(id),
  appt_key text not null,
  confirmed_at timestamptz not null default now(),
  via text not null default 'SMS',
  primary key (patient_id, appt_key)
);
alter table app.appt_confirmations enable row level security;
create policy confirmations_visible on app.appt_confirmations for select to tessera_app using (
  exists (select 1 from app.records r where r.coll = 'appts' and r.key = appt_confirmations.appt_key and r.patient_id = appt_confirmations.patient_id));
grant select on app.appt_confirmations to tessera_app;

-- The delivery worker's one way in: confirm by patient token and appointment key
create function app.confirm_appointment(p_token text, p_key text) returns boolean
  language plpgsql security definer set search_path = app, pg_temp as $$
declare pid text;
begin
  if current_setting('app.role', true) <> 'system-messaging' then return false; end if;
  select p.id into pid from app.patients p where p.token = p_token;
  if pid is null or not exists (select 1 from app.records r where r.coll = 'appts' and r.key = p_key and r.patient_id = pid) then return false; end if;
  insert into app.appt_confirmations (patient_id, appt_key) values (pid, p_key) on conflict do nothing;
  return true;
end $$;
revoke all on function app.confirm_appointment(text, text) from public;
grant execute on function app.confirm_appointment(text, text) to tessera_app;
