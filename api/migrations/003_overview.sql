-- 003_overview: per-version warnings and cached document overviews.

-- Human-readable warnings found while indexing, e.g. text that looks like instructions to an AI.
ALTER TABLE document_versions ADD COLUMN warnings text[] NOT NULL DEFAULT '{}';

-- One overview per document version. Deleted automatically with the version (new upload
-- replaces it) or the document (user deletes it).
CREATE TABLE document_summaries (
  version_id uuid PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    text NOT NULL,
  citations  jsonb NOT NULL DEFAULT '[]',
  coverage   real NOT NULL, -- share of the document's text the overview was generated from (0..1)
  model      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
