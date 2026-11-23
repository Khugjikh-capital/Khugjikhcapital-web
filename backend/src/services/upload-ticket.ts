import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { env } from "../config/env.js";

/**
 * Signed, short-lived "upload ticket" handed to the browser together with
 * the Supabase signed upload URLs. It proves that the client passed
 * Turnstile + the IP limit and pins which storage paths belong to the
 * application, so the final (JSON-only) submit can't reference other files.
 */

export const UPLOAD_TICKET_TTL_MS = 30 * 60 * 1000;

export type TicketFile = {
  index: number;
  path: string;
  type: string;
  size: number;
  name: string;
};

export type UploadTicket = {
  v: 1;
  id: string;
  loanType: string;
  files: TicketFile[];
  exp: number;
};

const key = createHash("sha256")
  .update(`upload-ticket|${env.SUPABASE_SERVICE_ROLE_KEY}`)
  .digest();

function sign(payload: string) {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function createUploadTicket(ticket: Omit<UploadTicket, "v" | "exp">) {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, ...ticket, exp: Date.now() + UPLOAD_TICKET_TTL_MS })
  ).toString("base64url");

  return `${payload}.${sign(payload)}`;
}

/** Returns the payload, or null when the signature is bad or it expired. */
export function verifyUploadTicket(token: string): UploadTicket | null {
  const [payload, signature, extra] = token.split(".");

  if (!payload || !signature || extra !== undefined) return null;

  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);

  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }

  try {
    const ticket = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));

    if (ticket?.v !== 1 || typeof ticket.exp !== "number" || ticket.exp < Date.now()) {
      return null;
    }

    return ticket as UploadTicket;
  } catch {
    return null;
  }
}
