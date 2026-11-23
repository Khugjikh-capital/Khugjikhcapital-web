-- Loan documents are now uploaded browser → Storage via signed upload URLs
-- (POST /api/v1/applications/upload-urls). A signed URL can't cap the file
-- size or type itself, so enforce it on the private bucket. The API still
-- re-checks size + magic bytes before an application is saved.
update storage.buckets
set
  file_size_limit = 10485760, -- 10 MB per file
  allowed_mime_types = array['application/pdf', 'image/jpeg', 'image/png']
where id = 'loan-documents';
