-- 002_chat: conversations and messages.
--
-- Answers contain text taken from documents (the answer itself and the quoted citations).
-- message_sources records which documents each answer used, so deleting a document can
-- scrub every answer derived from it (see routes/documents.ts).

CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations (user_id, updated_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  -- answered: grounded answer with citations
  -- not_found: the documents don't contain the answer
  -- removed: a source document was deleted, so the answer was erased
  status          text NOT NULL DEFAULT 'answered'
                  CHECK (status IN ('answered', 'not_found', 'removed')),
  content         text NOT NULL,
  citations       jsonb NOT NULL DEFAULT '[]',
  model           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);

CREATE TABLE message_sources (
  message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, document_id)
);
CREATE INDEX message_sources_document_idx ON message_sources (document_id);

-- Keyword search also covers the section heading, so "payment milestones" matches a table
-- under the heading "Payment terms" even when the table itself never says "payment".
DROP INDEX chunks_tsv_idx;
ALTER TABLE chunks DROP COLUMN tsv;
ALTER TABLE chunks ADD COLUMN tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading, '') || ' ' || content)) STORED;
CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);
