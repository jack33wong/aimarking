import sharp from 'sharp';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { ImageUtils } from '../utils/ImageUtils.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { UsageTracker } from '../utils/UsageTracker.js';

describe('Phase 5: Cost Cut #2 & Speed (Digital-PDF Fast Mapper + Single-Pass Preprocessing)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('ClassificationMapper.buildDigitalPageMapsFromTextResult', () => {
    test('promotes trailing hw=false pages of attempted question (Q2 p10) while keeping blank Q3 as questionOnly', () => {
      const maps = ClassificationMapper.buildDigitalPageMapsFromTextResult({
        pageIndices: [0, 1, 2, 3, 4, 5, 6],
        pagesQuestionLists: [
          [],              // p0 cover
          ['01.1', '01.2'], // p1 Q1 attempted
          ['02.1', '02.2'], // p2 Q2 attempted
          ['02.8', '02.9'], // p3 Q2 trailing bar-chart/tick page mislabeled hw=false
          ['03.1', '03.2'], // p4 Q3 blank
          ['03.3'],         // p5 Q3 blank
          [],               // p6 blank meta
        ],
        geometryResults: [
          { is_cover_page: true, has_handwriting: false },
          { has_handwriting: true, has_printed_questions: true },
          { has_handwriting: true, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: false },
        ],
      });

      expect(maps).toHaveLength(7);
      expect(maps[0].category).toBe('frontPage');
      expect(maps[1].category).toBe('questionAnswer');
      expect(maps[2].category).toBe('questionAnswer');
      // Continuity promotion: Q2 had handwriting on p2 -> p3 MUST be questionAnswer!
      expect(maps[3].category).toBe('questionAnswer');
      expect(maps[3].flatQuestions).toEqual(['2.8', '2.9']);
      // Completely blank Q3 pages stay questionOnly ($0 downstream!)
      expect(maps[4].category).toBe('questionOnly');
      expect(maps[5].category).toBe('questionOnly');
      // Blank page stays metadata
      expect(maps[6].category).toBe('metadata');
    });
  });

  describe('ClassificationMapper.mapDigitalPdfPages', () => {
    test('maps born-digital PDF via single text-only Lite call (images: []) and records mapper usage', async () => {
      const tracker = new UsageTracker();
      const spy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(
        async (_sys, _usr, images, model, _json, tr, phase) => {
          expect(images).toEqual([]);
          expect(model).toBe('lite');
          expect(phase).toBe('mapper');
          if (tr) tr.recordPhaseUsage('mapper', 3000, 120, 0, 'gemini-3.5-flash-lite', 0.0009);
          return {
            content: JSON.stringify({ p: [[], ['1.1', '1.2'], ['2.1'], ['2.8'], ['3.1']] }),
            modelName: 'gemini-3.5-flash-lite',
            usageTokens: 3120,
            inputTokens: 3000,
            outputTokens: 120,
          } as any;
        }
      );

      const maps = await ClassificationMapper.mapDigitalPdfPages({
        pageTexts: [
          { pageIndex: 0, text: 'AQA Combined Science 8464/B/1F June 2022' },
          { pageIndex: 1, text: '01.1 Acid in stomach [1 mark]\n01.2 Enzyme [1 mark]' },
          { pageIndex: 2, text: '02.1 Photosynthesis [2 marks]' },
          { pageIndex: 3, text: '02.8 Complete Figure 5 bar chart [4 marks]' },
          { pageIndex: 4, text: '03.1 State one control variable [1 mark]' },
        ],
        geometryResults: [
          { is_cover_page: true, has_handwriting: false },
          { has_handwriting: true, has_printed_questions: true },
          { has_handwriting: true, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
        ],
        tracker,
      });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(maps).not.toBeNull();
      expect(maps![0].category).toBe('frontPage');
      expect(maps![3].category).toBe('questionAnswer');
      expect(maps![4].category).toBe('questionOnly');
      expect(tracker.calculateCost('fast').mapper).toBeCloseTo(0.0009, 6);
    });

    test('returns null on page-count mismatch so Stage 2 transparently falls back to Vision mapper', async () => {
      jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({ p: [[], ['1.1']] }),
        modelName: 'gemini-3.5-flash-lite',
        usageTokens: 200,
        inputTokens: 180,
        outputTokens: 20,
      } as any);

      const maps = await ClassificationMapper.mapDigitalPdfPages({
        pageTexts: [
          { pageIndex: 0, text: 'Cover' },
          { pageIndex: 1, text: 'Q1' },
          { pageIndex: 2, text: 'Q2' },
        ],
        geometryResults: [{ is_cover_page: true }, { has_handwriting: true }, { has_handwriting: false }],
      });
      expect(maps).toBeNull();
    });

    test('returns null on invalid non-JSON output', async () => {
      jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: 'not json at all',
        modelName: 'gemini-3.5-flash-lite',
        usageTokens: 100,
        inputTokens: 80,
        outputTokens: 20,
      } as any);

      const maps = await ClassificationMapper.mapDigitalPdfPages({
        pageTexts: [
          { pageIndex: 0, text: 'Cover' },
          { pageIndex: 1, text: 'Q1' },
        ],
        geometryResults: [{ is_cover_page: true }, { has_handwriting: true }],
      });
      expect(maps).toBeNull();
    });
  });

  describe('ImageUtils.preProcessWithMetadata single-pass skipOcrVariant', () => {
    test('skips grayscale ocrImageData when skipOcrVariant=true and keeps both variants by default', async () => {
      const tinyPng = await sharp({
        create: { width: 120, height: 160, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .png()
        .toBuffer();
      const dataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`;

      const fast = await ImageUtils.preProcessWithMetadata(dataUrl, { skipOcrVariant: true });
      expect(fast.imageData.startsWith('data:image/webp;base64,')).toBe(true);
      expect(fast.ocrImageData).toBeUndefined();
      expect(fast.width).toBe(120);
      expect(fast.height).toBe(160);

      const full = await ImageUtils.preProcessWithMetadata(dataUrl);
      expect(full.imageData.startsWith('data:image/webp;base64,')).toBe(true);
      expect(full.ocrImageData?.startsWith('data:image/webp;base64,')).toBe(true);
      expect(full.width).toBe(120);
      expect(full.height).toBe(160);
    });
  });
});
