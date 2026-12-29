import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ModelProvider } from '../utils/ModelProvider.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { MathpixService } from '../services/ocr/MathpixService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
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
