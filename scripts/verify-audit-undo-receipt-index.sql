-- #1857: the undo receipt lookup (#1738) seeks AuditLog by (issueId, action)
-- with "createdAt" DESC. This check proves the composite index exists with
-- exactly those columns in that order and "createdAt" descending, so a
-- migration that silently dropped the index or reversed the direction fails
-- CI. Columns come from pg_index.indkey via pg_attribute and the direction
-- from the DESC bit (bit 0) of pg_index.indoption, because
-- pg_get_indexdef renders the non-reserved keyword "action" unquoted, so a
-- quoted definition-text fragment would never match.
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
      AND (
        SELECT string_agg(att.attname, ',' ORDER BY key.ordinality)
        FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinality)
        JOIN pg_attribute att
          ON att.attrelid = i.indrelid AND att.attnum = key.attnum
      ) = 'issueId,action,createdAt'
      AND (
        SELECT bool_and(
          CASE WHEN o.ordinality = 3 THEN (o.value & 1) = 1 ELSE (o.value & 1) = 0 END
        )
        FROM unnest(i.indoption) WITH ORDINALITY AS o(value, ordinality)
      )
  ) THEN
    RAISE EXCEPTION 'AuditLog_issueId_action_createdAt_idx is missing, has the wrong columns, or the wrong sort direction';
  END IF;
END
$$;