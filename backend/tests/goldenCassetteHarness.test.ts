import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ModelProvider } from '../utils/ModelProvider.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { MathpixService } from '../services/ocr/MathpixService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import {
  runWithCassetteRecording,
  resetPassiveCassetteHooksForTesting,
  recordPassiveFirestoreCacheHit,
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
});
