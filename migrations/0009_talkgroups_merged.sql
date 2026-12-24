-- Talkgroups by the one they were merged into: where a talkgroup is heard includes theirs (read.ts getTalkgroups).
CREATE INDEX talkgroups_merged ON talkgroups (merged_into) WHERE merged_into IS NOT NULL;
