import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { isVisionVerbatimSubject, resolveSubjectProfile } from '../config/subjectProfiles.js';
import { OCRService } from '../services/ocr/OCRService.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';

describe('Phase 1 Cost Refactor: VISION_VERBATIM Routing, Orientation Vision Reuse & Prompt Diet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Subject OCR Strategy Routing (VISION_VERBATIM vs MATHPIX_LATEX)', () => {
    it('routes Biology, Computer Science, Geography, Economics, Business, Psychology, History, and RS to VISION_VERBATIM', () => {
      const visionSubjects = [
        'Biology',
        'Computer Science',
        'Geography',
        'Economics',
        'Business Studies',
        'Psychology',
        'History',
        'Religious Studies'
      ];

      for (const subject of visionSubjects) {
        expect(isVisionVerbatimSubject(subject)).toBe(true);
        const byomsProfile = resolveSubjectProfile({ detectedSubject: 'UNIVERSAL_BYOMS', subject });
        expect(byomsProfile.ocrStrategy).toBe('VISION_VERBATIM');

        const fallbackProfile = resolveSubjectProfile({ subject });
        expect(fallbackProfile.ocrStrategy).toBe('VISION_VERBATIM');
      }
    });

    it('keeps Mathematics, Physics, Chemistry, and Combined Science strictly on MATHPIX_LATEX', () => {
      const mathpixSubjects = ['Mathematics', 'Further Maths', 'Physics', 'Chemistry', 'Combined Science: Trilogy'];

      for (const subject of mathpixSubjects) {
        expect(isVisionVerbatimSubject(subject)).toBe(false);
        const profile = resolveSubjectProfile({ detectedSubject: 'UNIVERSAL_BYOMS', subject });
        expect(profile.ocrStrategy).toBe('MATHPIX_LATEX');
      }
    });
  });

  describe('Orientation Google Cloud Vision OCR Reuse', () => {
    const fakeFullTextAnnotation = {
      pages: [
        {
          width: 1200,
          height: 1600,
          blocks: [
            {
              boundingBox: {
                vertices: [
                  { x: 100, y: 200 },
                  { x: 700, y: 200 },
                  { x: 700, y: 240 },
                  { x: 100, y: 240 }
                ]
              },
              paragraphs: [
                {
                  words: [
                    {
                      boundingBox: {
                        vertices: [
                          { x: 100, y: 200 },
                          { x: 350, y: 200 },
                          { x: 350, y: 240 },
                          { x: 100, y: 240 }
                        ]
                      },
                      symbols: [{ text: 'O' }, { text: 's' }, { text: 'm' }, { text: 'o' }, { text: 's' }, { text: 'i' }, { text: 's' }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ],
      text: 'Osmosis'
    };

    it('reuses precomputedVisionAnnotation (0 extra Vision calls) when image dimensions match within ±2px', async () => {
      const dummyBase64 = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');
      jest.spyOn(GoogleVisionService, 'getImageMetadata').mockResolvedValue({ width: 1200, height: 1600 });
      const detectTextSpy = jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({
        fullTextAnnotation: fakeFullTextAnnotation
      } as any);

      const result = await OCRService.processImage(
        dummyBase64,
        {
          pageIndex: 0,
          ocrStrategy: 'VISION_VERBATIM',
          precomputedVisionAnnotation: fakeFullTextAnnotation,
          precomputedVisionDimensions: { width: 1201, height: 1599 }
        },
        false
      );

      expect(detectTextSpy).not.toHaveBeenCalled();
      expect(result.mathBlocks.length).toBeGreaterThan(0);
      expect(result.mathBlocks[0].mathpixLatex).toContain('Osmosis');
    });

    it('runs fresh GoogleVisionService.detectText when preprocessed dimensions differ from orientation dimensions', async () => {
      const dummyBase64 = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');
      jest.spyOn(GoogleVisionService, 'getImageMetadata').mockResolvedValue({ width: 900, height: 1200 });
      const detectTextSpy = jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({
        fullTextAnnotation: fakeFullTextAnnotation
      } as any);

      const result = await OCRService.processImage(
        dummyBase64,
        {
          pageIndex: 0,
          ocrStrategy: 'VISION_VERBATIM',
          precomputedVisionAnnotation: fakeFullTextAnnotation,
          precomputedVisionDimensions: { width: 1200, height: 1600 }
        },
        false
      );

      expect(detectTextSpy).toHaveBeenCalledTimes(1);
      expect(result.mathBlocks.length).toBeGreaterThan(0);
    });
  });

  describe('Universal BYOMS System Prompt Diet', () => {
    it('stays compact (< 12,000 chars) while preserving all 5 examiner gates and safety rules', () => {
      const prompt = UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT('Biology', {
        examBoard: 'CIE',
        qualification: 'IAL',
        subjectFamily: 'SCIENCE_DATA'
      });

      expect(prompt.length).toBeLessThan(12000);
      expect(prompt).toContain('WRONG-SCHEME OVERRIDE GUARDRAIL');
      expect(prompt).toContain('"smo":true');
      expect(prompt).toContain('GATE 1');
      expect(prompt).toContain('GATE 2');
      expect(prompt).toContain('GATE 3');
      expect(prompt).toContain('GATE 4');
      expect(prompt).toContain('GATE 5');
      expect(prompt).toContain('CONSISTENCY CAP (CRITICAL)');
      expect(prompt).toContain('subQuestionRubrics');
      expect(prompt).toContain('OMIT `upgradeRewrite`');
    });
  });
});
