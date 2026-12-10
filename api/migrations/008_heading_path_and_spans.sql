-- 008: heading paths on chunks, and a sentence-level index pointing at them ("search small,
-- answer big"). Both are filled for documents uploaded from now on; older documents keep
-- working with chunk-level search and gain the sentence index when re-uploaded.

ALTER TABLE chunks ADD COLUMN heading_path text;

-- Short spans of a chunk (two sentences of text, or a table's header plus one row), embedded on
-- their own. A key sentence surrounded by routine text matches a question far better alone than
-- inside a 1,100-character chunk; the model still gets the whole parent chunk.
-- Deleting a version (new upload) or document deletes its chunks, and with them their spans.
CREATE TABLE chunk_spans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chunk_id    uuid NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_id  uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  content     text NOT NULL,
  embedding   vector(384) NOT NULL
);
CREATE INDEX chunk_spans_chunk_idx     ON chunk_spans (chunk_id);
CREATE INDEX chunk_spans_version_idx   ON chunk_spans (version_id);
CREATE INDEX chunk_spans_embedding_idx ON chunk_spans USING hnsw (embedding vector_cosine_ops);
