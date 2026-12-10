-- 001_init: users, documents (with versions) and searchable chunks.
--
-- Design notes
-- * Every row that holds user content carries user_id, and every query filters on it.
-- * A "document" is the logical file (e.g. "Leave Policy.pdf"). Each upload of it is a
--   "document_version". Only documents.current_version_id is ever searched, so an old
--   version can never leak into an answer.
-- * ON DELETE CASCADE everywhere: deleting a user, a document or a version removes all
--   chunks and embeddings derived from it in the same statement.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));

CREATE TABLE documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name               text NOT NULL,
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- Uploading a file with the same name as an existing document creates a new version of it.
CREATE UNIQUE INDEX documents_user_name_unique ON documents (user_id, lower(name));

CREATE TABLE document_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  filename    text NOT NULL,
  mime_type   text NOT NULL,
  size_bytes  integer NOT NULL,
  sha256      text NOT NULL,
  page_count  integer,
  status      text NOT NULL DEFAULT 'processing'
              CHECK (status IN ('processing', 'ready', 'failed')),
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);
CREATE INDEX document_versions_user_idx ON document_versions (user_id);

ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES document_versions(id) ON DELETE SET NULL;

CREATE TABLE chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id  uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL,
  page_start  integer,
  page_end    integer,
  kind        text NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'table')),
  heading     text,
  content     text NOT NULL,
  -- 384 dims = local all-MiniLM-L6-v2 / bge-small embeddings
  embedding   vector(384) NOT NULL,
  -- keyword search, combined with vector search for hybrid retrieval
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX chunks_user_idx      ON chunks (user_id);
CREATE INDEX chunks_version_idx   ON chunks (version_id);
CREATE INDEX chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunks_tsv_idx       ON chunks USING gin (tsv);
