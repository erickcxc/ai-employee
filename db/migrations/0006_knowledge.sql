-- What Mike knows about the business, so he can answer policy questions from a source instead of a guess.
--   knowledge_docs     one row per source document (a markdown file, the fact sheet, or an owner decision)
--   knowledge_chunks   one row per section, with full-text vectors and an optional embedding
--   policy_decisions   standing rules the owner states ("no gas work, refer out"). Mike only proposes;
--                      the owner confirms. A confirmed rule becomes a knowledge doc, decision/<id>
--   retrieval_log      every search: what was asked (encrypted), what came back, whether Mike abstained
-- Prices never live here as answers: a chunk with a dollar amount is tagged no_quote and dropped when a
-- question asks a price. Ingest runs as the admin role; the app roles read, and only the owner confirms.

create extension if not exists vector;

create table knowledge_docs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  source text not null,
  title text not null,
  content_hash text,
  status text not null default 'current' check (status in ('current', 'expired')),
  effective_from date,
  updated_at timestamptz not null default now(),
  unique (business_id, source)
);

create table knowledge_chunks (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  doc_id uuid not null references knowledge_docs(id) on delete cascade,
  ord int not null,
  heading text not null,
  body text not null,
  no_quote boolean not null default false,
  embedding vector(1536),
  embed_model text,
  heading_tsv tsvector generated always as (to_tsvector('english', heading)) stored,
  body_tsv tsvector generated always as (to_tsvector('english', body)) stored,
  unique (doc_id, ord)
);

create index knowledge_chunks_heading_tsv on knowledge_chunks using gin (heading_tsv);
create index knowledge_chunks_body_tsv on knowledge_chunks using gin (body_tsv);
create index knowledge_chunks_embedding on knowledge_chunks using hnsw (embedding vector_cosine_ops);
create index knowledge_chunks_doc on knowledge_chunks (doc_id);

create table policy_decisions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  topic text not null,
  topic_key text not null,
  decision text not null,
  status text not null default 'proposed' check (status in ('proposed', 'confirmed', 'rejected')),
  supersedes uuid references policy_decisions(id),
  source_text text,
  proposed_by text not null,
  decided_by uuid references people(id),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

-- The rules in force: confirmed, and not replaced by a later confirmed rule. Read as the caller, so
-- row-level security still scopes it to one business.
create view current_decisions with (security_invoker = true) as
  select d.* from policy_decisions d
  where d.status = 'confirmed'
    and not exists (select 1 from policy_decisions n where n.supersedes = d.id and n.status = 'confirmed');

create table retrieval_log (
  id bigserial primary key,
  business_id uuid not null references businesses(id),
  -- Set when the question came from a customer's message, so deleting the customer deletes it too.
  customer_id uuid references customers(id),
  at timestamptz not null default now(),
  actor text not null,
  query_enc text not null,
  mode text not null check (mode in ('hybrid', 'lexical')),
  chunk_ids uuid[] not null default '{}',
  scores jsonb,
  abstained boolean not null,
  latency_ms int,
  error text
);

alter table drafts add column sources jsonb;
alter table drafts add column overridden text[];

create trigger knowledge_docs_audit after insert or update or delete on knowledge_docs for each row execute function audit_row();
create trigger policy_decisions_audit after insert or update or delete on policy_decisions for each row execute function audit_row();

do $$
declare t text;
begin
  foreach t in array array['knowledge_docs', 'knowledge_chunks', 'policy_decisions', 'retrieval_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy own on %I for all to app_owner, app_team, app_agent using (business_id = app_business()) with check (business_id = app_business())', t);
  end loop;
end $$;

-- Mike may only propose a rule, under his own name; confirming is the owner's.
create policy agent_proposes_only on policy_decisions as restrictive for insert to app_agent
  with check (status = 'proposed' and decided_by is null and decided_at is null and supersedes is null and proposed_by like 'agent:%');
-- The owner writes knowledge only by confirming a rule: one current doc per confirmed rule, with one
-- chunk (ord 0), and can only expire a decision doc, never revive one. Ingested docs are not theirs.
create policy owner_decision_docs on knowledge_docs as restrictive for insert to app_owner
  with check (status = 'current' and exists (select 1 from policy_decisions p where source = 'decision/' || p.id and p.status = 'confirmed'));
create policy owner_expires_decision_docs on knowledge_docs as restrictive for update to app_owner
  using (source like 'decision/%') with check (status = 'expired');
create policy owner_decision_chunks on knowledge_chunks as restrictive for insert to app_owner
  with check (ord = 0 and exists (select 1 from knowledge_docs d where d.id = doc_id and d.source like 'decision/%'));
-- A search can only be tied to a customer of the same business.
create policy agent_logs_own_customers on retrieval_log as restrictive for insert to app_agent
  with check (customer_id is null or exists (select 1 from customers c where c.id = customer_id and c.business_id = app_business()));
-- Deleting a customer deletes the searches their messages started; no other log row can be deleted.
create policy owner_deletes_customer_searches on retrieval_log as restrictive for delete to app_owner using (customer_id is not null);

grant select on knowledge_docs, knowledge_chunks, policy_decisions, current_decisions to app_owner, app_team, app_agent;
grant select, delete on retrieval_log to app_owner;
grant insert on knowledge_docs, knowledge_chunks to app_owner;
grant update (status, updated_at) on knowledge_docs to app_owner;
grant update (status, supersedes, decided_by, decided_at) on policy_decisions to app_owner;
grant insert on policy_decisions to app_agent;
grant insert on retrieval_log to app_agent;
grant usage on sequence retrieval_log_id_seq to app_agent;

-- Retention: the system role removes old search logs, in every business, and reads nothing else of them.
grant select (id, at), delete on retrieval_log to app_system;
create policy system_retention on retrieval_log for all to app_system using (true);
