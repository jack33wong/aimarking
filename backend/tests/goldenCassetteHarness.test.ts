import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
});
