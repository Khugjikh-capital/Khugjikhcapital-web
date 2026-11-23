import multer from "multer";

import { MAX_IMAGE_SIZE } from "../utils/file-signature.js";

/**
 * In-memory multipart parsing. Files are validated (MIME + magic bytes)
 * in the services before being streamed to Supabase Storage.
 */
export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_SIZE, files: 1, fields: 20 },
});
