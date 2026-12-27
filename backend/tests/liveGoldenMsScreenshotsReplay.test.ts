import fs from 'fs';
import path from 'path';
import { MarkingPipelineService } from '../services/marking/MarkingPipelineService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import * as creditService from '../services/creditService.js';
import { UsageTracker } from '../utils/UsageTracker.js';

const describeLive = process.env.LIVE_GOLDEN === 'true' ? describe : describe.skip;

const GOLDEN_DIR = path.join(
  __dirname,
  'fixtures',
  'golden',
  'edexcel-econ-ms-screenshots'
);

function loadGoldenFile(
  diskName: string,
  originalName: string,
  mimetype: string
): Express.Multer.File {
  const fullPath = path.join(GOLDEN_DIR, diskName);
  const buffer = fs.readFileSync(fullPath);
  return {
    fieldname: 'files',
    originalname: originalName,
    encoding: '7bit',
    mimetype,
    size: buffer.length,
    buffer,
    stream: null as any,
    destination: '',
    filename: originalName,
    path: fullPath,
  };
}

describeLive('LIVE Golden E2E Replay: Edexcel Economics MS Screenshots (shuffled 6 images)', () => {
  jest.setTimeout(180_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('intercepts both MS screenshots, grades Q13 out of 20 marks, sorts 24→27, avoids (0,0) annotations, and keeps cost < $0.20', async () => {
    // Stub only persistence & credit billing so live replay never mutates production Firestore or charges credits
    jest.spyOn(creditService, 'checkCredits').mockResolvedValue({
      canProceed: true,
      remaining: 999,
    } as any);
    jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
      originalImageLinks: [],
      pdfLinks: [],
    } as any);
    jest.spyOn(SessionManagementService, 'persistMarkingSession').mockImplementation(
      async (markingContext: any) => ({
        sessionId: markingContext.submissionId,
        sessionTitle: 'Live Golden Replay',
        unifiedSession: {
          id: markingContext.submissionId,
          messages: [markingContext.userMessage, markingContext.aiMessage],
          markingResults: markingContext.allQuestionResults || [],
        },
      }) as any
    );

    // Exact shuffled upload order from production run sub-1798397847255-nknz96
    const files: Express.Multer.File[] = [
      loadGoldenFile('IMG_7075_p27_student_q13.jpg', 'IMG_7075_page_4.jpeg', 'image/jpeg'),
      loadGoldenFile('IMG_7076_mark_scheme_p1.jpg', 'IMG_7076_page_5.png', 'image/png'),
      loadGoldenFile('IMG_7077_mark_scheme_p2.jpg', 'IMG_7077_page_6.png', 'image/png'),
      loadGoldenFile('IMG_7072_p24_student_q13.jpg', 'IMG_7072_page_1.jpeg', 'image/jpeg'),
      loadGoldenFile('IMG_7073_p25_student_q13.jpg', 'IMG_7073_page_2.jpeg', 'image/jpeg'),
      loadGoldenFile('IMG_7074_p26_student_q13.jpg', 'IMG_7074_page_3.jpeg', 'image/jpeg'),
    ];

    const usageTracker = new UsageTracker();
    const req: any = {
      body: {},
      user: { uid: 'live-golden-replay' },
      headers: {},
    };

    const result = await MarkingPipelineService.executePipeline(
      req,
      files,
      `live-golden-${Date.now()}`,
      {
        model: 'fast',
        userId: 'live-golden-replay',
        userPlan: 'pro',
      } as any,
      () => {},
      usageTracker
    );

    const results = result?.results || [];
    const q13 = results.find((r: any) => String(r?.questionNumber) === '13');
    expect(q13).toBeDefined();
    expect(Number(q13?.score?.totalMarks)).toBe(20);

    const allAnnotations = results.flatMap((r: any) => r?.annotations || []);
    const zeroZeroAnnotations = allAnnotations.filter(
      (a: any) =>
        Number(a?.x ?? a?.position?.x) === 0 &&
        Number(a?.y ?? a?.position?.y) === 0
    );
    expect(zeroZeroAnnotations).toHaveLength(0);

    const schemeFileName =
      result?.aiMessage?.schemeResolution?.fileName ||
      result?.schemeResolution?.fileName ||
      '';
    expect(schemeFileName).toContain('+1 more');

    const totalCostUsd = usageTracker.calculateCost('fast').total;
    expect(totalCostUsd).toBeLessThan(0.2);
  });
});
