-- Phase 6: FHIR Bulk Data export ($export). The files are encrypted with a key made for each job and
-- wrapped by the master key; when the job expires (24 hours) the files and the key are deleted, so
-- nothing of the export survives. Only the person who asked can poll it or download it.
create table app.export_jobs (
  id_hash bytea primary key,               -- hash of the job id in the status URL
  user_id text not null references app.users(id),
  app text not null,                       -- the app that asked, or "Tessera app"
  types text not null,
  request_url text not null,
  status text not null default 'in-progress' check (status in ('in-progress', 'complete', 'error', 'cancelled', 'expired')),
  progress text not null default '',
  error text,
  key_wrapped bytea,                       -- per-job data key; cleared when the job ends or expires
  requested_at timestamptz not null default now(),
  completed_at timestamptz,
  transaction_time timestamptz
);
grant select, insert on app.export_jobs to tessera_app;
grant update (status, progress, error, key_wrapped, completed_at, transaction_time) on app.export_jobs to tessera_app;

create table app.export_files (
  job_hash bytea not null references app.export_jobs(id_hash),
  name text not null,                      -- Observation-1.ndjson
  type text not null,
  count int not null,
  body_enc bytea not null,
  primary key (job_hash, name)
);
grant select, insert, delete on app.export_files to tessera_app;
