import { Router } from 'express';
import { MarkingSchemeController } from '../controllers/MarkingSchemeController.js';
import { optionalAuth } from '../middleware/auth.js';
import { attachUserPlan } from '../middleware/planMiddleware.js';
import {
  upload,
  firebaseMultipartHandler,
  firebaseStorageRefsHandler,
} from '../middleware/multipartUpload.js';

const router = Router();

// Endpoint for explaining marking schemes (supports JSON and multipart/form-data plain paper uploads)
router.post(
  '/',
  optionalAuth,
  attachUserPlan,
  upload.array('files'),
  firebaseMultipartHandler,
  firebaseStorageRefsHandler,
  (req, res) => {
    MarkingSchemeController.explainMarkingScheme(req, res);
  }
);

export default router;
