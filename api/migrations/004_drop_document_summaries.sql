-- 004_drop_document_summaries: the document overview feature was removed; drop its cache.
-- (Overviews were derived from document text, so nothing is lost that the documents don't hold.)
DROP TABLE IF EXISTS document_summaries;
