import { jest } from '@jest/globals';
import { resolveExecutionPlan } from '../config/aiModels.js';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import {
  combineQuestionAndPart as combineCanonical,
  mergeSubPartLabels,
} from '../domain/curriculum/CanonicalQuestionId.js';
import {
  combineQuestionAndPart as combineTextUtil,
  mergeSubPartLabels as mergeTextUtil,
} from '../utils/TextNormalizationUtils.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import { detectCanonicalQualification, cleanSubjectAndQualification } from '../services/marking/MarkingHelpers.js';
import { resolvePaperIdentity } from '../domain/curriculum/PaperIdentity.js';

describe('Helium Mapper, Compact Wire JSON, Worldwide Numbering & Guard Verification', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.DISABLE_SMALL_UPLOAD_MAPPER_SKIP;
  });

  describe('1. Helium Vision Mapper Routing & Compact Wire JSON Parsing', () => {
    it('routes Vision Mapper to gemini-helium @ MINIMAL and preserves explicit lite override', () => {
      const defaultPlan = resolveExecutionPlan('fast', 'mapper');
      expect(defaultPlan.modelId).toBe('gemini-helium');
      expect(defaultPlan.thinkingLevel).toBe('MINIMAL');

      const proPlan = resolveExecutionPlan('pro', 'mapper');
      expect(proPlan.modelId).toBe('gemini-helium');
      expect(proPlan.thinkingLevel).toBe('MINIMAL');

      const litePlan = resolveExecutionPlan('lite', 'mapper');
      expect(litePlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(litePlan.thinkingLevel).toBe('LOW');
    });

    it('parses compact wire JSON (p/c/q/tuple/qn/sq/pk/sp/sa/np) including trailing-comma repair', async () => {
      const rawWire = `\`\`\`json
{"p":[
  {"c":"fp","q":[]},
  {"c":"qa","q":["1",["4",["bi","bii"]],{"qn":"2","sq":["a"],"pk":"4","sp":"2025-OctNov-P1",}]},
  {"c":"qo","q":[]},
  {"c":"qa","q":[],"sa":true,"np":true},
  {"c":"m","q":[]}
]}\`\`\``;

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: rawWire,
        usageTokens: 500,
        inputTokens: 400,
        outputTokens: 100,
      });

      const images = [0, 1, 2, 3, 4].map(pageIndex => ({
        imageData: 'data:image/jpeg;base64,abc',
        pageIndex,
      }));
      const mapped = await ClassificationMapper.mapQuestionsToPages(images, undefined, 'fast');

      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect(chatSpy.mock.calls[0][3]).toBe('gemini-helium');
      expect(chatSpy.mock.calls[0][6]).toBe('mapper');
      expect(chatSpy.mock.calls[0][7]).toBe('MINIMAL');

      expect(mapped).toHaveLength(5);
      expect(mapped[0].category).toBe('frontPage');
      expect(mapped[0].flatQuestions).toEqual([]);

      expect(mapped[1].category).toBe('questionAnswer');
      expect(mapped[1].questions).toEqual([
        { questionNumber: '1' },
        { questionNumber: '4', subQuestions: ['bi', 'bii'] },
        { questionNumber: '2', subQuestions: ['a'], packQuestionNumber: '4', sourcePaperId: '2025-OctNov-P1' },
      ]);
      expect(mapped[1].flatQuestions).toEqual(['1', '4bi', '4bii', '2a']);

      // Empty questionOnly normalizes to metadata
      expect(mapped[2].category).toBe('metadata');

      // Standalone + startsNewPaper flags preserved
      expect(mapped[3].category).toBe('questionAnswer');
      expect(mapped[3].isStandaloneNewAnswer).toBe(true);
      expect(mapped[3].startsNewPaper).toBe(true);

      expect(mapped[4].category).toBe('metadata');
    });

    it('still parses legacy verbose JSON (pages/category/questions)', async () => {
      jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          pages: [
            {
              category: 'questionAnswer',
              questions: [{ questionNumber: '3', subQuestions: ['b', 'c'] }],
              isStandaloneNewAnswer: false,
            },
          ],
        }),
        usageTokens: 300,
        inputTokens: 250,
        outputTokens: 50,
      });

      const mapped = await ClassificationMapper.mapQuestionsToPages(
        [{ imageData: 'data:image/jpeg;base64,abc', pageIndex: 0 }],
        undefined,
        'fast'
      );
      expect(mapped).toHaveLength(1);
      expect(mapped[0].category).toBe('questionAnswer');
      expect(mapped[0].flatQuestions).toEqual(['3b', '3c']);
    });
  });

  describe('2. Small-Upload Mapper Skip (<= 5 pages vs > 5 pages)', () => {
    it('skips Pass-1 Mapper when uploading <= 5 pages and classifies directly in 1 batch', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          pages: [0, 1, 2].map(i => ({
            c: 'questionAnswer',
            qs: [{ qn: String(i + 1), t: `Question ${i + 1} (2)`, w: [['ans', 10, 20, 30, 5]] }],
          })),
        }),
        usageTokens: 600,
        inputTokens: 500,
        outputTokens: 100,
      });

      const images = [0, 1, 2].map(pageIndex => ({
        imageData: 'data:image/jpeg;base64,abc',
        pageIndex,
      }));
      const res = await ClassificationService.classifyMultipleImages(
        images,
        'fast',
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined
      );

      expect(res).toHaveLength(3);
      const phases = chatSpy.mock.calls.map(c => c[6]);
      expect(phases).not.toContain('mapper');
      expect(phases).toEqual(['classification']);
    });

    it('runs Pass-1 Mapper when uploading > 5 pages', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys, _usr, _imgs, _model, _json, _trk, phase) => {
        if (phase === 'mapper') {
          return {
            content: JSON.stringify({
              p: [0, 1, 2, 3, 4, 5].map(i => ({ c: 'qa', q: [String(i + 1)] })),
            }),
            usageTokens: 400,
            inputTokens: 350,
            outputTokens: 50,
          };
        }
        return {
          content: JSON.stringify({
            pages: (_imgs as string[]).map((_img, idx) => ({
              c: 'questionAnswer',
              qs: [{ qn: String(idx + 1), t: `Q${idx + 1} (2)`, w: [['ok', 10, 20, 30, 5]] }],
            })),
          }),
          usageTokens: 500,
          inputTokens: 400,
          outputTokens: 100,
        };
      });

      const images = [0, 1, 2, 3, 4, 5].map(pageIndex => ({
        imageData: 'data:image/jpeg;base64,abc',
        pageIndex,
      }));
      await ClassificationService.classifyMultipleImages(images, 'fast');

      const phases = chatSpy.mock.calls.map(c => c[6]);
      expect(phases).toContain('mapper');
      expect(phases).toContain('classification');
    });
  });

  describe('3. Worldwide Path Normalizer & 2-Level Flattening', () => {
    it('deduplicates single-letter + same-letter Roman without breaking decimal or Roman-only cases', () => {
      for (const combine of [combineCanonical, combineTextUtil]) {
        expect(combine('4a', 'ai')).toBe('4ai');
        expect(combine('4b', 'bii')).toBe('4bii');
        expect(combine('4a', 'i')).toBe('4ai');
        expect(combine('4', 'ai')).toBe('4ai');
        expect(combine('1', '1')).toBe('1.1');
        expect(combine('4i', 'ii')).toBe('4iii');
      }

      for (const merge of [mergeSubPartLabels, mergeTextUtil]) {
        expect(merge('a', 'ai')).toBe('ai');
        expect(merge('b', 'bii')).toBe('bii');
        expect(merge('a', 'i')).toBe('ai');
        expect(merge('1', '2')).toBe('1.2');
        expect(merge('(1)', '(1)①')).toBe('(1)①');
        expect(merge('ai', 'ai1')).toBe('ai1');
      }
    });

    it('flattens 2-level nested subQuestions at ClassificationService.parseQuestionsFromResponse while preserving parent intro nodes', () => {
      const parsed = (ClassificationService as any).parseQuestionsFromResponse({
        questions: [
          {
            qn: '4',
            t: 'The diagram shows a cell membrane.',
            sq: [
              {
                pt: 'a',
                t: 'Answer the following about phospholipids:',
                sq: [
                  { pt: 'ai', t: 'Define hydrophilic (1)', w: [['water loving', 10, 20, 30, 4]] },
                  { pt: 'ii', t: 'State the arrangement (2)', w: [['bilayer', 10, 30, 30, 4]] },
                ],
              },
              {
                pt: 'b',
                sq: [
                  { pt: 'bi', t: 'Name channel protein (1)', w: [['carrier', 10, 40, 30, 4]] },
                ],
              },
            ],
          },
        ],
      });

      expect(parsed).toHaveLength(1);
      const subs = parsed[0].subQuestions;
      expect(subs.map((s: any) => s.part)).toEqual(['a', 'ai', 'aii', 'bi']);
      expect(subs[0].text).toBe('Answer the following about phospholipids:');
      expect(subs[0].subQuestions).toBeUndefined();
      expect(subs[1].subQuestions).toBeUndefined();
      expect(subs[2].subQuestions).toBeUndefined();
      expect(subs[3].subQuestions).toBeUndefined();
    });
  });

  describe('4. Zeyad Mock 4 (1).pdf Replay & LLM Tie-Breaker Guard', () => {
    it('passes synchronous assertSinglePaperClassification on Zeyad Mock 4 Q4 (p.6-10) + Q6 (p.15-17) replay', () => {
      const replay = [
        // Q4 p.6: 4(a) intro + nested 4(a)(i)
        {
          pageIndex: 5,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '4',
                text: 'Investigating enzyme activity in liver tissue extracts.',
                subQuestions: [
                  {
                    part: 'a',
                    text: 'Students measured oxygen bubbles produced by catalase.',
                    subQuestions: [
                      {
                        part: 'ai',
                        text: 'Describe the trend in reaction rate shown on the graph (2)',
                        studentWorkLines: [{ text: 'Rate increases then plateaus' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        // Q4 p.7: nested 4(a)(ii) only (previously triggered false opening stem conflict)
        {
          pageIndex: 6,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '4',
                subQuestions: [
                  {
                    part: 'a',
                    subQuestions: [
                      {
                        part: 'ii',
                        text: 'Calculate the percentage increase in volume between 20 and 60 seconds (3)',
                        studentWorkLines: [{ text: '45%' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        // Q4 p.8: 4(b)
        {
          pageIndex: 7,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '4',
                subQuestions: [
                  {
                    part: 'b',
                    text: 'The experiment was repeated at a lower temperature.',
                    studentWorkLines: [],
                  },
                ],
              },
            ],
          },
        },
        // Q4 p.9: bare (i) continuation under 4(b) (previously triggered false opening reset)
        {
          pageIndex: 8,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '4',
                subQuestions: [
                  {
                    part: 'i',
                    text: 'Explain why fewer collisions occurred at lower temperature (2)',
                    studentWorkLines: [{ text: 'Less kinetic energy' }],
                  },
                ],
              },
            ],
          },
        },
        // Q6 p.15: bare stimulus table (parts = [])
        {
          pageIndex: 14,
          result: {
            category: 'questionOnly',
            questions: [
              {
                questionNumber: '6',
                text: 'Table shows the concentrations of glucose, sodium ions and water in three solutions.',
                studentWorkLines: [],
              },
            ],
          },
        },
        // Q6 p.16: 6(a) with different wording than stimulus table
        {
          pageIndex: 15,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '6',
                subQuestions: [
                  {
                    part: 'a',
                    text: 'Suggest how osmosis causes mass change in potato cylinders immersed overnight (4)',
                    studentWorkLines: [{ text: 'Water enters down water potential gradient' }],
                  },
                ],
              },
            ],
          },
        },
      ];

      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(replay, {
          isPdf: true,
          pageCount: 26,
          fileName: 'Zeyad Mock 4 (1).pdf',
          hasUploadedMarkingScheme: true,
        })
      ).not.toThrow();
    });

    it('clears borderline false positives via mocked flash-lite tie-breaker and rejects real topic packs with shouldAlertAdmin=false', async () => {
      const conflictingTopicPack = [
        {
          pageIndex: 0,
          result: {
            questions: [
              { questionNumber: '2', subQuestions: [{ part: 'a', text: 'Calculate the molar mass of calcium carbonate crystals (3)' }] },
            ],
          },
        },
        {
          pageIndex: 1,
          result: {
            questions: [
              { questionNumber: '2', subQuestions: [{ part: 'a', text: 'Explain photosynthesis limiting factors inside greenhouse leaves (4)' }] },
            ],
          },
        },
      ];

      // 1) Tie-breaker says single exam paper (false) -> clears error
      const textSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({ isDuplicatePackOrMultiPaper: false, reason: 'Same exam paper numbering quirk' }),
        usageTokens: 120,
        inputTokens: 100,
        outputTokens: 20,
      });

      await expect(
        PaperSplitterService.verifySinglePaperClassification(conflictingTopicPack, {
          isPdf: true,
          pageCount: 2,
          fileName: 'EdgeCase.pdf',
        })
      ).resolves.toBeUndefined();
      expect(textSpy).toHaveBeenCalledTimes(1);

      // 2) Tie-breaker confirms topic pack (true) -> throws UserFacingError with shouldAlertAdmin: false
      textSpy.mockResolvedValueOnce({
        content: JSON.stringify({ isDuplicatePackOrMultiPaper: true, reason: 'Two unrelated subjects both labeled Q2(a)' }),
        usageTokens: 120,
        inputTokens: 100,
        outputTokens: 20,
      });

      let caught: any;
      try {
        await PaperSplitterService.verifySinglePaperClassification(conflictingTopicPack, {
          isPdf: true,
          pageCount: 2,
          fileName: 'TopicPack.pdf',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(UserFacingError);
      expect(caught.code).toBe('COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED');
      expect(caught.shouldAlertAdmin).toBe(false);
    });
  });

  describe('5. Qualification & Subject Standardization (International AS -> IAL)', () => {
    it('standardizes International AS / IAS / International Advanced Subsidiary and W/9xxx codes to IAL', () => {
      expect(detectCanonicalQualification({ rawQual: 'International AS', board: 'Pearson Edexcel', paperCode: 'WBI11/01' })).toBe('IAL');
      expect(detectCanonicalQualification({ rawQual: 'International Advanced Subsidiary', board: 'Pearson Edexcel', paperCode: 'WBI11/01' })).toBe('IAL');
      expect(detectCanonicalQualification({ rawQual: 'IAS', board: 'Pearson Edexcel', paperCode: 'WMA14/01' })).toBe('IAL');
      expect(detectCanonicalQualification({ rawQual: 'International AS', board: 'CIE', paperCode: '9701/22' })).toBe('IAL');
      expect(detectCanonicalQualification({ rawQual: 'AS Level', board: 'CIE', paperCode: '9701/22' })).toBe('IAL');
      expect(detectCanonicalQualification({ rawQual: 'International AS' })).toBe('IAL');
    });

    it('canonicalizes subject and qualification for known official paper codes in cleanSubjectAndQualification and resolvePaperIdentity', () => {
      expect(
        cleanSubjectAndQualification('Pure Mathematics P4', 'International AS', {
          board: 'Pearson Edexcel',
          paperCode: 'WMA14/01',
        })
      ).toEqual({ subject: 'Mathematics', qualification: 'IAL' });

      const wbi = resolvePaperIdentity({
        board: 'Pearson Edexcel',
        paperCodeHints: ['WBI11/01'],
        subject: 'Biology',
        qualification: 'International AS',
      });
      expect(wbi.qualification).toBe('IAL');
      expect(wbi.subject).toBe('Biology');

      const wma = resolvePaperIdentity({
        board: 'Pearson Edexcel',
        paperCodeHints: ['WMA14/01'],
        subject: 'Pure Mathematics P4',
        qualification: 'International AS',
      });
      expect(wma.qualification).toBe('IAL');
      expect(wma.subject).toBe('Mathematics');
    });
  });
});
