import { Router } from "express";

import {
  limitApplicationsByIp,
  requireTurnstile,
} from "../../middleware/application-guard.js";
import { noStore } from "../../middleware/cache.js";
import * as controller from "./applications.controller.js";

export const publicApplicationsRouter = Router();
// Step 1: IP limit + Turnstile, then signed upload URLs. File bytes go
// browser → Supabase Storage, never through this API (Vercel 4.5 MB cap).
publicApplicationsRouter.post(
  "/upload-urls",
  noStore,
  limitApplicationsByIp,
  requireTurnstile,
  controller.createUploadUrls
);
// Step 2: small JSON body; the signed upload ticket proves step 1 passed.
publicApplicationsRouter.post("/", noStore, controller.create);

export const adminApplicationsRouter = Router();
adminApplicationsRouter.get("/", controller.list);
adminApplicationsRouter.get("/:id", controller.getById);
adminApplicationsRouter.patch("/:id/status", controller.updateStatus);
