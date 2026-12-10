-- 005_restore_document_summaries: the document overview feature was brought back after
-- 004 removed it. Same table as in 003; IF NOT EXISTS keeps databases that never ran 004 working.
CREATE TABLE IF NOT EXISTS document_summaries (
  version_id uuid PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    text NOT NULL,
  citations  jsonb NOT NULL DEFAULT '[]',
  coverage   real NOT NULL, -- share of the document's text the overview was generated from (0..1)
  model      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
