-- What a DMR or NXDN site's channels are numbered, and a DMR site's colour code:
-- chosen by their supporters (names.ts), so kept as text as those values are.
-- '' where no one has said.
ALTER TABLE sites ADD COLUMN color_code TEXT NOT NULL DEFAULT '';
ALTER TABLE site_freqs ADD COLUMN channel TEXT NOT NULL DEFAULT '';
