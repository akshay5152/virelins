-- 007_answer_cache: reuse the answer to a question already asked about the same document version.
-- Keyed per user (never shared between users) and per version: a new version or a delete removes
-- the old version, and ON DELETE CASCADE removes its cached answers with it.
CREATE TABLE answer_cache (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  question   text NOT NULL, -- normalised: lower case, single spaces, no trailing punctuation
  status     text NOT NULL CHECK (status IN ('answered', 'not_found')),
  content    text NOT NULL,
  citations  jsonb NOT NULL,
  model      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, version_id, question)
);
