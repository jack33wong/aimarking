import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ModelProvider } from '../utils/ModelProvider.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { MathpixService } from '../services/ocr/MathpixService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { PreInspectService } from '../services/marking/PreInspectService.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { PdfProcessingService } from '../services/pdf/PdfProcessingService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import {
  runWithCassetteRecording,
  resetPassiveCassetteHooksForTesting,
  recordPassiveFirestoreCacheHit,
  recordPassivePdfRoleCacheHit,
  recordPassivePreInspectFileGeos,
  recordPassivePreInspectConsumedGeometry,
} from '../utils/ProductionCassetteRecorder.js';
import * as firebaseConfig from '../config/firebase.js';
import { installGoldenCassette } from './helpers/goldenCassette.js';

describe('Golden Cassette Harness (Offline Self-Tests — $0.00)', () => {
  let tmpDir: string;
  let cassettePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-cassette-test-'));
    cassettePath = path.join(tmpDir, 'cassette.json');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('records, flushes atomically, reloads, and replays all core services with zero base64 leaks', async () => {
    const fakeBase64Image = `data:image/jpeg;base64,${Buffer.from('fake-jpeg-bytes-12345').toString('base64')}`;

    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: '{"ok":"chat"}',
      usageTokens: 30,
      inputTokens: 20,
      outputTokens: 10,
      finishReason: 'STOP',
    });
    jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: '{"ok":"text"}',
      usageTokens: 15,
      inputTokens: 10,
      outputTokens: 5,
      finishReason: 'STOP',
    });
    jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({
      fullTextAnnotation: { text: 'Page 24 Question 13' },
    });
    jest.spyOn(MathpixService, 'processImage').mockResolvedValue({
      text: 'x^2 + 1 = 0',
      line_data: [],
    });
    jest.spyOn(QuestionDetectionService.prototype, 'detectQuestion').mockResolvedValue({
      found: true,
      confidence: 0.95,
    } as any);

    const recorder = installGoldenCassette({
      goldenId: 'unit-test',
      cassettePath,
      mode: 'record',
      budgetUsd: 0.25,
      maxCalls: 10,
    });

    const qds = QuestionDetectionService.getInstance();
    try {
      const chatRes = await ModelProvider.callGeminiChat(
        'sys',
        'Grade Q13 on sub-1790000000000-abc123',
        [fakeBase64Image],
        'fast',
        true,
        undefined,
        'marking'
      );
      const textRes = await ModelProvider.callGeminiText(
        'sys',
        'Check alignment at 2026-12-29T10:00:00.000Z',
        'lite',
        true,
        undefined,
        'preFlight'
      );
      const visionRes = await GoogleVisionService.detectText(Buffer.from('img-bytes'));
      const mathpixRes = await MathpixService.processImage(Buffer.from('math-img'));
      const detectRes = await qds.detectQuestion('Evaluate supply side policies', '13', 'WEC11/01');

      expect(chatRes.content).toBe('{"ok":"chat"}');
      expect(textRes.content).toBe('{"ok":"text"}');
      expect(visionRes.fullTextAnnotation.text).toBe('Page 24 Question 13');
      expect(mathpixRes.text).toBe('x^2 + 1 = 0');
      expect(detectRes.found).toBe(true);
      expect(recorder.getStats().recordedCount).toBe(5);
    } finally {
      recorder.restore();
    }

    // Verify cassette contains NO raw base64 image payloads
    const rawJson = fs.readFileSync(cassettePath, 'utf8');
    expect(rawJson).not.toContain('data:image/jpeg;base64,');
    expect(rawJson).not.toContain(Buffer.from('fake-jpeg-bytes-12345').toString('base64'));

    // Replace underlying methods with exploding stubs to prove replay never touches them
    jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });
    jest.spyOn(ModelProvider, 'callGeminiText').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });
    jest.spyOn(GoogleVisionService, 'detectText').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });
    jest.spyOn(MathpixService, 'processImage').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });
    jest.spyOn(QuestionDetectionService.prototype, 'detectQuestion').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });

    const replayer = installGoldenCassette({
      goldenId: 'unit-test',
      cassettePath,
      mode: 'replay',
    });

    const tracker = new UsageTracker();
    try {
      // Also verifies volatile IDs (sub-..., ISO timestamp) normalize to the same exactKey
      const chatRes = await ModelProvider.callGeminiChat(
        'sys',
        'Grade Q13 on sub-1888888888888-xyz999',
        [fakeBase64Image],
        'fast',
        true,
        tracker,
        'marking'
      );
      const textRes = await ModelProvider.callGeminiText(
        'sys',
        'Check alignment at 2027-01-01T00:00:00.000Z',
        'lite',
        true,
        tracker,
        'preFlight'
      );
      const visionRes = await GoogleVisionService.detectText(Buffer.from('img-bytes'));
      const mathpixRes = await MathpixService.processImage(Buffer.from('math-img'));
      const detectRes = await qds.detectQuestion('Evaluate supply side policies', '13', 'WEC11/01');

      expect(chatRes.content).toBe('{"ok":"chat"}');
      expect(textRes.content).toBe('{"ok":"text"}');
      expect(visionRes.fullTextAnnotation.text).toBe('Page 24 Question 13');
      expect(mathpixRes.text).toBe('x^2 + 1 = 0');
      expect(detectRes.found).toBe(true);
      expect(replayer.getStats().replayedCount).toBe(5);
      expect(replayer.getStats().costUsd).toBe(0);
      expect(tracker.getTotalTokens()).toBe(45);
    } finally {
      replayer.restore();
    }
  });

  it('replays parallel Promise.all out-of-order calls to their exact matching responses', async () => {
    jest.spyOn(ModelProvider, 'callGeminiText').mockImplementation(async (_sys, usr) => ({
      content: `RESP:${usr}`,
      usageTokens: 5,
      inputTokens: 2,
      outputTokens: 3,
      finishReason: 'STOP',
    }));

    const recorder = installGoldenCassette({
      goldenId: 'parallel-test',
      cassettePath,
      mode: 'record',
      maxCalls: 10,
    });
    try {
      await Promise.all([
        ModelProvider.callGeminiText('sys', 'Question 1 alpha', 'lite', true, undefined, 'preFlight'),
        ModelProvider.callGeminiText('sys', 'Question 2 beta', 'lite', true, undefined, 'preFlight'),
        ModelProvider.callGeminiText('sys', 'Question 3 gamma', 'lite', true, undefined, 'preFlight'),
      ]);
    } finally {
      recorder.restore();
    }

    const replayer = installGoldenCassette({
      goldenId: 'parallel-test',
      cassettePath,
      mode: 'replay',
    });
    try {
      const [r3, r1, r2] = await Promise.all([
        ModelProvider.callGeminiText('sys', 'Question 3 gamma', 'lite', true, undefined, 'preFlight'),
        ModelProvider.callGeminiText('sys', 'Question 1 alpha', 'lite', true, undefined, 'preFlight'),
        ModelProvider.callGeminiText('sys', 'Question 2 beta', 'lite', true, undefined, 'preFlight'),
      ]);
      expect(r1.content).toBe('RESP:Question 1 alpha');
      expect(r2.content).toBe('RESP:Question 2 beta');
      expect(r3.content).toBe('RESP:Question 3 gamma');
    } finally {
      replayer.restore();
    }
  });

  it('throws CASSETTE_MISS_EXTERNAL_API_BLOCKED on unrecorded calls in replay mode', async () => {
    fs.writeFileSync(
      cassettePath,
      JSON.stringify({
        version: 1,
        goldenId: 'miss-test',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        recordedCostUsd: 0,
        callCount: 0,
        serviceCounts: {},
        entries: [],
      }),
      'utf8'
    );

    const replayer = installGoldenCassette({
      goldenId: 'miss-test',
      cassettePath,
      mode: 'replay',
    });
    try {
      await expect(
        ModelProvider.callGeminiText('sys', 'unrecorded prompt', 'lite', true, undefined, 'other')
      ).rejects.toThrow('CASSETTE_MISS_EXTERNAL_API_BLOCKED');
    } finally {
      replayer.restore();
    }
  });

  it('aborts record mode before invoking the underlying API when maxCalls is exceeded', async () => {
    const underlyingSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: 'ok',
      usageTokens: 1,
      inputTokens: 1,
      outputTokens: 0,
      finishReason: 'STOP',
    });

    const recorder = installGoldenCassette({
      goldenId: 'max-calls-test',
      cassettePath,
      mode: 'record',
      maxCalls: 2,
    });
    try {
      await ModelProvider.callGeminiText('sys', 'call 1', 'lite', false, undefined, 'other');
      await ModelProvider.callGeminiText('sys', 'call 2', 'lite', false, undefined, 'other');
      await expect(
        ModelProvider.callGeminiText('sys', 'call 3', 'lite', false, undefined, 'other')
      ).rejects.toThrow('CASSETTE_MAX_CALLS_EXCEEDED');
      expect(underlyingSpy).toHaveBeenCalledTimes(2);
    } finally {
      recorder.restore();
    }
  });
});

