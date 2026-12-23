-- Where a supporter's value came from in the recorder that sent it: typed in
-- (user), a file loaded (file), RadioReference (radioReference), the air
-- (air). Kept so what the directory serves can be limited by source later.
-- '' for supporters from before.
ALTER TABLE supporters ADD COLUMN source TEXT NOT NULL DEFAULT '';
