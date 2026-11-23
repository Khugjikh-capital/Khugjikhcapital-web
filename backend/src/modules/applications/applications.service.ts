import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "../../config/logger.js";
import { getAdminClient } from "../../config/supabase.js";
import { checkDatabaseRateLimit } from "../../services/rate-limit.js";
import { BUCKETS, removeFiles } from "../../services/storage.js";
import {
  createUploadTicket,
  UPLOAD_TICKET_TTL_MS,
  verifyUploadTicket,
  type TicketFile,
} from "../../services/upload-ticket.js";
import {
  DOCUMENT_EXTENSIONS,
  hasValidSignature,
} from "../../utils/file-signature.js";
import {
  badRequest,
  HttpError,
  internal,
  notFound,
  serviceUnavailable,
} from "../../utils/http-error.js";
import {
  MAX_DOCUMENT_SIZE,
  MAX_DOCUMENTS,
  MAX_TOTAL_FILE_SIZE,
  type CreateApplicationInput,
  type UploadUrlsInput,
} from "./applications.schema.js";

const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

/** Browser uploads land here first; moved under `<applicationId>/` on submit. */
const PENDING_PREFIX = "pending";

const EXPIRED_TICKET =
  "Баримт бичгийн хугацаа дууссан байна. Хуудсыг дахин ачаалж, дахин илгээнэ үү.";

// ─── Public: create ────────────────────────────────────

async function rateLimitOrThrow(identifier: string, limit: number, windowSeconds: number) {
  try {
    return await checkDatabaseRateLimit(identifier, limit, windowSeconds);
  } catch (error) {
    logger.error({ err: error }, "Application rate limit error");
    throw serviceUnavailable(
      "Хүсэлтийг түр шалгах боломжгүй байна. Дараа дахин оролдоно уу."
    );
  }
}

async function assertWithinRateLimit(registerNumber: string) {
  const result = await rateLimitOrThrow(`register:${registerNumber}`, 5, 60);

  if (!result.allowed) {
    throw new HttpError(
      429,
      "Хэт олон хүсэлт илгээсэн байна. Түр хүлээгээд дахин оролдоно уу.",
      { "Retry-After": String(result.retryAfter) }
    );
  }
}

/** Active product + amount/term limits + its required document list. */
async function loadProduct(
  supabase: SupabaseClient,
  input: { loanType: string; amount: number; term: number }
) {
  const { data: product, error } = await supabase
    .from("loan_products")
    .select("id,slug,documents,is_active,max_amount,max_term")
    .eq("slug", input.loanType)
    .eq("is_active", true)
    .maybeSingle();

  if (error) {
    logger.error({ err: error }, "Loan lookup error");
    throw internal("Зээлийн мэдээллийг шалгаж чадсангүй.");
  }

  if (!product) {
    throw badRequest("Зээлийн бүтээгдэхүүн олдсонгүй.");
  }

  if (product.max_amount !== null && input.amount > Number(product.max_amount)) {
    throw badRequest(
      `Зээлийн хэмжээ ${Number(product.max_amount).toLocaleString("en-US")}₮-өөс их байж болохгүй.`
    );
  }

  if (product.max_term !== null && input.term > Number(product.max_term)) {
    throw badRequest(
      `Зээлийн хугацаа ${product.max_term} сараас их байж болохгүй.`
    );
  }

  const required: unknown[] = Array.isArray(product.documents) ? product.documents : [];

  if (required.length > MAX_DOCUMENTS) {
    throw badRequest("Шаардлагатай баримт бичгийн тоо хэтэрсэн байна.");
  }

  if (required.some((name) => typeof name !== "string")) {
    throw internal("Баримт бичгийн тохиргоо буруу байна.");
  }

  return required as string[];
}

function sanitizeFileName(name: string, fallback: string) {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f/\\]/g, "").trim();
  return clean.slice(0, 255) || fallback;
}

/**
 * Step 1 (Turnstile + IP limit already passed): validates the file list
 * against the product and returns one signed upload URL per document.
 * Files go browser → Supabase Storage directly, so no request to this API
 * carries file bytes (Vercel rejects function bodies over 4.5 MB).
 */
