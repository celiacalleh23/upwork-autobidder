-- Additive only. Existing letters and proposal rows are left as they are.
-- Applied at runtime for databases created before these columns (see ADDED_COLUMNS in src/index.ts).
ALTER TABLE proposals ADD COLUMN mcp_result TEXT;
ALTER TABLE proposals ADD COLUMN retried_at TEXT;
