-- 006_conversations_per_document: every conversation now belongs to one document.
-- Conversations created before this were across all documents and can't be assigned to one,
-- so they are removed. Deleting a document now deletes its conversations too.
DELETE FROM conversations;
ALTER TABLE conversations
  ADD COLUMN document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE;
CREATE INDEX conversations_document_idx ON conversations (user_id, document_id, updated_at DESC);