export async function createUploadUrls(input: UploadUrlsInput) {
  const supabase = getAdminClient();
  const required = await loadProduct(supabase, input);

  const byIndex = new Map(input.files.map((file) => [file.index, file]));

  if (byIndex.size !== input.files.length || input.files.length !== required.length) {
    throw badRequest("Шаардлагатай бүх баримт бичгийг хавсаргана уу.");
  }

  // Time prefix lets the cleanup job drop abandoned uploads by age.
  const uploadId = `${Date.now()}-${randomUUID()}`;
  const files: TicketFile[] = [];
  let totalSize = 0;

  required.forEach((documentName, index) => {
    const file = byIndex.get(index);

    if (!file || file.size === 0) {
      throw badRequest(`"${documentName}" файлыг оруулна уу.`);
    }

    const extension = DOCUMENT_EXTENSIONS[file.type];

    if (!extension) {
      throw badRequest(`"${documentName}" файл PDF, JPG эсвэл PNG байх ёстой.`);
    }

    if (file.size > MAX_DOCUMENT_SIZE) {
      throw new HttpError(413, `"${documentName}" файлын хэмжээ 10MB-аас их байна.`);
    }

    totalSize += file.size;

    if (totalSize > MAX_TOTAL_FILE_SIZE) {
      throw new HttpError(413, "Файлуудын нийт хэмжээ 50MB-аас их байна.");
    }

    files.push({
      index,
      path: `${PENDING_PREFIX}/${uploadId}/${index}-${randomUUID()}.${extension}`,
      type: file.type,
      size: file.size,
      name: sanitizeFileName(file.name, `${documentName}.${extension}`),
    });
  });

  const uploads = await Promise.all(
    files.map(async (file) => {
      const { data, error } = await supabase.storage
        .from(BUCKETS.loanDocuments)
        .createSignedUploadUrl(file.path);

      if (error || !data) {
        logger.error({ err: error, path: file.path }, "Signed upload URL error");
        throw internal("Файл илгээх холбоос үүсгэж чадсангүй.");
      }

      return { index: file.index, path: data.path, token: data.token };
    })
  );

  return {
    uploadTicket: createUploadTicket({ id: uploadId, loanType: input.loanType, files }),
    uploads,
  };
}

/** Reads the first bytes of a stored object to check its magic number. */
async function readFileHead(supabase: SupabaseClient, path: string) {
  const { data, error } = await supabase.storage
    .from(BUCKETS.loanDocuments)
    .createSignedUrl(path, 60);

  if (error || !data) throw error ?? new Error("No signed URL");

  const response = await fetch(data.signedUrl, { headers: { Range: "bytes=0-15" } });

  if (!response.ok) throw new Error(`Head fetch failed: ${response.status}`);

  // If Range were ignored the whole file would stream; stop after 16 bytes.
  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  let length = 0;

  while (reader && length < 16) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    length += value.length;
  }

  await reader?.cancel().catch(() => undefined);

  return Buffer.concat(chunks).subarray(0, 16);
}

/** Confirms each ticket file was uploaded, fits the limits and is the declared type. */
async function verifyUploadedFiles(
  supabase: SupabaseClient,
  files: TicketFile[],
  required: string[]
) {
  const checked = await Promise.all(
    files.map(async (file) => {
      const documentName = required[file.index] ?? "Баримт";
      const { data: info, error } = await supabase.storage
        .from(BUCKETS.loanDocuments)
        .info(file.path);

      if (error || !info) {
        throw badRequest(`"${documentName}" файл бүрэн илгээгдээгүй байна. Дахин оролдоно уу.`);
      }

      const size = Number(info.size ?? 0);

      if (size === 0 || size > MAX_DOCUMENT_SIZE) {
        throw badRequest(`"${documentName}" файлын хэмжээ буруу байна.`);
      }

      let head: Buffer;

      try {
        head = await readFileHead(supabase, file.path);
      } catch (headError) {
        logger.error({ err: headError, path: file.path }, "Uploaded file read error");
        throw internal("Баримт бичгийг шалгах үед алдаа гарлаа.");
      }

      if (!hasValidSignature(head, file.type)) {
        throw badRequest(`"${documentName}" файлын бодит төрөл буруу байна.`);
      }

      return { ...file, size, documentName };
    })
  );

  if (checked.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_FILE_SIZE) {
    throw new HttpError(413, "Файлуудын нийт хэмжээ 50MB-аас их байна.");
  }

  return checked.sort((a, b) => a.index - b.index);
}

