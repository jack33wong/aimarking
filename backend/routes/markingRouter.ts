/**
 * Unified Marking Router
 * Handles single images, multiple images, and PDFs through a single endpoint
 */

import express from 'express';
import { MarkingController } from '../controllers/MarkingController.js';
import { optionalAuth } from '../middleware/auth.js';
import { attachUserPlan } from '../middleware/planMiddleware.js';
import {
  upload,
  firebaseMultipartHandler,
  firebaseStorageRefsHandler,
} from '../middleware/multipartUpload.js';

const router = express.Router();

/**
 * POST /api/marking/pre-inspect
 * Lightweight on-attach pre-inspection (1-3 strategic pages) for instant UX guidance,
 * non-academic / cover-only / missing-mark-scheme detection, and cached geometry reuse on Send.
 */
router.post('/pre-inspect',
  optionalAuth,
  attachUserPlan,
  upload.array('files'),
  firebaseMultipartHandler,
  MarkingController.preInspectFiles
);

/**
 * POST /api/marking/process
 * Unified endpoint for marking images and PDFs
 */
router.post('/process',
  // Auth MUST run first
  optionalAuth,
  attachUserPlan,
  (req, _res, next) => {
    // Keep minimal debug logging to confirm lifecycle
    console.log(`📡 [MARKING] Processing ${req.method} ${req.originalUrl} (hasRawBody: ${!!(req as any).rawBody})`);
    next();
  },
  // Then parse the files safely
  upload.array('files'),
  firebaseMultipartHandler,
  firebaseStorageRefsHandler,
  
  // Finally, execute controller
  MarkingController.processMarkingRequest
);

/**
 * POST /api/marking/remark-session
 * Zero-reupload re-marking endpoint for existing sessions
 */
router.post('/remark-session',
  optionalAuth,
  attachUserPlan,
  express.json({ limit: '50mb' }),
  MarkingController.remarkSession
);

/**
 * POST /api/marking/upgrade-rewrite
 * On-demand Grade 9 Analytical Upgrade Rewrite via gemini-3.5-flash-lite ($0 until clicked)
 */
router.post('/upgrade-rewrite',
  optionalAuth,
  express.json({ limit: '1mb' }),
  MarkingController.generateUpgradeRewrite
);

/**
 * GET /api/marking/download-image
 * Proxies image downloads to force attachment and bypass CORS
 */
router.get('/download-image', MarkingController.downloadImage);

export default router;
