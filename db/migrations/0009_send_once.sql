-- A text goes out once. "sending" is the claim: the first approve takes it before anything is sent, so a
-- second tap finds it taken. It becomes "sent" when the provider accepts it, or goes back to "approved"
-- when the provider refuses it. When the answer never comes, it stays "sending" and the owner decides.
-- send_id names one attempt, so a late answer can only settle the attempt it belongs to.
alter table drafts drop constraint drafts_status_check;
alter table drafts add constraint drafts_status_check check (status in ('pending', 'approved', 'sending', 'rejected', 'sent'));
alter table drafts add column sending_since timestamptz, add column send_id uuid;
alter table drafts add constraint drafts_sending_check check (
  (status = 'sending') = (sending_since is not null) and (status = 'sending') = (send_id is not null));