/** Step 2: small JSON submit. Files are already in Storage (see createUploadUrls). */
export async function createApplication(input: CreateApplicationInput) {
  const ticket = verifyUploadTicket(input.uploadTicket);

  if (!ticket) {
    throw badRequest(EXPIRED_TICKET);
  }

  if (ticket.loanType !== input.loanType) {
    throw badRequest("Зээлийн төрөл баримт бичигтэй таарахгүй байна.");
  }

  await assertWithinRateLimit(input.registerNumber);

  const supabase = getAdminClient();

  // 1. Loan product limits
  const required = await loadProduct(supabase, input);

  if (
    ticket.files.length !== required.length ||
    ticket.files.some((file) => file.index >= required.length)
  ) {
    throw badRequest(EXPIRED_TICKET);
  }

  // 2. Duplicate submission guard
  const { data: duplicate, error: duplicateError } = await supabase
    .from("loan_applications")
    .select("id")
    .eq("register_number", input.registerNumber)
    .eq("loan_type", input.loanType)
    .gte("created_at", new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString())
    .limit(1)
    .maybeSingle();

  if (duplicateError) {
    logger.error({ err: duplicateError }, "Duplicate check error");
    throw internal("Хүсэлтийг шалгах үед алдаа гарлаа.");
  }

  if (duplicate) {
    throw new HttpError(
      429,
      "Ижил зээлийн хүсэлт саяхан илгээгдсэн байна. 5 минутын дараа дахин оролдоно уу."
    );
  }

  // 3. Uploaded documents
  const documents = await verifyUploadedFiles(supabase, ticket.files, required);

  // 4. One application per ticket — the ticket stands in for Turnstile.
  const ticketUse = await rateLimitOrThrow(
    `upload-ticket:${ticket.id}`,
    1,
    Math.ceil(UPLOAD_TICKET_TTL_MS / 1000)
  );

  if (!ticketUse.allowed) {
    throw badRequest("Энэ хүсэлт аль хэдийн илгээгдсэн байна.");
  }

  // 5. Persist application
  const { data: application, error: insertError } = await supabase
    .from("loan_applications")
    .insert({
      last_name: input.lastName,
      first_name: input.firstName,
      phone: input.phone,
      register_number: input.registerNumber,
      loan_type: input.loanType,
      amount: input.amount,
      term: input.term,
      monthly_income: input.monthlyIncome,
      note: input.note,
    })
    .select("id")
    .single();

  if (insertError || !application) {
    logger.error({ err: insertError }, "Application insert error");
    throw internal("Хүсэлтийг хадгалж чадсангүй.");
  }

  // 6. Move documents under the application folder (rollback on failure)
  const movedPaths: string[] = [];

  try {
    for (const document of documents) {
      const path = `${application.id}/${randomUUID()}.${DOCUMENT_EXTENSIONS[document.type]}`;

      const { error: moveError } = await supabase.storage
        .from(BUCKETS.loanDocuments)
        .move(document.path, path);

      if (moveError) throw moveError;
      movedPaths.push(path);

      const { error: documentError } = await supabase
        .from("application_documents")
        .insert({
          application_id: application.id,
          document_name: document.documentName,
          file_path: path,
          file_name: document.name,
          file_type: document.type,
          file_size: document.size,
        });

      if (documentError) throw documentError;
    }
  } catch (error) {
    logger.error({ err: error }, "Document processing error");

    await removeFiles(supabase, BUCKETS.loanDocuments, [
      ...movedPaths,
      ...documents.map((document) => document.path),
    ]);
    const { error: cleanupError } = await supabase
      .from("loan_applications")
      .delete()
      .eq("id", application.id);

    if (cleanupError) {
      logger.error({ err: cleanupError }, "Application cleanup error");
    }

    throw internal("Баримт бичгийг хадгалах үед алдаа гарлаа.");
  }

  return { applicationId: application.id as string };
}

/**
 * Deletes browser uploads that never became an application (abandoned
 * forms, failed submits). Run from the daily keep-alive cron.
 */
export async function cleanupPendingUploads(maxAgeMs = 24 * 60 * 60 * 1000) {
  const supabase = getAdminClient();
  const bucket = supabase.storage.from(BUCKETS.loanDocuments);
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;

  const { data: folders, error } = await bucket.list(PENDING_PREFIX, { limit: 1000 });

  if (error) {
    logger.error({ err: error }, "Pending uploads list error");
    return { removed };
  }

  for (const folder of folders ?? []) {
    const createdAt = Number(folder.name.split("-")[0]);

    if (!Number.isFinite(createdAt) || createdAt > cutoff) continue;

    const prefix = `${PENDING_PREFIX}/${folder.name}`;
    const { data: files } = await bucket.list(prefix, { limit: 100 });
    const paths = (files ?? []).map((file) => `${prefix}/${file.name}`);

    await removeFiles(supabase, BUCKETS.loanDocuments, paths);
    removed += paths.length;
  }

  return { removed };
}

