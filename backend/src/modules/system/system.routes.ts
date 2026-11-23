import { Router } from "express";

import { getAdminClient } from "../../config/supabase.js";
import { noStore } from "../../middleware/cache.js";
import { requireCronSecret } from "../../middleware/cron-auth.js";
import { cleanupPendingUploads } from "../applications/applications.service.js";

export const systemRouter = Router();

/**
 * Daily DB touch so the Supabase free-tier project is never paused for
 * inactivity. Mounted under /cron (Bearer CRON_SECRET), independent of
 * the news scrapers succeeding.
 */
export const keepAliveRouter = Router();
keepAliveRouter.use(requireCronSecret);
keepAliveRouter.get("/keep-alive", async (_req, res) => {
  const { error } = await getAdminClient()
    .from("loan_products")
    .select("id")
    .limit(1);

  if (error) {
    console.error("Keep-alive query failed:", error.message);
    res.status(500).json({ data: { ok: false } });
    return;
  }

  // Piggyback: drop loan-document uploads abandoned for over a day.
  const cleanup = await cleanupPendingUploads().catch((cleanupError) => {
    console.error("Pending upload cleanup failed:", cleanupError);
    return { removed: 0 };
  });

  res.json({
    data: { ok: true, at: new Date().toISOString(), removedUploads: cleanup.removed },
  });
});

systemRouter.get("/health", noStore, (_req, res) => {
  res.json({ data: { status: "ok", uptime: process.uptime() } });
});

/** Current year in Ulaanbaatar — used for the footer copyright. */
systemRouter.get("/server-time", noStore, (_req, res) => {
  const now = new Date();
  const year = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Ulaanbaatar",
      year: "numeric",
    }).format(now)
  );

  res.json({ data: { year, now: now.toISOString() } });
});
