import sharp from 'sharp';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { isVisionVerbatimSubject, resolveSubjectProfile } from '../config/subjectProfiles.js';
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

    test('inherits base question on sandwiched non-blank-filler [] page (Q6 p27) while keeping blank fillers and cross-question gaps as metadata', () => {
      const maps = ClassificationMapper.buildDigitalPageMapsFromTextResult({
        pageIndices: [13, 14, 15, 26, 27, 28, 29, 30],
        pagesQuestionLists: [
          ['3.7'],          // p13 Q3 end
          [],               // p14 between Q3 & Q4 -> stays metadata
          ['4.1'],          // p15 Q4 start
          ['6.4', '6.5'],   // p26 Q6
          [],               // p27 Q6.6 raster diagram -> MUST inherit Q6
          ['6.7'],          // p28 Q6
          [],               // p29 explicit blank filler -> stays metadata
          ['6.8'],          // p30 Q6 (hypothetical)
        ],
        geometryResults: [
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: false },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: true },
          { has_handwriting: false, has_printed_questions: false },
          { has_handwriting: false, has_printed_questions: true },
        ],
        pageTexts: [
          { pageIndex: 13, text: '03.7 Give one reason. [1 mark]' },
          { pageIndex: 14, text: 'There are no questions printed on this page' },
          { pageIndex: 15, text: '04.1 Smoking [1 mark]' },
          { pageIndex: 26, text: '06.4 Describe ... [1 mark] 06.5 Explain ... [2 marks]' },
          { pageIndex: 27, text: '06.6 Figure 11 shows two cells. [6 marks]' },
          { pageIndex: 28, text: '06.7 Conclusion [2 marks]' },
          { pageIndex: 29, text: 'There are no questions printed on this page\nDO NOT WRITE ON THIS PAGE' },
          { pageIndex: 30, text: '06.8 Extra part [1 mark]' },
        ],
      });

      // Cross-question gap p14 stays metadata
      expect(maps[1].category).toBe('metadata');
      expect(maps[1].flatQuestions).toEqual([]);
      // Sandwiched Q6 p27 inherits Q6 as questionOnly
      expect(maps[4].category).toBe('questionOnly');
      expect(maps[4].flatQuestions).toEqual(['6']);
      expect(maps[4].questions).toEqual([{ questionNumber: '6' }]);
      // Explicit blank filler p29 stays metadata even between Q6 pages
      expect(maps[6].category).toBe('metadata');
      expect(maps[6].flatQuestions).toEqual([]);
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

  describe('Pre-Flight tick/bar-chart hw prompt, restored batch size 8, and MEDIUM resolution', () => {
    test('analyzeBatch defaults to batchSize=8, omits thinking override, includes tick/bar-chart hw rule, and uses MEDIUM media resolution outside test mode', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevBatchSize = process.env.PREFLIGHT_BATCH_SIZE;
      process.env.NODE_ENV = 'production';
      delete process.env.PREFLIGHT_BATCH_SIZE;

      const spy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(
        async (_sys, _usr, images) => {
          const count = Array.isArray(images) ? images.length : 1;
          return {
            content: JSON.stringify({
              pages: Array.from({ length: count }, (_, idx) => ({
                s: 'US',
                sn: 'Combined Science',
                hw: idx === 1,
                pq: true,
              })),
            }),
            modelName: 'gemini-3.5-flash-lite',
            usageTokens: 400,
            inputTokens: 300,
            outputTokens: 100,
          } as any;
        }
      );

      try {
        // 10 items with restored default batchSize=8 must split into 2 calls (8 + 2)
        const items = Array.from({ length: 10 }, (_, i) => ({
          imageData: `data:image/jpeg;base64,IMG_${i}`,
        }));
        const res = await ImageGeometryService.analyzeBatch(items, 'fast');

        expect(res).toHaveLength(10);
        expect(res[1].has_handwriting).toBe(true);
        expect(spy).toHaveBeenCalledTimes(2);
        expect((spy.mock.calls[0][2] as string[]).length).toBe(8);
        expect((spy.mock.calls[1][2] as string[]).length).toBe(2);
        const sysPrompt = String(spy.mock.calls[0][0]);
        expect(sysPrompt).toMatch(/bar-chart|tick/i);
        expect(spy.mock.calls[0][7]).toBeUndefined();
        expect(spy.mock.calls[0][8]).toEqual({ defaultMediaResolution: 'MEDIUM' });
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        if (prevBatchSize === undefined) delete process.env.PREFLIGHT_BATCH_SIZE;
        else process.env.PREFLIGHT_BATCH_SIZE = prevBatchSize;
      }
    });
  });

  describe('Combined Science Biology VISION_VERBATIM OCR routing (8464/B/1F)', () => {
    test('routes AQA 8464/B/1F and Edexcel 1SC0/1B to VISION_VERBATIM while keeping Chemistry & Physics on MATHPIX_LATEX', () => {
      expect(isVisionVerbatimSubject('Combined Science', '8464/B/1F')).toBe(true);
      expect(isVisionVerbatimSubject('Combined Science', '1SC0/1B')).toBe(true);
      expect(isVisionVerbatimSubject('Combined Science', '8464/C/1F')).toBe(false);
      expect(isVisionVerbatimSubject('Combined Science', '8464/P/1H')).toBe(false);

      const bioProfile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'Combined Science',
        paperCode: '8464/B/1F',
      });
      expect(bioProfile.ocrStrategy).toBe('VISION_VERBATIM');

      const edexcelBioProfile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'Combined Science',
        paperCode: '1SC0/1B',
      });
      expect(edexcelBioProfile.ocrStrategy).toBe('VISION_VERBATIM');

      const chemProfile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'Combined Science',
        paperCode: '8464/C/1F',
      });
      expect(chemProfile.ocrStrategy).toBe('MATHPIX_LATEX');

      const physProfile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'Combined Science',
        paperCode: '8464/P/1H',
      });
      expect(physProfile.ocrStrategy).toBe('MATHPIX_LATEX');
    });
  });
});
