-- Voice: outbound AI calls (one row per call the provider placed, with its result) and their
-- transcripts (one per call). Every table is tenant-scoped (forced RLS, standard policy);
-- references to public.person and between the two tables go by (workspace_id, id), so a row can
-- never point at another workspace's person or call. Deleting a person keeps the call (person
-- unlinked); purgePerson deletes their calls and transcripts on erasure.
create table voice_call (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  external_id text not null check (length(external_id) between 1 and 300),
  dispatch_id uuid,
  person_id uuid,
  phone text not null check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  direction text not null default 'outbound' check (direction in ('outbound')),
  status text not null default 'queued' check (status in ('queued', 'ringing', 'in_progress', 'completed', 'failed', 'no_answer', 'busy')),
  ended_reason text check (ended_reason is null or length(ended_reason) <= 200),
  duration_secs integer check (duration_secs is null or duration_secs >= 0),
  cost_micros bigint check (cost_micros is null or cost_micros >= 0),
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index voice_call_ws_id_uq on voice_call (workspace_id, id);
create unique index voice_call_ws_provider_external_uq on voice_call (workspace_id, provider, external_id);
create index voice_call_ws_person_idx on voice_call (workspace_id, person_id, created_at desc);
alter table voice_call enable row level security;
alter table voice_call force row level security;
create policy voice_call_tenant on voice_call as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table voice_transcript (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  call_id uuid not null,
  person_id uuid,
  body text not null default '' check (length(body) <= 200000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, call_id) references voice_call (workspace_id, id) on delete cascade,
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index voice_transcript_ws_id_uq on voice_transcript (workspace_id, id);
create unique index voice_transcript_ws_call_uq on voice_transcript (workspace_id, call_id);
create index voice_transcript_ws_person_idx on voice_transcript (workspace_id, person_id);
alter table voice_transcript enable row level security;
alter table voice_transcript force row level security;
create policy voice_transcript_tenant on voice_transcript as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
