-- Reading a customer's phone, email or address leaves a row in the audit log, like a change does.
-- The app calls this in the same transaction that reads them (src/team/customer.ts). The log itself stays
-- closed to every app role: this function can only add a "view" of a customer in the caller's own business.
-- It takes the same lock and hashes the same fields in the same order as audit_row() in 0001_init.sql, so looks
-- and changes share one chain.
create function log_contact_view(cid uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  prev text;
  ts timestamptz := clock_timestamp();
  bid uuid := app_business();
  nid bigint;
begin
  if not exists (select 1 from customers where id = cid and business_id = bid) then
    raise exception 'no such customer';
  end if;
  perform pg_advisory_xact_lock(7243);
  select hash into prev from audit_log order by id desc limit 1;
  nid := nextval(pg_get_serial_sequence('audit_log', 'id'));
  insert into audit_log (id, business_id, at, actor, action, target_table, target_id, detail, prev_hash, hash)
  values (nid, bid, ts, app_actor(), 'view', 'customers', cid::text, null, prev,
          audit_hash(nid, bid, prev, ts, app_actor(), 'view', 'customers', cid::text, null));
end $$;
revoke all on function log_contact_view(uuid) from public;
grant execute on function log_contact_view(uuid) to app_owner, app_team;
