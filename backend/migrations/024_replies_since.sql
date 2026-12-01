-- Phase 8: more SMS replies, and finer "changed since" exports.

-- Replies to an appointment reminder: C confirms, R asks to reschedule, X asks to cancel. Only the latest
-- reply per appointment is kept. Reschedule and cancel are requests: the front desk sees them on the
-- queue and makes the change; a text message never cancels a visit by itself.
alter table app.appt_confirmations rename to appt_replies;
alter table app.appt_replies rename column confirmed_at to replied_at;
alter table app.appt_replies add column kind text not null default 'confirm' check (kind in ('confirm', 'reschedule', 'cancel'));
alter policy confirmations_visible on app.appt_replies rename to replies_visible;

drop function app.confirm_appointment(text, text);
create function app.reply_appointment(p_token text, p_key text, p_kind text) returns boolean
  language plpgsql security definer set search_path = app, pg_temp as $$
declare pid text;
begin
  if current_setting('app.role', true) <> 'system-messaging' then return false; end if;
  if p_kind not in ('confirm', 'reschedule', 'cancel') then return false; end if;
  select p.id into pid from app.patients p where p.token = p_token;
  if pid is null or not exists (select 1 from app.records r where r.coll = 'appts' and r.key = p_key and r.patient_id = pid) then return false; end if;
  insert into app.appt_replies (patient_id, appt_key, kind) values (pid, p_key, p_kind)
    on conflict (patient_id, appt_key) do update set kind = excluded.kind, replied_at = now();
  return true;
end $$;
revoke all on function app.reply_appointment(text, text, text) from public;
grant execute on function app.reply_appointment(text, text, text) to tessera_app;

-- A patient row counts as changed only when its content changes, not when its data key is re-wrapped
-- by a key rotation (which would otherwise make every patient look changed to a _since export).
create or replace function app.touch_patient() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - 'dek_wrapped' - 'updated_at') is distinct from (to_jsonb(old) - 'dek_wrapped' - 'updated_at') then new.updated_at := now();
  else new.updated_at := old.updated_at; end if;
  return new;
end $$;
