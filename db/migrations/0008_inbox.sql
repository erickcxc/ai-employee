-- Where Mike's inbox lives: an email is stored here first, then sorted.
--   inboxes  the connected mailbox: its address and read token (both encrypted) and how far Mike has read
--   emails   one row per incoming email, sender, subject and body encrypted. A row with no outcome is
--            waiting to be sorted, so this table is also the work queue.
-- Business mail includes banks, payroll and accountants, so only the owner reads it: app_team has no
-- grant and no policy on either table. The mailbox itself is never changed.

create table inboxes (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null unique references businesses(id),
  provider text not null check (provider in ('gmail')),
  address_enc text not null,
  address_hash text not null,
  token_enc text not null,
  cursor text not null,
  watch_until timestamptz not null,
  synced_at timestamptz not null default now(),
  -- Mike never reads mail from before this.
  connected_at timestamptz not null default now(),
  failing_since timestamptz
);

create table emails (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  -- Set only when the mailbox provider verified the sender and exactly one customer has that address.
  customer_id uuid references customers(id),
  external_id text not null,
  received_at timestamptz not null,
  from_hash text,
  from_enc text not null,
  subject_enc text not null,
  body_enc text not null,
  sender_verified boolean not null,
  automated boolean not null,
  in_spam boolean not null,
  truncated boolean not null,
  attachments int not null default 0,
  attempts int not null default 0,
  claimed_at timestamptz,
  kind text,
  outcome text check (outcome in ('reply', 'needs_you', 'no_reply', 'spam')),
  urgent boolean not null default false,
  handled_at timestamptz,
  unique (business_id, external_id),
  check ((kind is null) = (outcome is null)),
  check (customer_id is null or sender_verified)
);

create index emails_waiting on emails (business_id, received_at) where outcome is null;
create index emails_customer on emails (customer_id);

-- Finds the customer behind an address. SQL cannot decrypt email_enc, so rows from before this
-- migration stay empty until the app, which holds the key, fills them in.
alter table customers add column email_hash text;
create index customers_email_hash on customers (business_id, email_hash);
-- Matching and deletion both depend on the hash, so neither is written without the other. This
-- looks only at writes to those two: rows still to be filled in can be edited in every other way.
create function customer_email_hashed() returns trigger language plpgsql as $$
begin
  if (new.email_enc is null) <> (new.email_hash is null) then
    raise exception 'a customer email and its email_hash are written together';
  end if;
  return new;
end $$;
create trigger customers_email_hashed before insert or update of email_enc, email_hash on customers for each row execute function customer_email_hashed();

do $$
declare t text;
begin
  foreach t in array array['inboxes', 'emails'] loop
    execute format('create trigger %I_audit after insert or update or delete on %I for each row execute function audit_row()', t, t);
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy own on %I for all to app_owner, app_agent using (business_id = app_business()) with check (business_id = app_business())', t);
  end loop;
end $$;

-- Mike stores an email unsorted, and can only tie it to a customer of the same business
-- whose address it came from.
create policy agent_stores_unsorted on emails as restrictive for insert to app_agent
  with check (outcome is null and attempts = 0 and handled_at is null
    and (customer_id is null or exists (select 1 from customers c where c.id = customer_id and c.business_id = app_business() and c.email_hash = from_hash)));

grant select, insert, update, delete on inboxes to app_owner;
grant select, delete on emails to app_owner;
grant update (handled_at) on emails to app_owner;
grant select, update (cursor, watch_until, synced_at, failing_since) on inboxes to app_agent;
grant select, insert, update (attempts, claimed_at, kind, outcome, urgent) on emails to app_agent;

-- Retention: the system role removes old email that belongs to no customer, and reads nothing else of it.
grant select (id, customer_id, received_at), delete on emails to app_system;
create policy system_retention on emails for all to app_system using (customer_id is null);
