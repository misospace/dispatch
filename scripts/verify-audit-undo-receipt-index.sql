-- #1857: the undo receipt lookup (#1738) seeks AuditLog by (issueId, action)
-- with "createdAt" DESC. This check proves the composite index exists with
-- exactly those columns in that order and the descending sort direction, so a
-- migration that silently dropped the index or reversed the direction fails CI.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_class tbl ON tbl.oid = i.indrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'AuditLog'
      AND idx.relname = 'AuditLog_issueId_action_createdAt_idx'
      AND i.indisvalid
      AND i.indnatts = 3
      AND strpos(pg_get_indexdef(idx.oid), '("issueId", "action", "createdAt" DESC)') > 0
  ) THEN
    RAISE EXCEPTION 'AuditLog_issueId_action_createdAt_idx is missing, has the wrong columns, or the wrong sort direction';
  END IF;
END
$$;