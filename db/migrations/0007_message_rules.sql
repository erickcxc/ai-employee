-- Each business's own style rules for customer texts, on top of the built-in rules (src/review/rules.ts).
--   presets   named rules the owner turns on: no-dashes, no-emojis, no-apology, no-filler, no-recording-notice
--   banned    up to 50 words or phrases the owner never wants in a text ("no worries", a competitor's name)
-- Shape: {"presets": ["no-apology"], "banned": ["no worries"]}. Empty by default, so nothing changes until
-- the owner opts in. The check rejects a mistyped key, an unknown preset, the wrong type, and any banned entry
-- that is not 1 to 80 characters of letters, accents, digits, spaces, hyphens and apostrophes with at least one
-- letter or digit ("#1" or "A+" is refused, not quietly read as "1" or "a"), so a typo fails loudly instead
-- of storing a rule that enforces nothing or something the owner did not write. The owner can update it (existing grant); every change lands in the audit log
-- through the businesses audit trigger (0001_init.sql).

alter table businesses add column message_rules jsonb not null default '{}'::jsonb
  constraint businesses_message_rules_shape check (
    jsonb_typeof(message_rules) = 'object'
    and (message_rules - 'presets' - 'banned') = '{}'::jsonb
    and (not message_rules ? 'presets' or (
      jsonb_typeof(message_rules -> 'presets') = 'array'
      and (message_rules -> 'presets') <@ '["no-dashes", "no-emojis", "no-apology", "no-filler", "no-recording-notice"]'::jsonb))
    and (not message_rules ? 'banned' or (
      jsonb_typeof(message_rules -> 'banned') = 'array'
      and jsonb_array_length(message_rules -> 'banned') <= 50
      -- strict, so a nested array is checked as an array (lax mode would unwrap it and test what is inside)
      and not coalesce(jsonb_path_exists(message_rules,
        'strict $.banned[*] ? (@.type() != "string" || !(@ like_regex "^[[:alnum:][:space:]''\u2019\u0300-\u036f-]{1,80}$") || !(@ like_regex "[[:alnum:]]"))', '{}', true), false)))
    and length(message_rules::text) <= 8000
  );
