import express from 'express';
import { ModelAnswerController } from '../controllers/ModelAnswerController.js';
import { optionalAuth } from '../middleware/auth.js';
import { attachUserPlan } from '../middleware/planMiddleware.js';
import {
  upload,
  firebaseMultipartHandler,
  firebaseStorageRefsHandler,
} from '../middleware/multipartUpload.js';

const router = express.Router();

/**
 * POST /api/model-answer
 * Generates model answers for a specific exam paper (supports JSON and multipart/form-data plain paper uploads)
 * Supports SSE for progress tracking
 */
router.post(
  '/',
  optionalAuth,
  attachUserPlan,
  upload.array('files'),
  firebaseMultipartHandler,
  firebaseStorageRefsHandler,
  ModelAnswerController.generateModelAnswers
);

export default router;
