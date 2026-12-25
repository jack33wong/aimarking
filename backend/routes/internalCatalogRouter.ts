import crypto from 'crypto';
import axios from 'axios';
import express, { type Request, type Response } from 'express';
import {
  executeAutoCatalogJob,
  type AutoCatalogJobPayload,
} from '../services/marking/catalog/AutoCatalogEngine.js';

const router = express.Router();

export function verifyInternalCatalogSecret(req: Pick<Request, 'header'>): boolean {
  const expected = (process.env.INTERNAL_CATALOG_SECRET || '').trim();
  const provided = String(req.header('x-internal-catalog-secret') || '').trim();
  if (!expected || !provided) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Internal Cloud Tasks worker endpoint for decoupled Auto-Catalog execution.
 * Returns 200 for both persisted and permanent-skip outcomes (no pointless retries),
 * and 500 only on unexpected transient exceptions so Cloud Tasks retries automatically.
 */
router.post('/execute', async (req: Request, res: Response) => {
  if (!verifyInternalCatalogSecret(req)) {
    return res.status(401).json({ success: false, error: 'Unauthorized internal catalog invocation' });
  }

  try {
    let job: AutoCatalogJobPayload | null = null;
    if (req.body?.payloadStorageUrl && typeof req.body.payloadStorageUrl === 'string') {
      const resp = await axios.get<AutoCatalogJobPayload>(req.body.payloadStorageUrl, { timeout: 15000 });
      job = resp.data;
    } else if (req.body && typeof req.body === 'object') {
      job = req.body as AutoCatalogJobPayload;
    }

    if (!job || !job.kind || !['official_ms_and_qp', 'standalone_qp', 'examiner_report'].includes(job.kind)) {
      return res.status(400).json({ success: false, error: 'Invalid Auto-Catalog job payload' });
    }

    const result = await executeAutoCatalogJob(job);
    return res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    console.error('❌ [AUTO-CATALOG-WORKER] Unexpected failure:', err);
    return res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

export default router;
