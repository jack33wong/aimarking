import fs from 'node:fs';
import path from 'node:path';
import { GOLDEN_FOLDER_MANIFEST } from './fixtures/golden/manifest.js';
import { MarkingPipelineService } from '../services/marking/MarkingPipelineService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import * as creditService from '../services/creditService.js';
import { UsageTracker } from '../utils/UsageTracker.js';

const describeLive = process.env.LIVE_GOLDEN === 'true' ? describe : describe.skip;
const GOLDEN_ROOT = path.resolve(process.cwd(), 'tests/fixtures/golden');

function resolveSelectedSpecs() {
  const target = String(process.env.GOLDEN_CASE || 'edexcel-econ-ms-screenshots').trim();
  if (target === 'all') return GOLDEN_FOLDER_MANIFEST;
  return GOLDEN_FOLDER_MANIFEST.filter((s) => s.id === target);
}

describeLive('LIVE Golden Matrix E2E Replay (opt-in via LIVE_GOLDEN=true)', () => {
  jest.setTimeout(240_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const specs = resolveSelectedSpecs();
  for (const spec of specs) {
    it(`replays ${spec.id} against manifest invariants within budget`, async () => {
      const folderPath = path.join(GOLDEN_ROOT, spec.dir);
      const files: Express.Multer.File[] = spec.files.map((f) => {
        const fullPath = path.join(folderPath, f.diskName);
        if (!fs.existsSync(fullPath)) {
          throw new Error(`Missing golden fixture file: ${fullPath}`);
        }
        const buffer = fs.readFileSync(fullPath);
        const name = f.originalName || f.diskName;
        return {
          fieldname: 'files',
          originalname: name,
          encoding: '7bit',
          mimetype: f.mimetype,
          size: buffer.length,
          buffer,
          stream: null as any,
          destination: '',
          filename: name,
          path: fullPath,
        };
      });

      process.env.EVAL_READONLY_CATALOG = 'true';
      jest.spyOn(creditService, 'checkCredits').mockResolvedValue({
        canProceed: true,
        remaining: 999,
      } as any);
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
        originalImageLinks: [],
        pdfLinks: [],
      } as any);
      jest.spyOn(SessionManagementService, 'persistMarkingSession').mockImplementation(
        async (markingContext: any) =>
          ({
            sessionId: markingContext.submissionId,
            sessionTitle: `Live Golden Replay: ${spec.id}`,
            unifiedSession: {
              id: markingContext.submissionId,
              messages: [markingContext.userMessage, markingContext.aiMessage],
              markingResults: markingContext.allQuestionResults || [],
            },
          }) as any
      );

      const usageTracker = new UsageTracker();
      const result = await MarkingPipelineService.executePipeline(
        { body: {}, user: { uid: 'live-golden-matrix' }, headers: {} } as any,
        files,
        `live-golden-${spec.id}-${Date.now()}`,
        { model: 'fast', userId: 'live-golden-matrix', userPlan: 'pro' } as any,
        () => {},
        usageTracker
      );

      const results = result?.results || [];
      expect(results.length).toBeGreaterThan(0);

      if (spec.expectedFullPaperTotalMarks) {
        const totalMax = results.reduce((sum: number, r: any) => sum + Number(r?.score?.totalMarks || 0), 0);
        expect(totalMax).toBe(spec.expectedFullPaperTotalMarks);
      }

      const zeroZeroAnnotations = results
        .flatMap((r: any) => r?.annotations || [])
        .filter((a: any) => Number(a?.x ?? a?.position?.x) === 0 && Number(a?.y ?? a?.position?.y) === 0);
      expect(zeroZeroAnnotations).toHaveLength(0);

      if (spec.liveCostCapUsd) {
        expect(usageTracker.calculateCost('fast').total).toBeLessThan(spec.liveCostCapUsd);
      }
    });
  }
});
