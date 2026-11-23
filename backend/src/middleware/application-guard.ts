import type { NextFunction, Request, Response } from "express";

import { logger } from "../config/logger.js";
import { checkDatabaseRateLimit } from "../services/rate-limit.js";
import { verifyTurnstile } from "../services/turnstile.js";
import { getClientIp, getRateLimitIp } from "../utils/client-ip.js";
import { badRequest, HttpError, serviceUnavailable } from "../utils/http-error.js";

/**
 * Guards for POST /applications/upload-urls: IP rate limit → Turnstile.
 * Files never pass through the API, so no body-size/concurrency guard.
 */

export const TURNSTILE_HEADER = "x-turnstile-token";

const IP_LIMIT = 10;
const IP_WINDOW_SECONDS = 10 * 60;

/** Per-IP limit, checked before the body is read. */
export async function limitApplicationsByIp(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  // Never skipped: without a trusted proxy this is the socket address.
  const ip = getRateLimitIp(req);
  let result;

  try {
    result = await checkDatabaseRateLimit(`ip:${ip}`, IP_LIMIT, IP_WINDOW_SECONDS);
  } catch (error) {
    logger.error({ err: error }, "Application IP rate limit error");
    throw serviceUnavailable(
      "Хүсэлтийг түр шалгах боломжгүй байна. Дараа дахин оролдоно уу."
    );
  }

  if (!result.allowed) {
    throw new HttpError(
      429,
      "Хэт олон хүсэлт илгээсэн байна. Түр хүлээгээд дахин оролдоно уу.",
      { "Retry-After": String(result.retryAfter) }
    );
  }

  next();
}

/** Verifies the Turnstile token sent in the `X-Turnstile-Token` header. */
export async function requireTurnstile(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = req.get(TURNSTILE_HEADER)?.trim() ?? "";

  if (!token || token.length > 4096) {
    throw badRequest("CAPTCHA баталгаажуулалт шаардлагатай.");
  }

  let verified: boolean;

  try {
    verified = await verifyTurnstile(token, getClientIp(req));
  } catch (error) {
    logger.error({ err: error }, "Turnstile service error");
    throw serviceUnavailable("CAPTCHA үйлчилгээ түр ажиллахгүй байна.");
  }

  if (!verified) {
    throw badRequest("CAPTCHA баталгаажуулалт амжилтгүй боллоо.");
  }

  next();
}
