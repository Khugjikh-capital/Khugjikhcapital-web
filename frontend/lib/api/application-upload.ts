// Loan application submit in two small JSON calls + direct Storage upload.
// File bytes never pass through the API: Vercel functions reject request
// bodies over 4.5 MB, while phone photos of documents are often 2–5 MB each.
import { createClient } from "@/lib/supabase/client";
import { api } from "./client";

export const MAX_DOCUMENT_SIZE = 10 * 1024 * 1024;
export const MAX_TOTAL_DOCUMENT_SIZE = 50 * 1024 * 1024;

const LOAN_DOCUMENTS_BUCKET = "loan-documents";

const TYPE_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

const ALLOWED_TYPES = new Set(Object.values(TYPE_BY_EXTENSION));

function documentType(file: File) {
  if (ALLOWED_TYPES.has(file.type)) return file.type;

  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  return TYPE_BY_EXTENSION[extension] ?? file.type;
}

function formatMb(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Picks `document-<i>` files from the form, in the product's order. */
export function collectDocuments(formData: FormData, count: number) {
  const files: File[] = [];

  for (let index = 0; index < count; index += 1) {
    const value = formData.get(`document-${index}`);
    files.push(value instanceof File ? value : new File([], ""));
  }

  return files;
}

/** Client-side check so the user sees a clear message before anything is sent. */
export function validateDocuments(files: File[], names: string[]): string | null {
  let total = 0;

  for (const [index, file] of files.entries()) {
    const name = names[index] ?? `Баримт ${index + 1}`;

    if (file.size === 0) return `"${name}" файлыг оруулна уу.`;

    if (!ALLOWED_TYPES.has(documentType(file))) {
      return `"${name}" файл PDF, JPG эсвэл PNG байх ёстой.`;
    }

    if (file.size > MAX_DOCUMENT_SIZE) {
      return `"${name}" файл ${formatMb(file.size)} байна. Нэг файл 10 MB-аас ихгүй байх ёстой.`;
    }

    total += file.size;
  }

  if (total > MAX_TOTAL_DOCUMENT_SIZE) {
    return `Файлуудын нийт хэмжээ ${formatMb(total)} байна. 50 MB-аас ихгүй байх ёстой.`;
  }

  return null;
}

type UploadUrlsResponse = {
  uploadTicket: string;
  uploads: { index: number; path: string; token: string }[];
};

export type SubmitApplicationResult =
  | { ok: true; applicationId: string }
  | { ok: false; error: string };

export async function submitApplication({
  fields,
  files,
  turnstileToken,
}: {
  fields: Record<string, string>;
  files: File[];
  turnstileToken: string;
}): Promise<SubmitApplicationResult> {
  // 1. Turnstile + IP limit → one signed upload URL per document.
  const urls = await api<UploadUrlsResponse>("/applications/upload-urls", {
    method: "POST",
    headers: { "X-Turnstile-Token": turnstileToken },
    body: {
      loanType: fields.loanType ?? "",
      amount: fields.amount ?? "",
      term: fields.term ?? "",
      files: files.map((file, index) => ({
        index,
        type: documentType(file),
        size: file.size,
        name: file.name,
      })),
    },
  });

  if (urls.error !== null) {
    return { ok: false, error: urls.error };
  }

  // 2. Browser → Supabase Storage directly.
  const storage = createClient().storage.from(LOAN_DOCUMENTS_BUCKET);

  const uploadErrors = await Promise.all(
    urls.data.uploads.map(async ({ index, path, token }) => {
      const file = files[index];
      const { error } = await storage.uploadToSignedUrl(path, token, file, {
        contentType: documentType(file),
      });

      if (error) console.error("Document upload error:", error);
      return error;
    })
  );

  if (uploadErrors.some(Boolean)) {
    return {
      ok: false,
      error: "Баримт бичиг илгээх үед алдаа гарлаа. Интернэт холболтоо шалгаад дахин оролдоно уу.",
    };
  }

  // 3. Small JSON submit that references the uploaded files.
  const result = await api<{ applicationId: string }>("/applications", {
    method: "POST",
    body: { ...fields, uploadTicket: urls.data.uploadTicket },
  });

  if (result.error !== null) {
    return { ok: false, error: result.error };
  }

  return { ok: true, applicationId: result.data.applicationId };
}