// ─── Admin ─────────────────────────────────────────────

export async function listApplications(supabase: SupabaseClient) {
  const { data, error } = await supabase
    .from("loan_applications")
    .select(
      "id,first_name,last_name,phone,register_number,loan_type,amount,term,monthly_income,note,status,created_at"
    )
    .order("created_at", { ascending: false });

  if (error) {
    logger.error({ err: error }, "Loan applications list error");
    throw internal("Зээлийн хүсэлтүүдийг ачаалж чадсангүй.");
  }

  return data ?? [];
}

export async function getApplicationDetail(supabase: SupabaseClient, id: string) {
  const { data: application, error } = await supabase
    .from("loan_applications")
    .select(
      "id,first_name,last_name,phone,register_number,loan_type,amount,term,monthly_income,note,status,created_at,updated_at"
    )
    .eq("id", id)
    .maybeSingle();

  if (error) {
    logger.error({ err: error }, "Application detail error");
    throw internal("Зээлийн хүсэлтийн мэдээллийг ачаалж чадсангүй.");
  }

  if (!application) {
    throw notFound("Зээлийн хүсэлт олдсонгүй.");
  }

  const [productResult, documentsResult, historyResult] = await Promise.all([
    supabase
      .from("loan_products")
      .select("title")
      .eq("slug", application.loan_type)
      .maybeSingle(),
    supabase
      .from("application_documents")
      .select("id,document_name,file_name,file_type,file_size,created_at")
      .eq("application_id", id)
      .order("created_at", { ascending: true }),
    supabase
      .from("application_status_history")
      .select("id,admin_id,old_status,new_status,created_at")
      .eq("application_id", id)
      .order("created_at", { ascending: false }),
  ]);

  if (productResult.error) {
    logger.error({ err: productResult.error }, "Loan product lookup error");
  }

  if (documentsResult.error) {
    logger.error({ err: documentsResult.error }, "Application documents error");
    throw internal("Хавсаргасан баримт бичгийн мэдээллийг ачаалж чадсангүй.");
  }

  if (historyResult.error) {
    logger.error({ err: historyResult.error }, "Status history error");
    throw internal("Төлөвийн өөрчлөлтийн түүхийг ачаалж чадсангүй.");
  }

  const history = historyResult.data ?? [];
  const adminEmails = await resolveAdminEmails(
    history.map((entry) => entry.admin_id as string)
  );

  return {
    application,
    loanProductTitle: (productResult.data?.title as string | undefined) ?? null,
    documents: documentsResult.data ?? [],
    statusHistory: history.map((entry) => ({
      ...entry,
      admin_email: adminEmails.get(entry.admin_id as string) ?? null,
    })),
  };
}

/** Maps admin user IDs to e-mails via the Auth admin API (service role). */
async function resolveAdminEmails(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  const emails = new Map<string, string>();

  if (unique.length === 0) return emails;

  const admin = getAdminClient();
  const results = await Promise.all(
    unique.map(async (id) => {
      const { data, error } = await admin.auth.admin.getUserById(id);

      if (error) {
        logger.warn({ err: error }, "Admin email lookup error");
        return null;
      }

      return data.user?.email ? ([id, data.user.email] as const) : null;
    })
  );

  for (const entry of results) {
    if (entry) emails.set(entry[0], entry[1]);
  }

  return emails;
}

export async function updateStatus(
  supabase: SupabaseClient,
  id: string,
  status: string
) {
  // The RPC runs as the admin so the status history records auth.uid().
  const { data, error } = await supabase.rpc("update_application_status", {
    p_application_id: id,
    p_new_status: status,
  });

  if (error) {
    logger.error({ err: error }, "Application status update error");
    throw internal("Төлөв шинэчлэхэд алдаа гарлаа.");
  }

  const application = data?.[0] ?? null;

  if (!application) {
    throw notFound("Хүсэлт олдсонгүй эсвэл өөрчлөх эрхгүй байна.");
  }

  return application;
}
