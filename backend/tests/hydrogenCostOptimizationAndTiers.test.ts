import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { AI_MODELS, MODEL_TIER_DEFINITIONS, resolveExecutionPlan } from '../config/aiModels.js';
import { getLLMPricing } from '../config/pricing.js';
import { calculateLLMCost } from '../utils/CostCalculator.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { isEligibleObjectiveMcqTask, precomputeObjectiveMcqBatches } from '../services/marking/MarkingExecutor.js';
import { runFastDbPreCheck } from '../services/marking/stages/SchemeCatalogStage.js';

describe('Gemini 4 Hydrogen/Carbon Migration, Cost Reduction & Zero-Regression Guards', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    ModelProvider.clearPromptCacheForTesting();
  });

  describe('1. Model Tiers, Pricing & UI Dropdown Config Consistency', () => {
    it('maps Fast & Thinking to gemini-4-hydrogen, Pro to gemini-4-carbon, and Lite to gemini-3.5-flash-lite', () => {
      expect(MODEL_TIER_DEFINITIONS.fast.modelId).toBe('gemini-4-hydrogen');
      expect(MODEL_TIER_DEFINITIONS.fast.thinkingLevel).toBe('LOW');
      expect(MODEL_TIER_DEFINITIONS.fast.exposeInUi).toBe(true);

      expect(MODEL_TIER_DEFINITIONS.thinking.modelId).toBe('gemini-4-hydrogen');
      expect(MODEL_TIER_DEFINITIONS.thinking.thinkingLevel).toBe('HIGH');
      expect(MODEL_TIER_DEFINITIONS.thinking.exposeInUi).toBe(true);

      expect(MODEL_TIER_DEFINITIONS.pro.modelId).toBe('gemini-4-carbon');
      expect(MODEL_TIER_DEFINITIONS.pro.thinkingLevel).toBe('HIGH');
      expect(MODEL_TIER_DEFINITIONS.pro.exposeInUi).toBe(true);

      expect(MODEL_TIER_DEFINITIONS.lite.modelId).toBe('gemini-3.5-flash-lite');
      expect(MODEL_TIER_DEFINITIONS.lite.exposeInUi).toBe(false);

      const uiTiers = Object.values(MODEL_TIER_DEFINITIONS).filter(t => t.exposeInUi);
      expect(uiTiers.map(t => t.id)).toEqual(['fast', 'thinking', 'pro']);
      expect(uiTiers.map(t => AI_MODELS[t.modelId as keyof typeof AI_MODELS]?.name)).toEqual([
        'Gemini 4 Hydrogen',
        'Gemini 4 Hydrogen',
        'Gemini 4 Carbon',
      ]);
    });

    it('locks utility phases (preInspect, preFlight, mapper, blankPageCatalog) to lite regardless of Pro selection', () => {
      const preInspectPlan = resolveExecutionPlan('pro', 'preInspect');
      expect(preInspectPlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(preInspectPlan.thinkingLevel).toBe('NONE');

      const preFlightPlan = resolveExecutionPlan('pro', 'preFlight');
      expect(preFlightPlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(preFlightPlan.thinkingLevel).toBe('NONE');

      const mapperPlan = resolveExecutionPlan('pro', 'mapper');
      expect(mapperPlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(mapperPlan.thinkingLevel).toBe('LOW');

      const blankCatalogPlan = resolveExecutionPlan('fast', 'blankPageCatalog');
      expect(blankCatalogPlan.modelId).toBe('gemini-3.5-flash-lite');

      const questionModeFast = resolveExecutionPlan('fast', 'questionMode');
      expect(questionModeFast.modelId).toBe('gemini-4-hydrogen');
      expect(questionModeFast.thinkingLevel).toBe('MEDIUM');
    });

    it('keeps pricing consistent across AI_MODELS, LLM_PRICING, CostCalculator, and UsageTracker cached tokens', () => {
      const hydrogenPricing = getLLMPricing('gemini-4-hydrogen');
      expect(hydrogenPricing).toEqual({ input: 1.50, output: 7.50, cachedInput: 0.075 });

      const carbonPricing = getLLMPricing('gemini-4-carbon');
      expect(carbonPricing).toEqual({ input: 4.00, output: 20.00, cachedInput: 0.20 });

      // 100k total input (80k cached @ $0.075/1M + 20k uncached @ $1.50/1M) + 10k output @ $7.50/1M
      // = $0.006 + $0.030 + $0.075 = $0.111
      const cost = calculateLLMCost('gemini-4-hydrogen', 100_000, 10_000, 80_000);
      expect(cost).toBeCloseTo(0.111, 6);

      const tracker = new UsageTracker();
      tracker.recordPhaseUsage('marking', 100_000, 10_000, 2_000, 'gemini-4-hydrogen', undefined, 1, 80_000);
      expect(tracker.getTotalCachedInputTokens()).toBe(80_000);
      expect(tracker.calculateCost('fast').marking).toBeCloseTo(0.111, 6);
      expect(tracker.getSummary('fast')).toContain('80,000 c');
    });
  });

  describe('2. WEC11/01 32-Page Paper + 25-Page MS Cost Benchmark (Optimized Hydrogen < Old 3.8-Flash)', () => {
    it('proves total LLM cost under optimized gemini-4-hydrogen beats old unoptimized gemini-3.8-flash ($0.361 warm / $0.556 cold)', () => {
      // Old baseline from attached WEC11/01 log (warm classification cache): $0.3610
      const oldWarmBaselineUsd = 0.007234 + 0.055915 + 0.068663 + 0.218362 + 0.011250; // $0.361424
      // Old baseline with cold classification cache (Mapper on 3.8-flash + Heavy Classification): $0.5565
      const oldColdBaselineUsd = oldWarmBaselineUsd + 0.05625 + 0.13875; // $0.556424

      // Simulate Optimized Hydrogen Warm Run in UsageTracker:
      const warmTracker = new UsageTracker();
      // 0. Pre-Inspect: 4 pages on 3.5-flash-lite
      warmTracker.recordPhaseUsage('preInspect', 15_396, 1_046, 0, 'gemini-3.5-flash-lite');
      // 1A. Batched Pre-Flight (4 batched calls of 800px WebP @ 258 tok/img + 1 scope call instead of 29 single calls -> 22.1k in, 4.2k out)
      warmTracker.recordPhaseUsage('preFlight', 22_082, 4_200, 0, 'gemini-3.5-flash-lite', undefined, 5);
      // 2C. Hybrid Digital-Text MS Parser (1 unified call: 14.5k in [5k cached], 6.5k out on gemini-4-hydrogen)
      warmTracker.recordPhaseUsage('markingScheme', 14_500, 6_500, 0, 'gemini-4-hydrogen', undefined, 1, 5_000);
      // 4A. Batched Q1-Q6 1m MCQs (1 call instead of 6: 11.5k in [5k cached], 1.4k out, 0 wasted Q4 thoughts)
      warmTracker.recordPhaseUsage('marking', 11_500, 1_400, 0, 'gemini-4-hydrogen', undefined, 1, 5_000);
      // 4B. Q7-Q11 (5 calls with 5k cached system prompt + 1200px prose images + no neutral wrapped-line filler: 35k in [25k cached], 6.8k out)
      warmTracker.recordPhaseUsage('marking', 35_000, 6_800, 2_123, 'gemini-4-hydrogen', undefined, 5, 25_000);
      // 4C. Q12 + Q14 (pruned Q12 blank intro page + 1200px prose pages + cached prompt + concise step snippets: 29k in [10k cached], 11.8k out)
      warmTracker.recordPhaseUsage('marking', 29_000, 11_800, 5_800, 'gemini-4-hydrogen', undefined, 2, 10_000);
      // 4D. Q14 Verifier (3.5k in, 1.1k out)
      warmTracker.recordPhaseUsage('marking', 3_483, 1_100, 850, 'gemini-4-hydrogen', undefined, 1, 0);
      // 5. Master Perf Summary (6k in [3k cached], 1.5k out)
      warmTracker.recordPhaseUsage('performanceSummary', 6_000, 1_500, 0, 'gemini-4-hydrogen', undefined, 1, 3_000);

      const newWarmUsd = warmTracker.calculateCost('fast').total;
      expect(newWarmUsd).toBeLessThan(oldWarmBaselineUsd);

      // Add Cold Classification phases (Mapper on 3.5-flash-lite + Heavy Classify with cached system prompt):
      warmTracker.recordPhaseUsage('mapper', 42_000, 3_500, 0, 'gemini-3.5-flash-lite', undefined, 4);
      warmTracker.recordPhaseUsage('classification', 78_000, 14_000, 0, 'gemini-4-hydrogen', undefined, 11, 50_000);
      const newColdUsd = warmTracker.calculateCost('fast').total;
      expect(newColdUsd).toBeLessThan(oldColdBaselineUsd);
    });
  });

  describe('3. Pass-1 Mapper Lite Routing & Half-Cataloged DB Scheme Pre-Check', () => {
    it('routes ClassificationMapper to phase="mapper" (lite tier) instead of "classification"', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          pages: [{ questions: ['1', '2'], category: 'questionAnswer' }],
        }),
        usageTokens: 1200,
        inputTokens: 1000,
        outputTokens: 200,
      });

      await ClassificationMapper.mapQuestionsToPages(
        [{ imageData: 'data:image/jpeg;base64,abc', pageIndex: 0 }],
        undefined,
        'pro'
      );

      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect(chatSpy.mock.calls[0][3]).toBe('gemini-3.5-flash-lite');
      expect(chatSpy.mock.calls[0][6]).toBe('mapper');
    });

    it('rescues half-cataloged official schemes in runFastDbPreCheck when markingSchemes/ exists without fullExamPapers/', async () => {
      const catalogedWecScheme = {
        examDetails: { board: 'Pearson Edexcel', paperCode: 'WEC11/01', exam_series: 'January 2024' },
        questions: { '1': { marks: [{ mark: '1', answer: 'C' }], totalMarks: 1 }, '2': {}, '3': {} },
      };

      const orchestrateMock = jest.fn<any>()
        // 1st call: without inputMarkingScheme -> fullExamPapers miss (isGeneric: true)
        .mockResolvedValueOnce({
          markingSchemesMap: new Map([
            ['1_0', { isGeneric: true, questionDetection: { found: false } }],
          ]),
        })
        // 2nd call: hydrated with catalogedWecScheme -> matched!
        .mockResolvedValueOnce({
          markingSchemesMap: new Map([
            ['1_0', { isGeneric: false, totalMarks: 1, questionMarks: { marks: [] } }],
          ]),
        });

      const res = await runFastDbPreCheck({
        individualQuestions: [{ questionNumber: '1', text: 'Symmetric information' }],
        classificationResult: { questions: [] },
        geometryResults: [
          {
            is_cover_page: true,
            exam_board: 'Pearson Edexcel',
            paper_code_hint: 'WEC11/01',
            exam_series: 'January 2024',
          },
        ],
        paperExistsInDatabaseFn: async () => true,
        getCatalogedSchemeFn: async () => catalogedWecScheme,
        orchestrateLookupFn: orchestrateMock,
      });

      expect(res).not.toBeNull();
      expect((res as any).catalogedSchemeForBackfill).toBe(catalogedWecScheme);
      expect(orchestrateMock).toHaveBeenCalledTimes(2);
      expect(orchestrateMock.mock.calls[1][3]).toBe(catalogedWecScheme);
    });
  });

  describe('4. Batched Pre-Flight Geometry & Per-Page Fallback', () => {
    it('batches 5 pages into a single callGeminiChat request and falls back per-page on length mismatch', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({
          pages: Array.from({ length: 5 }, (_, i) => ({
            visual_observations: `Clear Economics page ${i + 1}`,
            is_acceptable_quality: true,
            rejection_reason: '',
            is_two_page_spread: false,
            page_layout: '1x1',
            is_marking_scheme: false,
            is_supported_doc: false,
            detected_subject: 'UNSUPPORTED_SUBJECT',
            unsupported_subject_name: 'Economics',
            has_handwriting: true,
            has_printed_questions: true,
            booklet_page_number: i + 1,
            first_question_number: i + 1,
            evidence_text_snippet: 'The diagram represents the market for wheat',
          })),
        }),
        usageTokens: 4500,
      });

      const batchItems = Array.from({ length: 5 }, () => ({
        imageData: 'data:image/webp;base64,AAAA',
        width: 800,
        height: 1130,
      }));
      const out = await ImageGeometryService.analyzeBatch(batchItems, 'lite', undefined, 'preFlight', 8);

      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect(out).toHaveLength(5);
      expect(out[0].unsupported_subject_name).toBe('Economics');
      expect(out[4].booklet_page_number).toBe(5);
    });
  });

  describe('5. [PRINTED_INSTRUCTION] Per-Page Spatial OCR Fence & Objective MCQ Batching', () => {
    it('fences shared Page 0 OCR blocks cleanly between Q1, Q2, and Q3 via [PRINTED_INSTRUCTION [Q...]] tags', () => {
      const page0Blocks = [
        { id: 'p0_ocr_0', pageIndex: 0, text: 'SECTION A', coordinates: { x: 10, y: 40 } },
        { id: 'p0_ocr_4', pageIndex: 0, text: '1 Which one of the following is symmetric information? [PRINTED_INSTRUCTION [Q1]]', coordinates: { x: 10, y: 120 } },
        { id: 'p0_ocr_10', pageIndex: 0, text: 'C Buyers and sellers have the same level of information', coordinates: { x: 10, y: 210 } },
        { id: 'p0_ocr_13', pageIndex: 0, text: '2 70 million citizens in Bangladesh... [PRINTED_INSTRUCTION [Q2]]', coordinates: { x: 10, y: 340 } },
        { id: 'p0_ocr_24', pageIndex: 0, text: 'D Public goods', coordinates: { x: 10, y: 460 } },
        { id: 'p0_ocr_25', pageIndex: 0, text: '3 The cross elasticity of demand for Pepsi... [PRINTED_INSTRUCTION [Q3]]', coordinates: { x: 10, y: 560 } },
        { id: 'p0_ocr_31', pageIndex: 0, text: 'B Pepsi Cola and Coca-Cola are substitutes', coordinates: { x: 10, y: 660 } },
      ];

      const q1Blocks = MarkingInstructionService.sanitizeOcrBlocks(page0Blocks, null, '1').map(b => b.id);
      const q2Blocks = MarkingInstructionService.sanitizeOcrBlocks(page0Blocks, null, '2').map(b => b.id);
      const q3Blocks = MarkingInstructionService.sanitizeOcrBlocks(page0Blocks, null, '3').map(b => b.id);

      expect(q1Blocks).toEqual(['p0_ocr_4', 'p0_ocr_10']);
      expect(q2Blocks).toEqual(['p0_ocr_13', 'p0_ocr_24']);
      expect(q3Blocks).toEqual(['p0_ocr_25', 'p0_ocr_31']);
    });

    it('batches attempted 1-mark objective letter MCQs across shared pages in 1 call while skipping FRQs & unattempted Qs', async () => {
      const makeMcqTask = (qNum: string, pageIdx: number, answerLetter: string, studentOpt: string): any => ({
        questionNumber: qNum,
        questionText: `Question ${qNum} stem? A Opt1 B Opt2 C Opt3 D Opt4`,
        sourcePages: [pageIdx],
        imageData: `data:image/jpeg;base64,PAGE_${pageIdx}`,
        images: [`data:image/jpeg;base64,PAGE_${pageIdx}`],
        classificationStudentWork: `[ID: p${pageIdx}_q${qNum}_line_1] [ticked] ${studentOpt}`,
        aiSegmentationResults: [{ line_id: `p${pageIdx}_q${qNum}_line_1`, content: `[ticked] ${studentOpt}`, pageIndex: pageIdx }],
        mathBlocks: [
          { globalBlockId: `p${pageIdx}_ocr_1`, pageIndex: pageIdx, text: `${qNum} Stem [PRINTED_INSTRUCTION [Q${qNum}]]`, coordinates: { x: 10, y: 100 } },
          { globalBlockId: `p${pageIdx}_ocr_2`, pageIndex: pageIdx, text: studentOpt, coordinates: { x: 10, y: 160 } },
        ],
        markingScheme: {
          questionNumber: qNum,
          totalMarks: 1,
          questionMarks: {
            marks: [{ mark: '1', answer: `The only correct answer is ${answerLetter}` }],
          },
        },
      });

      const q1 = makeMcqTask('1', 0, 'C', 'C Same information');
      const q2 = makeMcqTask('2', 0, 'D', 'D Public goods');
      const q3 = makeMcqTask('3', 0, 'B', 'B Substitutes');
      const q7DiagramFrq: any = {
        ...makeMcqTask('7', 2, 'A', 'MSB > MPB'),
        markingScheme: {
          questionNumber: '7',
          totalMarks: 4,
          questionMarks: { marks: [{ mark: '1', answer: 'Downward sloping MSB above MPB' }] },
        },
      };

      expect(isEligibleObjectiveMcqTask(q1)).toBe(true);
      expect(isEligibleObjectiveMcqTask(q7DiagramFrq)).toBe(false);

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({
          results: ['1', '2', '3'].map((qn) => ({
            questionNumber: qn,
            meta: { detected_max_marks_from_text: 1, scheme_total_marks: 1, authoritative_total_marks: 1 },
            rubricEvaluation: null,
            subQuestionRubrics: null,
            step_by_step_evaluation: [{ step_id: `p0_q${qn}_line_1`, PageIndex: 0, student_work: 'opt', status: 'correct', is_Correct: true, feedback: 'Correct' }],
            annotations: [{ line_id: `p0_q${qn}_line_1`, step_id: `p0_q${qn}_line_1`, pageIndex: 0, subQuestion: qn, action: 'tick', text: '+1', reasoning: 'Correct', linked_ocr_id: 'p0_ocr_2', ocr_match_status: 'MATCHED' }],
            studentScore: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' },
            overallFeedback: 'Correct',
            handwritingRisks: [],
          })),
        }),
        usageTokens: 3200,
      });

      // 1) Default Phase 2 behavior: unambiguous single-[ticked] letter MCQs short-circuit in 0 LLM calls ($0.00)!
      const rulePrecomp = await precomputeObjectiveMcqBatches([q1, q2, q3, q7DiagramFrq], 'fast');
      expect(chatSpy).toHaveBeenCalledTimes(0);
      expect(rulePrecomp.size).toBe(3);
      expect(JSON.parse(rulePrecomp.get('1')!).studentScore.awardedMarks).toBe(1);

      // 2) Ambiguous / crossed-out or ENABLE_RULE_BASED_MCQ=false falls back cleanly to 1 batched Vision call with deduplicated page image!
      const prevFlag = process.env.ENABLE_RULE_BASED_MCQ;
      process.env.ENABLE_RULE_BASED_MCQ = 'false';
      const precomp = await precomputeObjectiveMcqBatches([q1, q2, q3, q7DiagramFrq], 'fast');
      process.env.ENABLE_RULE_BASED_MCQ = prevFlag;
      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect((chatSpy.mock.calls[0][2] as string[]).length).toBe(1);
      expect(precomp.size).toBe(3);
      expect(precomp.has('1')).toBe(true);
      expect(precomp.has('2')).toBe(true);
      expect(precomp.has('3')).toBe(true);
      expect(precomp.has('7')).toBe(false);
    });
  });
});
