import { z } from "zod";

export const APPLICATION_STATUSES = [
  "new",
  "reviewing",
  "approved",
  "rejected",
] as const;

const INVALID_INPUT = "Оруулсан мэдээлэл дутуу эсвэл буруу байна.";
const TOO_LONG = "Оруулсан текстийн урт хэтэрсэн байна.";

/**
 * JSON body of the final loan application submit. Files are already in
 * Supabase Storage; `uploadTicket` (from POST /applications/upload-urls)
 * says which ones belong to this application.
 */
export const createApplicationSchema = z.object({
  lastName: z
    .string({ error: INVALID_INPUT })
    .trim()
    .min(1, { error: INVALID_INPUT })
    .max(100, { error: TOO_LONG }),
  firstName: z
    .string({ error: INVALID_INPUT })
    .trim()
    .min(1, { error: INVALID_INPUT })
    .max(100, { error: TOO_LONG }),
  phone: z
    .string({ error: INVALID_INPUT })
    .transform((value) => value.replace(/[\s()-]/g, ""))
    .pipe(z.string().regex(/^\d{8}$/, { error: "Утасны дугаар 8 оронтой байх ёстой." })),
  registerNumber: z
    .string({ error: INVALID_INPUT })
    .transform((value) => value.replace(/\s/g, "").toUpperCase())
    .pipe(
      z.string().regex(/^[А-ЯӨҮЁ]{2}\d{8}$/, {
        error: "Регистрийн дугаар 2 кирилл үсэг, 8 цифртэй байх ёстой.",
      })
    ),
  loanType: z
    .string({ error: INVALID_INPUT })
    .trim()
    .min(1, { error: INVALID_INPUT })
    .max(100, { error: TOO_LONG }),
  amount: z.coerce
    .number({ error: INVALID_INPUT })
    .finite({ error: INVALID_INPUT })
    .positive({ error: INVALID_INPUT }),
  term: z.coerce
    .number({ error: INVALID_INPUT })
    .int({ error: INVALID_INPUT })
    .positive({ error: INVALID_INPUT }),
  monthlyIncome: z
    .string()
    .optional()
    .transform((value) => (value?.trim() ? Number(value) : null))
    .refine(
      (value) => value === null || (Number.isFinite(value) && value >= 0),
      { error: "Сарын орлогын хэмжээ буруу байна." }
    ),
  note: z
    .string()
    .trim()
    .max(2000, { error: TOO_LONG })
    .optional()
    .transform((value) => value || null),
  uploadTicket: z
    .string({ error: "Баримт бичгийн мэдээлэл дутуу байна." })
    .min(1, { error: "Баримт бичгийн мэдээлэл дутуу байна." })
    .max(16_384, { error: INVALID_INPUT }),
});

export type CreateApplicationInput = z.infer<typeof createApplicationSchema>;

export const updateStatusSchema = z.object({
  status: z.enum(APPLICATION_STATUSES, {
    error: "Зөвшөөрөгдөөгүй төлөв байна.",
  }),
});

export const MAX_DOCUMENT_SIZE = 10 * 1024 * 1024;
export const MAX_DOCUMENTS = 10;
export const MAX_TOTAL_FILE_SIZE = 50 * 1024 * 1024;

/**
 * Step 1: the browser describes the files it is about to upload and gets
 * back one signed upload URL per file. Turnstile is checked on this call.
 */
export const uploadUrlsSchema = z.object({
  loanType: z
    .string({ error: INVALID_INPUT })
    .trim()
    .min(1, { error: INVALID_INPUT })
    .max(100, { error: TOO_LONG }),
  amount: z.coerce
    .number({ error: INVALID_INPUT })
    .finite({ error: INVALID_INPUT })
    .positive({ error: INVALID_INPUT }),
  term: z.coerce
    .number({ error: INVALID_INPUT })
    .int({ error: INVALID_INPUT })
    .positive({ error: INVALID_INPUT }),
  files: z
    .array(
      z.object({
        index: z.number().int().min(0).max(MAX_DOCUMENTS - 1),
        type: z.string().max(100),
        size: z.number().int().nonnegative(),
        name: z.string().trim().max(255).default(""),
      }),
      { error: INVALID_INPUT }
    )
    .max(MAX_DOCUMENTS, { error: "Шаардлагатай баримт бичгийн тоо хэтэрсэн байна." }),
});

export type UploadUrlsInput = z.infer<typeof uploadUrlsSchema>;
