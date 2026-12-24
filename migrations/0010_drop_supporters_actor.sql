-- Nothing looks supporters up by who they are (a quarantined one's are left out as they're read, names.ts), and each index is
-- a row more to write for each supporter. CREATE INDEX supporters_actor ON supporters (actor) brings it back.
DROP INDEX supporters_actor;