describe('Passive Production Cassette Recorder & Alert Email Link ($0.00)', () => {
  let tmpDir: string;
  let cassettePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-cassette-test-'));
    cassettePath = path.join(tmpDir, 'cassette.json');
  });

  afterEach(() => {
    resetPassiveCassetteHooksForTesting();
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.MARKING_LOG_EMAIL_MODE;
    delete process.env.ADMIN_ALERT_EMAIL;
  });

  it('isolates concurrent Promise.all requests via AsyncLocalStorage with zero cross-talk', async () => {
    jest.spyOn(ModelProvider, 'callGeminiText').mockImplementation(async (_sys, usr) => {
      await new Promise((r) => setTimeout(r, usr.includes('reqA') ? 25 : 5));
      return {
        content: `OUT:${usr}`,
        usageTokens: 10,
        inputTokens: 6,
        outputTokens: 4,
        finishReason: 'STOP',
      };
    });

    let casA: any = null;
    let casB: any = null;
    await Promise.all([
      runWithCassetteRecording(
        'req-a',
        async () => {
          await ModelProvider.callGeminiText('sys', 'reqA call 1', 'lite', true, undefined, 'preFlight');
          await ModelProvider.callGeminiText('sys', 'reqA call 2', 'fast', true, undefined, 'marking');
        },
        (c) => {
          casA = c;
        },
        { forceEnable: true }
      ),
      runWithCassetteRecording(
        'req-b',
        async () => {
          await ModelProvider.callGeminiText('sys', 'reqB call 1', 'lite', true, undefined, 'preFlight');
        },
        (c) => {
          casB = c;
        },
        { forceEnable: true }
      ),
    ]);

    expect(casA?.callCount).toBe(2);
    expect(casA?.entries.every((e: any) => String(e.response.content).includes('reqA'))).toBe(true);
    expect(casB?.callCount).toBe(1);
    expect(casB?.entries[0].response.content).toBe('OUT:reqB call 1');
  });

  it('produces GoldenCassetteFile 100% compatible with goldenCassette replay and strips base64 images', async () => {
    const fakeBase64Image = `data:image/jpeg;base64,${Buffer.from('student-photo-bytes').toString('base64')}`;
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: '{"score":18}',
      usageTokens: 50,
      inputTokens: 35,
      outputTokens: 15,
      finishReason: 'STOP',
    });
    jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({
      fullTextAnnotation: { text: 'WEC13/01 Page 5' },
    });

    let recorded: any = null;
    await runWithCassetteRecording(
      'sub-1798599724720-v3hjea',
      async () => {
        await ModelProvider.callGeminiChat(
          'sys',
          'Grade Q9 on sub-1798599724720-v3hjea',
          [fakeBase64Image],
          'fast',
          true,
          undefined,
          'marking'
        );
        await GoogleVisionService.detectText(Buffer.from('pdf-page-bytes'));
      },
      (c) => {
        recorded = c;
      },
      { forceEnable: true, costResolver: () => 0.123456 }
    );

    expect(recorded).not.toBeNull();
    expect(recorded.version).toBe(1);
    expect(recorded.callCount).toBe(2);
    expect(recorded.recordedCostUsd).toBe(0.123456);
    const raw = JSON.stringify(recorded);
    expect(raw).not.toContain('data:image/');
    expect(raw).not.toContain(Buffer.from('student-photo-bytes').toString('base64'));

    // Uninstall passive hooks before installing strict replay harness
    resetPassiveCassetteHooksForTesting();
    fs.writeFileSync(cassettePath, raw, 'utf8');

    jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });
    jest.spyOn(GoogleVisionService, 'detectText').mockImplementation(async () => {
      throw new Error('LIVE_SHOULD_NOT_BE_CALLED');
    });

    const replayer = installGoldenCassette({
      goldenId: 'prod-compat-test',
      cassettePath,
      mode: 'replay',
    });
    try {
      const chat = await ModelProvider.callGeminiChat(
        'sys',
        'Grade Q9 on sub-9999999999999-zzzz99',
        [fakeBase64Image],
        'fast',
        true,
        undefined,
        'marking'
      );
      const vis = await GoogleVisionService.detectText(Buffer.from('pdf-page-bytes'));
      expect(chat.content).toBe('{"score":18}');
      expect(vis.fullTextAnnotation.text).toBe('WEC13/01 Page 5');
      expect(replayer.getStats().replayedCount).toBe(2);
      expect(replayer.getStats().costUsd).toBe(0);
    } finally {
      replayer.restore();
    }
  });

  it('caps recorded entries cleanly at maxEntries without throwing', async () => {
    jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: 'ok',
      usageTokens: 2,
      inputTokens: 1,
      outputTokens: 1,
      finishReason: 'STOP',
    });

    let recorded: any = null;
    let meta: any = null;
    await runWithCassetteRecording(
      'cap-test',
      async () => {
        await ModelProvider.callGeminiText('sys', 'c1', 'lite', true, undefined, 'other');
        await ModelProvider.callGeminiText('sys', 'c2', 'lite', true, undefined, 'other');
        await ModelProvider.callGeminiText('sys', 'c3', 'lite', true, undefined, 'other');
      },
      (c, m) => {
        recorded = c;
        meta = m;
      },
      { forceEnable: true, maxEntries: 2 }
    );

    expect(recorded?.callCount).toBe(2);
    expect(meta?.truncated).toBe(true);
    expect(meta?.entryCount).toBe(2);
  });

  it('includes the Replay Cassette download link in both HTML and plain-text session digest emails without "Rubric"', async () => {
    process.env.MARKING_LOG_EMAIL_MODE = 'all';
    process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';

    const sendMailMock = jest.fn(async (_mail: any) => ({ messageId: 'msg-1' }));
    jest.spyOn(AdminAlertService as any, 'getTransporter').mockReturnValue({
      sendMail: sendMailMock,
    });

    const sid = `sub-cassette-email-${Date.now()}`;
    AdminAlertService.recordSessionTurn({
      sessionId: sid,
      submissionId: sid,
      turnType: 'MARKING',
      userId: 'u-123',
      userEmail: 'student@example.com',
      sessionTitle: 'WEC13/01 Economics',
      model: 'fast',
      logsText: '[LOG] ok',
      lineCount: 1,
      durationMs: 12000,
      cassetteFile: {
        filename: `cassette-${sid}-marking.json`,
        url: 'https://storage.googleapis.com/bucket/session-cassettes/test.json.gz?sig=abc',
        callCount: 42,
        sizeBytes: 312 * 1024,
        rawSizeBytes: 2_400_000,
        turnType: 'MARKING',
        recordedAt: '2026-12-30T10:45:00.000Z',
      },
    });

    await AdminAlertService.flushSessionDigest(sid);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mailArgs: any = sendMailMock.mock.calls[0][0];
    expect(mailArgs.text).toContain('Replay Cassette');
    expect(mailArgs.text).toContain('https://storage.googleapis.com/bucket/session-cassettes/test.json.gz?sig=abc');
    expect(mailArgs.text).toContain('42 calls');
    expect(mailArgs.html).toContain('Replay Cassette');
    expect(mailArgs.html).toContain(`Download cassette-${sid}-marking.json`);
    expect(mailArgs.html).toContain('https://storage.googleapis.com/bucket/session-cassettes/test.json.gz?sig=abc');
    expect(mailArgs.text).not.toMatch(/\brubric\b/i);
    expect(mailArgs.html).not.toMatch(/\brubric\b/i);
  });

  it('records non-base64 Firestore cache hits passively and replays them via mocked getFirestore', async () => {
    let capturedCassette: any = null;
    await runWithCassetteRecording(
      'cache-hit-test',
      async () => {
        recordPassiveFirestoreCacheHit('classificationCache', 'abc123', {
          expiresAtMs: Date.now() + 60_000,
          resultsJson: JSON.stringify([{ pageIndex: 0, result: { category: 'questionAnswer', questions: [] } }]),
        });
        recordPassiveFirestoreCacheHit('markingSchemes', 'ms_doc_1', {
          persistenceAudit: { sourcePdfSha256: 'deadbeef' },
          questions: { '1': { totalMarks: 1, answer: 'B' } },
        });
        // Base64 image payloads must NEVER be stored
        recordPassiveFirestoreCacheHit('classificationCache', 'bad_img', {
          preview: 'data:image/jpeg;base64,/9j/4AAQ',
        });
      },
      (cassette) => {
        capturedCassette = cassette;
      },
      { forceEnable: true }
    );

    expect(capturedCassette).not.toBeNull();
    expect(capturedCassette.firestoreCacheHits).toBeDefined();
    expect(Object.keys(capturedCassette.firestoreCacheHits)).toEqual([
      'classificationCache/abc123',
      'markingSchemes/ms_doc_1',
    ]);
    expect(capturedCassette.firestoreCacheHits['classificationCache/bad_img']).toBeUndefined();

    fs.writeFileSync(cassettePath, JSON.stringify(capturedCassette), 'utf8');
    const handle = installGoldenCassette({
      goldenId: 'cache-hit-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const db = firebaseConfig.getFirestore();
      expect(db).not.toBeNull();
      const clsSnap = await db!.collection('classificationCache').doc('abc123').get();
      expect(clsSnap.exists).toBe(true);
      expect(JSON.parse(clsSnap.data()!.resultsJson)).toHaveLength(1);

      const msSnap = await db!
        .collection('markingSchemes')
        .where('persistenceAudit.sourcePdfSha256', '==', 'deadbeef')
        .limit(1)
        .get();
      expect(msSnap.empty).toBe(false);
      expect(msSnap.docs[0].data().questions['1'].answer).toBe('B');

      const missingSnap = await db!.collection('classificationCache').doc('nope').get();
      expect(missingSnap.exists).toBe(false);
    } finally {
      handle.restore();
    }
  });

  it('records and replays Turn-1 preInspectCache (PDF roles, file geos, consumed geometry) cleanly without live LLM calls', async () => {
    const sampleBuf = Buffer.from('%PDF-1.4 sample-mark-scheme-pdf-bytes');
    const sampleSha256 = crypto.createHash('sha256').update(sampleBuf).digest('hex');
    const sampleRole = {
      document_role: 'mark_scheme' as const,
      hasTextLayer: true,
      headerText: 'Mark Scheme Pearson Edexcel WEC13/01',
      isDigitalMarkScheme: true,
      isStudentPaper: false,
      isExaminerReport: false,
      board: 'Pearson Edexcel',
      paperCode: 'WEC13/01',
      examSeries: 'October 2024',
      source: 'preinspect_cache' as const,
    };
    const sampleGeo = {
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      has_handwriting: true,
      paper_code_hint: 'WEC13/01',
    };
    const sampleMatchedPaper = { paperId: 'official_wec13_oct_2024', title: 'WEC13/01 Oct 2024' };

    let capturedCassette: any = null;
    await runWithCassetteRecording(
      'preinspect-cache-test',
      async () => {
        recordPassivePdfRoleCacheHit(sampleSha256, sampleRole);
        recordPassivePreInspectFileGeos(sampleSha256, [sampleGeo]);
        recordPassivePreInspectConsumedGeometry({
          reusedByFileAndPage: new Map([['0:0', sampleGeo]]),
          reusedPageCount: 1,
          matchedPaper: sampleMatchedPaper,
        });
      },
      (cassette) => {
        capturedCassette = cassette;
      },
      { forceEnable: true }
    );

    expect(capturedCassette).not.toBeNull();
    const raw = JSON.stringify(capturedCassette);
    expect(raw).not.toContain('data:image/');
    expect(capturedCassette.preInspectCache?.pdfRolesBySha256?.[sampleSha256]?.document_role).toBe('mark_scheme');
    expect(capturedCassette.preInspectCache?.fileGeosBySha256?.[sampleSha256]).toHaveLength(1);
    expect(capturedCassette.preInspectCache?.consumedGeometry?.reusedByFileAndPage?.['0:0']).toMatchObject({
      has_handwriting: true,
    });

    resetPassiveCassetteHooksForTesting();
    fs.writeFileSync(cassettePath, raw, 'utf8');
    const textSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockRejectedValue(new Error('SHOULD_NOT_CALL_LIVE_LLM'));
    const handle = installGoldenCassette({
      goldenId: 'preinspect-cache-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const roleRes = await ImageGeometryService.classifyPdfDocumentRole({
        pdfBuffer: sampleBuf,
        originalName: 'MS.pdf',
      });
      expect(roleRes.document_role).toBe('mark_scheme');
      expect(roleRes.paperCode).toBe('WEC13/01');
      expect(textSpy).not.toHaveBeenCalled();

      const geos = PreInspectService.getCachedFileGeometriesByHash(sampleSha256);
      expect(geos).toHaveLength(1);
      expect(geos?.[0].has_handwriting).toBe(true);

      const consumed = PreInspectService.consumeCachedGeometry({ files: [] });
      expect(consumed.reusedPageCount).toBe(1);
      expect(consumed.reusedByFileAndPage.get('0:0')?.paper_code_hint).toBe('WEC13/01');
      expect(consumed.matchedPaper).toEqual(sampleMatchedPaper);
    } finally {
      handle.restore();
    }
  });

  it('replays expired classificationCache and parsedMarkingSchemesCache hits from firestoreCacheHits under NODE_ENV=test', async () => {
    const { validateModel } = await import('../config/aiModels.js');
    const dummyImg = { imageData: 'data:image/jpeg;base64,dummy_cls_cache_replay_img', pageIndex: 0 };
    const clsCacheKey = (ClassificationService as any).computeImagesCacheKey(
      [dummyImg],
      String(validateModel('fast')),
      false,
      undefined,
      '',
      false,
      ''
    );
    const dummyPdfBuf = Buffer.from('%PDF-1.4 dummy-ms-for-test');
    const pdfCacheKey = (MarkingSchemeParserService as any).computePdfBufferCacheKey([dummyPdfBuf]);

    const cassetteData = {
      version: 1,
      goldenId: 'expired-cache-replay-test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      recordedCostUsd: 0,
      callCount: 0,
      serviceCounts: {},
      entries: [],
      firestoreCacheHits: {
        [`classificationCache/${clsCacheKey}`]: {
          expiresAtMs: Date.now() - 86_400_000, // expired >24h ago — replay must still honor it
          resultsJson: JSON.stringify([
            {
              pageIndex: 0,
              mapperCategory: 'questionAnswer',
              result: {
                category: 'questionAnswer',
                reasoning: 'Replayed from cassette cache hit',
                apiUsed: 'gemini-helium',
                questions: [
                  {
                    questionNumber: '1',
                    text: 'What is opportunity cost? (1)',
                    studentWorkLines: [{ text: 'Next best alternative forgone', position: { x: 10, y: 20, width: 30, height: 5 } }],
                    confidence: 0.95,
                  },
                ],
              },
            },
          ]),
        },
        [`parsedMarkingSchemesCache/${pdfCacheKey}`]: {
          parsedScheme: {
            examDetails: { board: 'Pearson Edexcel', paperCode: 'WEC13/01', exam_series: 'October 2024' },
            questions: {
              '1': { totalMarks: 1, marks: [{ mark: '1', description: 'Next best alternative forgone' }] },
            },
          },
        },
      },
    };

    const prevReplayFlag = process.env.GOLDEN_CASSETTE_REPLAY_CACHE;
    fs.writeFileSync(cassettePath, JSON.stringify(cassetteData), 'utf8');
    const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockRejectedValue(new Error('SHOULD_NOT_CALL_LIVE_LLM'));
    const handle = installGoldenCassette({
      goldenId: 'expired-cache-replay-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      expect(process.env.EVAL_COLD_CACHE).toBe('false');
      expect(process.env.GOLDEN_CASSETTE_REPLAY_CACHE).toBe('true');

      const clsRes = await ClassificationService.classifyMultipleImages([dummyImg], 'fast' as any);
      expect(chatSpy).not.toHaveBeenCalled();
      expect(clsRes).toHaveLength(1);
      expect(clsRes[0].result.questions?.[0]?.questionNumber).toBe('1');

      const schemeRes = await MarkingSchemeParserService.getCachedSchemeByPdfBuffers([dummyPdfBuf]);
      expect(schemeRes.parsedScheme?.questions?.['1']?.totalMarks).toBe(1);
    } finally {
      handle.restore();
    }
    expect(process.env.GOLDEN_CASSETTE_REPLAY_CACHE).toBe(prevReplayFlag);
  });

  it('replays consumedGeometry by file SHA-256 regardless of upload order and replays Tier-1.5 ExamCatalogRepository DB hits', async () => {
    const qpBuf = Buffer.from('%PDF-1.4 qp-file-bytes-for-order-test');
    const msBuf = Buffer.from('%PDF-1.4 ms-file-bytes-for-order-test');
    const qpSha256 = crypto.createHash('sha256').update(qpBuf).digest('hex');

    let capturedCassette: any = null;
    await runWithCassetteRecording(
      'sha-order-and-tier15-test',
      async () => {
        // Record with MS at index 0, QP at index 1
        recordPassivePreInspectConsumedGeometry(
          {
            reusedByFileAndPage: new Map([
              ['1:0', { has_handwriting: true, paper_code_hint: 'WEC13/01' }],
              ['1:15', { has_handwriting: true, is_marking_scheme: false }],
            ]),
            reusedPageCount: 2,
          },
          [
            { buffer: msBuf, originalname: 'MS.pdf' },
            { buffer: qpBuf, originalname: 'QP.pdf' },
          ] as any
        );
        recordPassiveFirestoreCacheHit('markingSchemes', 'official_pearson_edexcel_wec13_01_october_2024', {
          examDetails: { board: 'Pearson Edexcel', paperCode: 'WEC13/01', exam_series: 'October 2024' },
          questions: { '1': { totalMarks: 1, answer: 'B' } },
        });
      },
      (cassette) => {
        capturedCassette = cassette;
      },
      { forceEnable: true }
    );

    expect(capturedCassette?.preInspectCache?.consumedGeometry?.reusedByFileSha256AndPage).toBeDefined();
    expect(
      capturedCassette.preInspectCache.consumedGeometry.reusedByFileSha256AndPage[`${qpSha256}:0`]
    ).toMatchObject({ paper_code_hint: 'WEC13/01' });
    expect(
      capturedCassette.preInspectCache.consumedGeometry.reusedByFileSha256AndPage[`${qpSha256}:15`]
    ).toMatchObject({ has_handwriting: true });

    resetPassiveCassetteHooksForTesting();
    fs.writeFileSync(cassettePath, JSON.stringify(capturedCassette), 'utf8');
    const handle = installGoldenCassette({
      goldenId: 'sha-order-and-tier15-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      // Replay with REVERSED upload order: QP at index 0, MS at index 1
      const consumed = PreInspectService.consumeCachedGeometry({
        files: [
          { buffer: qpBuf, originalname: 'QP.pdf' },
          { buffer: msBuf, originalname: 'MS.pdf' },
        ] as any,
      });
      expect(consumed.reusedPageCount).toBe(2);
      expect(consumed.reusedByFileAndPage.get('0:0')?.paper_code_hint).toBe('WEC13/01');
      expect(consumed.reusedByFileAndPage.get('0:15')?.has_handwriting).toBe(true);
      expect(consumed.reusedByFileAndPage.get('1:0')).toBeUndefined();

      const scheme = await ExamCatalogRepository.getCatalogedSchemeFromDatabase(
        'Pearson Edexcel',
        'WEC13/01',
        'October 2024'
      );
      expect(scheme?.questions?.['1']?.answer).toBe('B');
    } finally {
      handle.restore();
    }
  });

  it('replays cross-OS Vision OCR (+/-3% buffer size) and OS-agnostic LLM calls while failing closed on misses', async () => {
    const origBuf = Buffer.alloc(1000, 0x41);
    const slightlyDiffBuf = Buffer.alloc(1005, 0x42); // 0.5% diff, completely different SHA-256
    const veryDiffBuf = Buffer.alloc(1250, 0x43); // 25% diff -> MUST throw CASSETTE_MISS

    const origImg = 'data:image/jpeg;base64,bGludXgtcmVuZGVyZWQtYnl0ZXM=';
    const macImg = 'data:image/jpeg;base64,bWFjb3MtcmVuZGVyZWQtYnl0ZXM=';

    jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({
      fullTextAnnotation: { text: 'Cross-OS OCR OK' },
    });
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: '{"ok":true}',
      usageTokens: 20,
      inputTokens: 12,
      outputTokens: 8,
      finishReason: 'STOP',
    });

    let recorded: any = null;
    await runWithCassetteRecording(
      'cross-os-fallback-test',
      async () => {
        await GoogleVisionService.detectText(origBuf);
        await ModelProvider.callGeminiChat('sys', 'Evaluate Q7 on page 3', [origImg], 'fast', true, undefined, 'marking');
      },
      (c) => {
        recorded = c;
      },
      { forceEnable: true }
    );
    resetPassiveCassetteHooksForTesting();
    fs.writeFileSync(cassettePath, JSON.stringify(recorded), 'utf8');

    const handle = installGoldenCassette({
      goldenId: 'cross-os-fallback-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const visRes = await GoogleVisionService.detectText(slightlyDiffBuf);
      expect(visRes.fullTextAnnotation.text).toBe('Cross-OS OCR OK');

      await expect(GoogleVisionService.detectText(veryDiffBuf)).rejects.toThrow(
        'CASSETTE_MISS_EXTERNAL_API_BLOCKED'
      );

      const chatRes = await ModelProvider.callGeminiChat(
        'sys',
        'Evaluate Q7 on page 3',
        [macImg],
        'fast',
        true,
        undefined,
        'marking'
      );
      expect(chatRes.content).toBe('{"ok":true}');

      await expect(
        ModelProvider.callGeminiChat('sys', 'Evaluate Q99 on page 9', [macImg], 'fast', true, undefined, 'marking')
      ).rejects.toThrow('CASSETTE_MISS_EXTERNAL_API_BLOCKED');
    } finally {
      handle.restore();
    }
  });

  it('backfills non-SHA-matched file indices from reusedByFileAndPage while preserving SHA-256 matches', async () => {
    const pdfBuf = Buffer.from('%PDF-1.4 exact-matching-pdf');
    const pdfSha256 = crypto.createHash('sha256').update(pdfBuf).digest('hex');
    const reencodedJpg = Buffer.from('firebase-reencoded-jpg-bytes');
    const origJpgSha256 = crypto.createHash('sha256').update(Buffer.from('raw-mobile-jpg-bytes')).digest('hex');

    const pdfGeo = { is_acceptable_quality: true, is_cover_page: true, has_handwriting: false, paper_code_hint: 'WPH11/01' };
    const jpgGeo = { is_acceptable_quality: true, is_cover_page: false, has_handwriting: true, paper_code_hint: 'WPH11/01' };

    const cassetteObj = {
      version: 1,
      goldenId: 'partial-sha-backfill-test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      recordedCostUsd: 0,
      callCount: 0,
      serviceCounts: {},
      entries: [],
      preInspectCache: {
        consumedGeometry: {
          reusedPageCount: 2,
          reusedByFileSha256AndPage: {
            [`${origJpgSha256}:0`]: jpgGeo,
            [`${pdfSha256}:0`]: pdfGeo,
          },
          reusedByFileAndPage: {
            '0:0': jpgGeo,
            '1:0': { ...pdfGeo, paper_code_hint: 'SHOULD_NOT_OVERRIDE_SHA' },
          },
        },
      },
    };
    fs.writeFileSync(cassettePath, JSON.stringify(cassetteObj), 'utf8');

    const handle = installGoldenCassette({
      goldenId: 'partial-sha-backfill-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const reused = PreInspectService.consumeCachedGeometry({
        files: [{ buffer: reencodedJpg }, { buffer: pdfBuf }] as any,
      });
      expect(reused.reusedPageCount).toBe(2);
      expect(reused.reusedByFileAndPage.get('0:0')?.has_handwriting).toBe(true);
      expect(reused.reusedByFileAndPage.get('1:0')?.paper_code_hint).toBe('WPH11/01');
    } finally {
      handle.restore();
    }
  });

  it('replays out-of-order mapper buckets in 2-image-hash overlap chain order across OS image drift', async () => {
    const promptHash = crypto.createHash('sha256').update('map-prompt').digest('hex').slice(0, 10);
    const b0Hashes = ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9'];
    const b1Hashes = ['h8', 'h9', 'h10', 'h11', 'h12', 'h13', 'h14', 'h15', 'h16', 'h17'];

    const cassetteObj = {
      version: 1,
      goldenId: 'mapper-chain-order-test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      recordedCostUsd: 0,
      callCount: 2,
      serviceCounts: { 'ModelProvider.callGeminiChat': 2 },
      entries: [
        {
          seq: 0,
          service: 'ModelProvider.callGeminiChat',
          phase: 'mapper',
          model: 'gemini-helium',
          forceJson: true,
          imageCount: 10,
          imageHashes: b1Hashes,
          exactKey: 'exact-b1',
          structuralKey: `ModelProvider.callGeminiChat|mapper|gemini-helium|true|${b1Hashes.join(',')}|||${promptHash}`,
          response: { content: '{"bucket":"B1"}', usageTokens: 10, inputTokens: 5, outputTokens: 5, finishReason: 'STOP' },
          recordedAt: new Date().toISOString(),
        },
        {
          seq: 1,
          service: 'ModelProvider.callGeminiChat',
          phase: 'mapper',
          model: 'gemini-helium',
          forceJson: true,
          imageCount: 10,
          imageHashes: b0Hashes,
          exactKey: 'exact-b0',
          structuralKey: `ModelProvider.callGeminiChat|mapper|gemini-helium|true|${b0Hashes.join(',')}|||${promptHash}`,
          response: { content: '{"bucket":"B0"}', usageTokens: 10, inputTokens: 5, outputTokens: 5, finishReason: 'STOP' },
          recordedAt: new Date().toISOString(),
        },
      ],
    };

    // Derive exact promptHash using the harness's own normalizer via record mode for the prompt text
    let capturedPromptHash = '';
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: '{"bucket":"probe"}',
      usageTokens: 1,
      inputTokens: 1,
      outputTokens: 0,
      finishReason: 'STOP',
    });
    const probePath = path.join(tmpDir, 'probe.json');
    const probeRecorder = installGoldenCassette({
      goldenId: 'probe',
      cassettePath: probePath,
      mode: 'record',
    });
    try {
      await ModelProvider.callGeminiChat(
        'sys',
        'Map these 10 pages in exact order',
        Array.from({ length: 10 }, (_, i) => `data:image/jpeg;base64,${Buffer.from(`mac-${i}`).toString('base64')}`),
        'gemini-helium',
        true,
        undefined,
        'mapper'
      );
    } finally {
      probeRecorder.restore();
    }
    const probeData = JSON.parse(fs.readFileSync(probePath, 'utf8'));
    capturedPromptHash = String(probeData.entries[0].structuralKey).split('|').pop() || '';
    cassetteObj.entries[0].structuralKey = `ModelProvider.callGeminiChat|mapper|gemini-helium|true|${b1Hashes.join(',')}|||${capturedPromptHash}`;
    cassetteObj.entries[1].structuralKey = `ModelProvider.callGeminiChat|mapper|gemini-helium|true|${b0Hashes.join(',')}|||${capturedPromptHash}`;
    fs.writeFileSync(cassettePath, JSON.stringify(cassetteObj), 'utf8');

    const handle = installGoldenCassette({
      goldenId: 'mapper-chain-order-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const macImgs = (offset: number) =>
        Array.from({ length: 10 }, (_, i) => `data:image/jpeg;base64,${Buffer.from(`drift-${offset}-${i}`).toString('base64')}`);
      const first = await ModelProvider.callGeminiChat('sys', 'Map these 10 pages in exact order', macImgs(0), 'gemini-helium', true, undefined, 'mapper');
      const second = await ModelProvider.callGeminiChat('sys', 'Map these 10 pages in exact order', macImgs(1), 'gemini-helium', true, undefined, 'mapper');
      expect(JSON.parse(first.content).bucket).toBe('B0');
      expect(JSON.parse(second.content).bucket).toBe('B1');
    } finally {
      handle.restore();
    }
  });

  it('prefers local sequence window (+/-8) for Vision OCR and uses image dimensions for Mathpix replay', async () => {
    // Capture optionsTag for Vision detectText and Mathpix processImage via dummy probe record
    jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({ fullTextAnnotation: { text: 'probe' } });
    jest.spyOn(MathpixService, 'processImage').mockResolvedValue({ text: 'probe' } as any);
    const probePath = path.join(tmpDir, 'bin-probe.json');
    const probeRec = installGoldenCassette({ goldenId: 'bin-probe', cassettePath: probePath, mode: 'record' });
    const visDummy = Buffer.alloc(1000, 0x01);
    const mpDummy = Buffer.alloc(1000, 0x02);
    try {
      await GoogleVisionService.detectText(visDummy);
      await MathpixService.processImage(mpDummy, {});
    } finally {
      probeRec.restore();
    }
    const probeEntries = JSON.parse(fs.readFileSync(probePath, 'utf8')).entries;
    const visOptTag = String(probeEntries[0].structuralKey).split('|')[1];
    const mpOptTag = String(probeEntries[1].structuralKey).split('|')[1];

    // Build 21 Vision entries: ordinal 0 (size 1010, label='BATCH0'), ordinals 1..19 (size 5000), ordinal 20 (size 1001, label='BATCH2')
    const visionEntries = Array.from({ length: 21 }, (_, idx) => ({
      seq: idx,
      service: 'GoogleVisionService.detectText',
      bufferLength: idx === 0 ? 1010 : idx === 20 ? 1001 : 5000,
      exactKey: `vis-exact-${idx}`,
      structuralKey: `GoogleVisionService.detectText|${visOptTag}|${idx === 0 ? 1010 : idx === 20 ? 1001 : 5000}`,
      response: {
        fullTextAnnotation: {
          text: idx === 0 ? 'BATCH0' : idx === 20 ? 'BATCH2' : `MID-${idx}`,
          pages: [{ width: 100, height: 100 }],
        },
      },
      recordedAt: new Date().toISOString(),
    }));

    // Build two Mathpix entries with close byte lengths (~2% apart) but distinct image_width x image_height
    const mpImgA = await sharp({ create: { width: 40, height: 60, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();
    const mpImgB = await sharp({ create: { width: 55, height: 60, channels: 3, background: { r: 240, g: 240, b: 240 } } }).jpeg().toBuffer();
    const visQueryBuf = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();

    const mathpixEntries = [
      {
        seq: 21,
        service: 'MathpixService.processImage',
        bufferLength: mpImgB.length, // Closer in byte length to mpImgA? Force exact tie/inversion:
        exactKey: 'mp-exact-b',
        structuralKey: `MathpixService.processImage|${mpOptTag}|${mpImgB.length}`,
        response: { image_width: 55, image_height: 60, text: 'MP_B' },
        recordedAt: new Date().toISOString(),
      },
      {
        seq: 22,
        service: 'MathpixService.processImage',
        bufferLength: Math.round(mpImgA.length * 1.02),
        exactKey: 'mp-exact-a',
        structuralKey: `MathpixService.processImage|${mpOptTag}|${Math.round(mpImgA.length * 1.02)}`,
        response: { image_width: 40, image_height: 60, text: 'MP_A' },
        recordedAt: new Date().toISOString(),
      },
    ];
    // Adjust vision query buffer size close to 1000 so ordinal 20 (1001) is closer globally than ordinal 0 (1010)
    const paddedVisQuery = Buffer.concat([visQueryBuf, Buffer.alloc(Math.max(0, 1000 - visQueryBuf.length), 0)]);
    const visBufferTarget0 = paddedVisQuery.length + 10; // 1.0% diff, inside +/-8 window
    const visBufferTarget20 = paddedVisQuery.length + 1; // 0.1% diff, outside +/-8 window
    visionEntries[0].bufferLength = visBufferTarget0;
    visionEntries[0].structuralKey = `GoogleVisionService.detectText|${visOptTag}|${visBufferTarget0}`;
    visionEntries[20].bufferLength = visBufferTarget20;
    visionEntries[20].structuralKey = `GoogleVisionService.detectText|${visOptTag}|${visBufferTarget20}`;

    // Simulate cross-OS JPEG byte drift: MP_B (55x60) is closer in byte length (+2B) than MP_A (40x60, +20B),
    // so structuralKey does NOT match directly and replay MUST use image_width/image_height to pick MP_A.
    mathpixEntries[0].bufferLength = mpImgA.length + 2;
    mathpixEntries[0].structuralKey = `MathpixService.processImage|${mpOptTag}|${mpImgA.length + 2}`;
    mathpixEntries[1].bufferLength = mpImgA.length + 20;
    mathpixEntries[1].structuralKey = `MathpixService.processImage|${mpOptTag}|${mpImgA.length + 20}`;

    const cassetteObj = {
      version: 1,
      goldenId: 'vision-window-and-mathpix-dims',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      recordedCostUsd: 0,
      callCount: visionEntries.length + mathpixEntries.length,
      serviceCounts: {
        'GoogleVisionService.detectText': visionEntries.length,
        'MathpixService.processImage': mathpixEntries.length,
      },
      entries: [...visionEntries, ...mathpixEntries],
    };
    fs.writeFileSync(cassettePath, JSON.stringify(cassetteObj), 'utf8');

    const handle = installGoldenCassette({
      goldenId: 'vision-window-and-mathpix-dims',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      // First Vision call (ordinal 0) MUST pick BATCH0 (within +/-8), not closer-sized BATCH2 (ordinal 20)
      const visRes = await GoogleVisionService.detectText(paddedVisQuery);
      expect(visRes.fullTextAnnotation.text).toBe('BATCH0');

      // Mathpix call with 40x60 image MUST pick MP_A (40x60), not exact-byte-length MP_B (55x60)
      const mpRes = await MathpixService.processImage(mpImgA, {});
      expect(mpRes.text).toBe('MP_A');
    } finally {
      handle.restore();
    }
  });

  it('assembles shifted-batch preFlight pages accurately when PDF-local cache hits shrink batch sizes', async () => {
    // Recorded as 2 batches of 4 images each (8 pages total), with hw=true at batch 0 [1]
    // and ms=true at batch 1 [2]. Replay sends a single shifted batch of 6 images skipping
    // two cached pages (cover + blank), so hw=true moves to [0] and ms=true moves to [4].
    const makeImgs = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => `data:image/jpeg;base64,${Buffer.from(`${prefix}-${i}`).toString('base64')}`);

    const batch0Pages = [
      { ok: true, s: 'US', sn: 'Physics', cov: true, ev: 'Edexcel Physics Cover Page' },
      { ok: true, s: 'US', sn: 'Physics', hw: true, ev: 'SUVAT derivation velocity acceleration 9.81' },
      { ok: true, s: 'US', sn: 'Physics', pq: true, ev: 'Vector diagram projectile trajectory angle' },
      { ok: true, s: 'US', sn: 'Physics', pq: true, ev: 'Blank spacer sheet interior' },
    ];
    const batch1Pages = [
      { ok: true, s: 'US', sn: 'Physics', pq: true, ev: 'Concrete stress crack formation capsules' },
      { ok: true, s: 'US', sn: 'Physics', pq: true, ev: 'Elastic cord glider air track' },
      { ok: true, s: 'US', sn: 'Physics', ms: true, ev: 'Indicative content mark scheme M1 A1' },
      { ok: true, s: 'US', sn: 'Physics', pq: true, ev: 'Data formulae relationships sheet' },
    ];

    const probePath = path.join(tmpDir, 'pf-probe.json');
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({ pages: batch0Pages }),
      usageTokens: 10,
      inputTokens: 5,
      outputTokens: 5,
      finishReason: 'STOP',
    });
    const probeRec = installGoldenCassette({ goldenId: 'pf-probe', cassettePath: probePath, mode: 'record' });
    try {
      await ModelProvider.callGeminiChat('sys', 'Analyze all 4 attached page images', makeImgs(4, 'rec0'), 'lite', true, undefined, 'preFlight');
    } finally {
      probeRec.restore();
    }
    const probeSk = String(JSON.parse(fs.readFileSync(probePath, 'utf8')).entries[0].structuralKey);
    const promptHash = probeSk.split('|').pop() || '';

    const cassetteObj = {
      version: 1,
      goldenId: 'shifted-preflight-test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      recordedCostUsd: 0,
      callCount: 2,
      serviceCounts: { 'ModelProvider.callGeminiChat': 2 },
      preInspectCache: {
        consumedGeometry: {
          reusedPageCount: 2,
          reusedByFileAndPage: { '0:0': { is_cover_page: true }, '0:3': { is_acceptable_quality: true } },
        },
      },
      entries: [
        {
          seq: 0,
          service: 'ModelProvider.callGeminiChat',
          phase: 'preFlight',
          model: 'lite',
          forceJson: true,
          imageCount: 4,
          imageHashes: ['rh0', 'rh1', 'rh2', 'rh3'],
          exactKey: 'pf-exact-0',
          structuralKey: `ModelProvider.callGeminiChat|preFlight|lite|true|rh0,rh1,rh2,rh3|||${promptHash}`,
          response: { content: JSON.stringify({ pages: batch0Pages }), inputTokens: 10, outputTokens: 5, usageTokens: 15, finishReason: 'STOP' },
          recordedAt: new Date().toISOString(),
        },
        {
          seq: 1,
          service: 'ModelProvider.callGeminiChat',
          phase: 'preFlight',
          model: 'lite',
          forceJson: true,
          imageCount: 4,
          imageHashes: ['rh4', 'rh5', 'rh6', 'rh7'],
          exactKey: 'pf-exact-1',
          structuralKey: `ModelProvider.callGeminiChat|preFlight|lite|true|rh4,rh5,rh6,rh7|||${promptHash}`,
          response: { content: JSON.stringify({ pages: batch1Pages }), inputTokens: 10, outputTokens: 5, usageTokens: 15, finishReason: 'STOP' },
          recordedAt: new Date().toISOString(),
        },
      ],
    };
    fs.writeFileSync(cassettePath, JSON.stringify(cassetteObj), 'utf8');

    const handle = installGoldenCassette({
      goldenId: 'shifted-preflight-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const shiftedPrompt = [
        'Analyze all 6 attached page images in order.',
        'Image 1 OCR excerpt (for text legibility): """SUVAT derivation velocity acceleration 9.81"""',
        'Image 2 OCR excerpt (for text legibility): """Vector diagram projectile trajectory angle"""',
        'Image 3 OCR excerpt (for text legibility): """Concrete stress crack formation capsules"""',
        'Image 4 OCR excerpt (for text legibility): """Elastic cord glider air track"""',
        'Image 5 OCR excerpt (for text legibility): """Indicative content mark scheme M1 A1"""',
        'Image 6 OCR excerpt (for text legibility): """Data formulae relationships sheet"""',
      ].join('\n');
      const res = await ModelProvider.callGeminiChat('sys', shiftedPrompt, makeImgs(6, 'rep'), 'lite', true, undefined, 'preFlight');
      const parsed = JSON.parse(res.content);
      expect(parsed.pages).toHaveLength(6);
      expect(parsed.pages[0].hw).toBe(true);
      expect(parsed.pages[1].ev).toContain('Vector diagram');
      expect(parsed.pages[2].ev).toContain('Concrete stress');
      expect(parsed.pages[3].ev).toContain('Elastic cord');
      expect(parsed.pages[4].ms).toBe(true);
      expect(parsed.pages[5].ev).toContain('Data formulae');
    } finally {
      handle.restore();
    }
  });

  it('slices subset-page classification responses from larger recorded classification entries and rejects missing pages', async () => {
    const cassetteObj = {
      version: 1,
      goldenId: 'subset-classification-test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      recordedCostUsd: 0,
      callCount: 1,
      serviceCounts: { 'ModelProvider.callGeminiChat': 1 },
      entries: [
        {
          seq: 0,
          service: 'ModelProvider.callGeminiChat',
          phase: 'classification',
          model: 'gemini-helium',
          forceJson: true,
          imageCount: 3,
          imageHashes: ['h16', 'h17', 'h22'],
          exactKey: 'cls-exact-0',
          structuralKey: 'ModelProvider.callGeminiChat|classification|gemini-helium|true|h16,h17,h22|4|p16,p17,p22|abc1234567',
          response: {
            content: JSON.stringify({
              pages: [
                { c: 'questionAnswer', qs: [{ qn: '8' }] },
                { c: 'questionAnswer', qs: [{ qn: '9' }] },
                { c: 'questionOnly', qs: [{ qn: 'S2-8' }] },
              ],
            }),
            inputTokens: 100,
            outputTokens: 50,
            usageTokens: 150,
            finishReason: 'STOP',
          },
          recordedAt: new Date().toISOString(),
        },
      ],
    };
    fs.writeFileSync(cassettePath, JSON.stringify(cassetteObj), 'utf8');

    const handle = installGoldenCassette({
      goldenId: 'subset-classification-test',
      cassettePath,
      mode: 'replay',
      budgetUsd: 0,
    });
    try {
      const imgs = (n: number) =>
        Array.from({ length: n }, (_, i) => `data:image/jpeg;base64,${Buffer.from(`img-${i}`).toString('base64')}`);

      // Missing page p99 MUST fail closed before consuming the recorded entry
      await expect(
        ModelProvider.callGeminiChat(
          'sys',
          'Image 1 (Page 16, pages[0]): [8]\nImage 2 (Page 99, pages[1]): [9]',
          imgs(2),
          'gemini-helium',
          true,
          undefined,
          'classification'
        )
      ).rejects.toThrow('CASSETTE_MISS_EXTERNAL_API_BLOCKED');

      // Valid subset p16,p17 MUST slice cleanly from recorded p16,p17,p22
      const res = await ModelProvider.callGeminiChat(
        'sys',
        'Image 1 (Page 16, pages[0]): [8]\nImage 2 (Page 17, pages[1]): [9]',
        imgs(2),
        'gemini-helium',
        true,
        undefined,
        'classification'
      );
      const parsed = JSON.parse(res.content);
      expect(parsed.pages).toHaveLength(2);
      expect(parsed.pages[0].qs[0].qn).toBe('8');
      expect(parsed.pages[1].qs[0].qn).toBe('9');
    } finally {
      handle.restore();
    }
  });

  it('caches PDF rasterization in replay mode keyed by SHA-256 + options, isolates mutations, and skips cache in record mode', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-pdf-cache-test-'));
    const savedCacheFlag = process.env.GOLDEN_PDF_CACHE;
    const savedCacheDir = process.env.GOLDEN_PDF_CACHE_DIR;
    const origConvert = PdfProcessingService.convertPdfToImages;
    const stubConvert = jest.fn(async (_buf: Buffer, _opts: any) => [
      { pageIndex: 0, imageData: 'data:image/jpeg;base64,abc', width: 1000, height: 1400 },
    ]);
    PdfProcessingService.convertPdfToImages = stubConvert as any;
    process.env.GOLDEN_PDF_CACHE = 'true';
    process.env.GOLDEN_PDF_CACHE_DIR = cacheDir;

    fs.writeFileSync(
      cassettePath,
      JSON.stringify({
        schemaVersion: 1,
        goldenId: 'pdf-cache-test',
        recordedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        entries: [],
      }),
      'utf8'
    );

    const bufA = Buffer.from('%PDF-1.4 sample-A');
    const bufB = Buffer.from('%PDF-1.4 sample-B');

    let replayHandle: ReturnType<typeof installGoldenCassette> | null = null;
    try {
      replayHandle = installGoldenCassette({
        goldenId: 'pdf-cache-test',
        cassettePath,
        mode: 'replay',
        budgetUsd: 0,
      });

      const first = await PdfProcessingService.convertPdfToImages(bufA, { density: 220 });
      expect(stubConvert).toHaveBeenCalledTimes(1);
      // Mutate returned object — cached disk copy must stay clean
      first[0].imageData = 'mutated';

      const second = await PdfProcessingService.convertPdfToImages(bufA, { density: 220 });
      expect(stubConvert).toHaveBeenCalledTimes(1);
      expect(second[0].imageData).toBe('data:image/jpeg;base64,abc');

      // Different density / selectedPageIndices / buffer bytes must miss cache
      await PdfProcessingService.convertPdfToImages(bufA, { density: 96 });
      expect(stubConvert).toHaveBeenCalledTimes(2);
      await PdfProcessingService.convertPdfToImages(bufA, { density: 220, selectedPageIndices: [0] });
      expect(stubConvert).toHaveBeenCalledTimes(3);
      await PdfProcessingService.convertPdfToImages(bufB, { density: 220 });
      expect(stubConvert).toHaveBeenCalledTimes(4);

      replayHandle.restore();
      replayHandle = null;

      // GOLDEN_PDF_CACHE='false' bypasses disk cache
      process.env.GOLDEN_PDF_CACHE = 'false';
      const bypassHandle = installGoldenCassette({
        goldenId: 'pdf-cache-test',
        cassettePath,
        mode: 'replay',
        budgetUsd: 0,
      });
      await PdfProcessingService.convertPdfToImages(bufA, { density: 220 });
      expect(stubConvert).toHaveBeenCalledTimes(5);
      bypassHandle.restore();

      // Record mode NEVER reads or uses disk cache
      process.env.GOLDEN_PDF_CACHE = 'true';
      const recordHandle = installGoldenCassette({
        goldenId: 'pdf-cache-test',
        cassettePath,
        mode: 'record',
        budgetUsd: 1,
      });
      await PdfProcessingService.convertPdfToImages(bufA, { density: 220 });
      expect(stubConvert).toHaveBeenCalledTimes(6);
      recordHandle.restore();
    } finally {
      replayHandle?.restore();
      PdfProcessingService.convertPdfToImages = origConvert;
      if (savedCacheFlag === undefined) delete process.env.GOLDEN_PDF_CACHE;
      else process.env.GOLDEN_PDF_CACHE = savedCacheFlag;
      if (savedCacheDir === undefined) delete process.env.GOLDEN_PDF_CACHE_DIR;
      else process.env.GOLDEN_PDF_CACHE_DIR = savedCacheDir;
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
