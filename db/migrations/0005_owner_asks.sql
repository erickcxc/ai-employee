-- Texts the owner asks Mike to write. The owner's words are kept on the draft, so the review and the
-- owner see what was asked next to what Mike wrote. To check a draft against the conversation, Mike
-- reads the customer's text thread; he still cannot write to it, only the send step does.
alter table drafts add column owner_ask text;

grant select on messages to app_agent;
