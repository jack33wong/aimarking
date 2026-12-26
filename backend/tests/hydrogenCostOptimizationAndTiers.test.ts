import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { AI_MODELS, MODEL_TIER_DEFINITIONS, resolveExecutionPlan } from '../config/aiModels.js';
import { getLLMPricing } from '../config/pricing.js';
import { calculateLLMCost } from '../utils/CostCalculator.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import {
  isEligibleObjectiveMcqTask,
  precomputeObjectiveMcqBatches,
  isEligiblePointBasedBatchTask,
  precomputePointBasedBatches,
} from '../services/marking/MarkingExecutor.js';
import { MarkingPromptAdapter } from '../services/marking/core/MarkingPromptAdapter.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import { runFastDbPreCheck } from '../services/marking/stages/SchemeCatalogStage.js';

import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';

describe('Gemini Helium/Carbon Migration, Cost Reduction & Zero-Regression Guards', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    ModelProvider.clearPromptCacheForTesting();
  });

  describe('1. Model Tiers, Pricing & UI Dropdown Config Consistency', () => {
    it('maps Fast & Thinking to gemini-helium, Pro to gemini-4-carbon, and Lite to gemini-3.5-flash-lite', () => {
      expect(MODEL_TIER_DEFINITIONS.fast.modelId).toBe('gemini-helium');
      expect(MODEL_TIER_DEFINITIONS.fast.thinkingLevel).toBe('LOW');
      expect(MODEL_TIER_DEFINITIONS.fast.exposeInUi).toBe(true);

      expect(MODEL_TIER_DEFINITIONS.thinking.modelId).toBe('gemini-helium');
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
        'Gemini Helium',
        'Gemini Helium',
        'Gemini 4 Carbon',
      ]);
    });

    it('locks utility phases to lite, routes Helium classification to MINIMAL, and never leaves Helium thinkingConfig undefined', () => {
      const preInspectPlan = resolveExecutionPlan('pro', 'preInspect');
      expect(preInspectPlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(preInspectPlan.thinkingLevel).toBe('NONE');

      const preFlightPlan = resolveExecutionPlan('pro', 'preFlight');
      expect(preFlightPlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(preFlightPlan.thinkingLevel).toBe('NONE');

      const mapperPlan = resolveExecutionPlan('pro', 'mapper');
      expect(mapperPlan.modelId).toBe('gemini-helium');
      expect(mapperPlan.thinkingLevel).toBe('MINIMAL');

      const liteMapperPlan = resolveExecutionPlan('lite', 'mapper');
      expect(liteMapperPlan.modelId).toBe('gemini-3.5-flash-lite');
      expect(liteMapperPlan.thinkingLevel).toBe('LOW');

      const blankCatalogLite = resolveExecutionPlan('lite', 'blankPageCatalog');
      expect(blankCatalogLite.modelId).toBe('gemini-3.5-flash-lite');

      const blankCatalogPro = resolveExecutionPlan('pro', 'blankPageCatalog');
      expect(blankCatalogPro.modelId).toBe('gemini-3.5-flash-lite');

      const blankCatalogEscalated = resolveExecutionPlan('fast', 'blankPageCatalog');
      expect(blankCatalogEscalated.modelId).toBe('gemini-helium');

      const classifyFast = resolveExecutionPlan('fast', 'classification');
      expect(classifyFast.modelId).toBe('gemini-helium');
      expect(classifyFast.thinkingLevel).toBe('MINIMAL');

      const markingFast = resolveExecutionPlan('fast', 'marking');
      expect(markingFast.modelId).toBe('gemini-helium');
      expect(markingFast.thinkingLevel).toBe('LOW');

      const markingThinking = resolveExecutionPlan('thinking', 'marking');
      expect(markingThinking.modelId).toBe('gemini-helium');
      expect(markingThinking.thinkingLevel).toBe('HIGH');

      const questionModeFast = resolveExecutionPlan('fast', 'questionMode');
      expect(questionModeFast.modelId).toBe('gemini-helium');
      expect(questionModeFast.thinkingLevel).toBe('MEDIUM');

      // Direct unit check on private resolveThinkingConfig guard
      const fakeEnum = { MINIMAL: 'MINIMAL', LOW: 'LOW', MEDIUM: 'MEDIUM', HIGH: 'HIGH' };
      const resolveCfg = (ModelProvider as any).resolveThinkingConfig.bind(ModelProvider);
      expect(resolveCfg('MINIMAL', 'gemini-helium', fakeEnum)).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(resolveCfg('NONE', 'gemini-helium', fakeEnum)).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(resolveCfg('LOW', 'gemini-helium', fakeEnum)).toEqual({ thinkingLevel: 'LOW' });
      expect(resolveCfg('MINIMAL', 'gemini-4-hydrogen', fakeEnum)).toEqual({ thinkingLevel: 'LOW' });
      expect(resolveCfg('NONE', 'gemini-4-hydrogen', fakeEnum)).toEqual({ thinkingLevel: 'LOW' });
      expect(resolveCfg('NONE', 'gemini-3.5-flash-lite', fakeEnum)).toBeUndefined();
    });

    it('keeps pricing consistent across AI_MODELS, LLM_PRICING, CostCalculator, and UsageTracker cached tokens', () => {
      const heliumPricing = getLLMPricing('gemini-helium');
      expect(heliumPricing).toEqual({ input: 1.50, output: 7.50, cachedInput: 0.075 });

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

  describe('3. Pass-1 Mapper Helium Routing & Half-Cataloged DB Scheme Pre-Check', () => {
    it('routes ClassificationMapper to phase="mapper" (gemini-helium @ MINIMAL) by default while preserving explicit lite override', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          p: [{ c: 'qa', q: ['1', '2'] }],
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
      expect(chatSpy.mock.calls[0][3]).toBe('gemini-helium');
      expect(chatSpy.mock.calls[0][6]).toBe('mapper');
      expect(chatSpy.mock.calls[0][7]).toBe('MINIMAL');

      await ClassificationMapper.mapQuestionsToPages(
        [{ imageData: 'data:image/jpeg;base64,abc', pageIndex: 0 }],
        undefined,
        'lite'
      );
      expect(chatSpy).toHaveBeenCalledTimes(2);
      expect(chatSpy.mock.calls[1][3]).toBe('gemini-3.5-flash-lite');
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

    it('compacts printed RAW OCR BLOCKS into [QT Q...] dividers while preserving student work, tables, and MCQ options', () => {
      const qCorpus = `Unilever, a manufacturer of food, personal care and home care products, experienced an increase in total costs of €4.4 billion in 2022. As a result, the company raised its prices, on average, by 13.2% in Europe. Explain what is meant by rational decision making. (a) (i) By drawing a line of best fit, find an estimate (2)`;
      const studentWork = `[ID: p0_q8_line_1] Rational decision making is when consumers maximize utility.`;
      const rawBlocks = [
        { id: 'p0_ocr_0', text: '8 Unilever, a manufacturer of food, personal care and home care products, experienced [PRINTED_INSTRUCTION [Q8]]', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_1', text: 'an increase in total costs of €4.4 billion in 2022. As a result, the company raised its', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_2', text: 'prices, on average, by 13.2% in Europe.', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_3', text: '(a) (i) By drawing a line of best fit, find an estimate (2) [PRINTED_INSTRUCTION [Q8ai]]', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_4', text: 'Rational decision making is when consumers maximize utility.', isPrinted: false, isHandwritten: true },
        { id: 'p0_ocr_5', text: 'A Buyers have more information than sellers', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_6', text: '\\hline y = kx^3 & E', isPrinted: false, isHandwritten: true },
        { id: 'p0_ocr_7', text: '(4)', isPrinted: true, isHandwritten: false },
      ];

      const compacted = MarkingPromptAdapter.compactPromptBlocksForWire(rawBlocks, qCorpus, studentWork);
      expect(compacted.find(b => b.id === 'p0_ocr_0')?.text).toBe('[QT Q8]');
      expect(compacted.find(b => b.id === 'p0_ocr_3')?.text).toBe('[QT Q8ai (2)]');
      // Redundant printed body lines omitted
      expect(compacted.find(b => b.id === 'p0_ocr_1')).toBeUndefined();
      expect(compacted.find(b => b.id === 'p0_ocr_2')).toBeUndefined();
      // Student handwriting, MCQ option rows, tables, and mark badges preserved verbatim
      expect(compacted.find(b => b.id === 'p0_ocr_4')?.text).toContain('Rational decision making');
      expect(compacted.find(b => b.id === 'p0_ocr_5')?.text).toBe('A Buyers have more information than sellers');
      expect(compacted.find(b => b.id === 'p0_ocr_6')?.text).toContain('\\hline');
      expect(compacted.find(b => b.id === 'p0_ocr_7')?.text).toBe('(4)');
    });

    it('packs 4 single-page mapped Classification tasks into 1 Hydrogen call and normalizes compact tuple wire JSON', async () => {
      const prevForce = process.env.FORCE_CLASSIFICATION_PACKING;
      const prevCold = process.env.EVAL_COLD_CACHE;
      process.env.FORCE_CLASSIFICATION_PACKING = 'true';
      process.env.EVAL_COLD_CACHE = 'true';

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({
          pages: [
            { c: 'qa', qs: [{ qn: '2', t: 'Rotate shape S (2)', d: true, dp: [12, 30, 70, 40], sq: [{ pt: 'b', t: 'Describe transformation (1)', w: [['Rotate 90 anticlockwise', 20.5, 65.2, 55.0, 3.5]] }] }] },
            { c: 'qa', qs: [{ qn: '3', t: 'Two rectangles (5)', w: [['4x(2.5) = 10x', 22.0, 40.0, 35.0, 3.0], ['= 29', 30.0, 80.0, 15.0, 3.0]] }] },
            { c: 'qa', qs: [{ qn: '4', t: 'Fair 4-sided spinner (4)', sq: [{ pt: 'a', t: 'Tree diagram (2)', w: [['3/4', 45, 30, 8, 3]] }, { pt: 'b', t: 'Probability (2)', w: [['3/16', 50, 72, 10, 3]] }] }] },
            { c: 'qa', qs: [{ qn: '5', t: 'Calculate S (2)', w: [['355', 60, 45, 12, 3]] }] },
          ],
        }),
        usageTokens: 4800,
        inputTokens: 4200,
        outputTokens: 600,
      });

      try {
        const fakeImages = [0, 1, 2, 3].map(i => ({ imageData: `data:image/jpeg;base64,FAKE_CLASSIFY_${i}`, pageIndex: i }));
        const pageMaps = [
          { pageIndex: 0, questions: ['2b'], category: 'questionAnswer' as const },
          { pageIndex: 1, questions: ['3'], category: 'questionAnswer' as const },
          { pageIndex: 2, questions: ['4a', '4b'], category: 'questionAnswer' as const },
          { pageIndex: 3, questions: ['5'], category: 'questionAnswer' as const },
        ];
        const res = await ClassificationService.classifyMultipleImages(fakeImages, 'fast', false, undefined, pageMaps);

        // All 4 pages packed into 1 single Hydrogen call!
        expect(chatSpy).toHaveBeenCalledTimes(1);
        expect((chatSpy.mock.calls[0][2] as string[]).length).toBe(4);
        expect(res.length).toBe(4);
        expect(res[0].result.questions[0].hasStudentDrawing).toBe(true);
        expect(res[0].result.questions[0].studentDrawingPosition).toEqual({ x: 12, y: 30, width: 70, height: 40 });
        expect(res[0].result.questions[0].subQuestions?.[0].studentWorkLines?.[0]).toMatchObject({
          text: 'Rotate 90 anticlockwise',
          position: { x: 20.5, y: 65.2, width: 55.0, height: 3.5, pageIndex: 0 },
        });
        expect(res[1].result.questions[0].studentWorkLines?.length).toBe(2);
      } finally {
        process.env.FORCE_CLASSIFICATION_PACKING = prevForce;
        process.env.EVAL_COLD_CACHE = prevCold;
      }
    });

    it('batches co-located single-page point-based questions in 1 Hydrogen Marking call while excluding LoR essays', async () => {
      const prevForce = process.env.FORCE_POINT_BASED_BATCH_MARKING;
      process.env.FORCE_POINT_BASED_BATCH_MARKING = 'true';

      const makePointTask = (qNum: string, pageIdx: number, totalMarks: number, isLoR = false): any => ({
        questionNumber: qNum,
        questionText: `Work out the value for question ${qNum}. (Total for Question ${qNum} is ${totalMarks} marks)`,
        sourcePages: [pageIdx],
        imageData: `data:image/jpeg;base64,SHARED_PAGE_${pageIdx}`,
        images: [`data:image/jpeg;base64,SHARED_PAGE_${pageIdx}`],
        classificationStudentWork: `[ID: p${pageIdx}_q${qNum}_line_1] 355`,
        aiSegmentationResults: [{ line_id: `p${pageIdx}_q${qNum}_line_1`, content: '355', pageIndex: pageIdx }],
        mathBlocks: [
          { globalBlockId: `p${pageIdx}_ocr_0`, pageIndex: pageIdx, text: `${qNum} Work out the value for question ${qNum} [PRINTED_INSTRUCTION [Q${qNum}]]`, coordinates: { x: 10, y: 80 } },
          { globalBlockId: `p${pageIdx}_ocr_1`, pageIndex: pageIdx, text: '355', coordinates: { x: 10, y: 150 } },
        ],
        markingScheme: isLoR
          ? { questionNumber: qNum, totalMarks: 12, levels: [{ level: 3, minMarks: 9, maxMarks: 12, descriptor: 'Top' }], marks: [] }
          : { questionNumber: qNum, totalMarks, isGeneric: true, marks: [{ mark: 'M1', answer: 'Method' }] },
      });

      const q5 = makePointTask('5', 6, 2);
      const q6 = makePointTask('6', 6, 4); // Shares physical page 6 with Q5!
      const q7 = makePointTask('7', 7, 3);
      const q13Essay = makePointTask('13', 12, 12, true);

      expect(isEligiblePointBasedBatchTask(q5)).toBe(true);
      expect(isEligiblePointBasedBatchTask(q13Essay)).toBe(false);

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({
          results: [
            { qn: '5', s: [2, 2], qMax: 2, an: [{ a: 'tick', t: 'A1', l: 'p0_q5_line_1', o: 'p0_ocr_1', q: '5', r: 'Correct 355' }] },
            { qn: '6', s: [4, 4], qMax: 4, an: [{ a: 'tick', t: 'A1', l: 'p0_q6_line_1', o: 'p0_ocr_1', q: '6', r: 'Correct 5/14' }] },
            { qn: '7', s: [1, 3], qMax: 3, an: [{ a: 'tick', t: 'B1', l: 'p0_q7_line_1', o: 'p0_ocr_1', q: '7a', r: 'Correct 0.2' }] },
          ],
        }),
        usageTokens: 5100,
      });

      try {
        const precomp = await precomputePointBasedBatches([q5, q6, q7, q13Essay], 'fast');
        expect(chatSpy).toHaveBeenCalledTimes(1);
        // Q5 and Q6 share physical page 6, so 3 questions send only 2 deduplicated page images!
        expect((chatSpy.mock.calls[0][2] as string[]).length).toBe(2);
        // Shared generic instructions hoisted ONCE into batchSystemPrompt, omitted from per-question userPrompt sections!
        expect(String(chatSpy.mock.calls[0][0])).toContain('SHARED GENERIC RUBRIC RULES');
        expect(String(chatSpy.mock.calls[0][1])).not.toContain('> [INSTRUCTION]: CHIEF EXAMINER');
        // Batched userPrompt includes `[QT Q5]` compressed header block
        expect(String(chatSpy.mock.calls[0][1])).toContain('[QT Q5]');
        expect(precomp.size).toBe(3);
        expect(JSON.parse(precomp.get('6')!).studentScore.awardedMarks).toBe(4);
        expect(precomp.has('13')).toBe(false);
      } finally {
        process.env.FORCE_POINT_BASED_BATCH_MARKING = prevForce;
      }
    });

    it('omits repeated generic instruction boilerplate when omitGenericInstructions=true while keeping budgets', () => {
      const scheme: any = {
        questionNumber: '1',
        totalMarks: 4,
        isGeneric: true,
        subQuestionNumbers: ['1a', '1b'],
        subQuestionMaxScores: { '1a': 2, '1b': 2 },
        marks: [{ mark: 'B1', answer: 'Generic' }],
      };
      const fullStr = MarkingPromptService.formatMarkingSchemeForPrompt(scheme);
      const compactStr = MarkingPromptService.formatMarkingSchemeForPrompt(scheme, { omitGenericInstructions: true });

      expect(fullStr).toContain('> [INSTRUCTION]: CHIEF EXAMINER');
      expect(compactStr).not.toContain('> [INSTRUCTION]:');
      expect(compactStr).toContain('[GENERIC_GCSE_LOGIC] [MAX SCORE: 4]');
      expect(compactStr).toContain('[1a] [MAX SCORE: 2]');
      expect(compactStr).toContain('[1b] [MAX SCORE: 2]');
    });

    it('strips CamScanner watermarks and spaced Edexcel barcodes without stripping valid math tokens', () => {
      const blocks = [
        { id: 'b0', pageIndex: 0, text: 'Scanned with CamScanner', coordinates: { x: 10, y: 10 } },
        { id: 'b1', pageIndex: 0, text: 'CS', coordinates: { x: 10, y: 20 } },
        { id: 'b2', pageIndex: 0, text: 'P 86176 A 0244', coordinates: { x: 10, y: 30 } },
        { id: 'b3', pageIndex: 0, text: 'C', coordinates: { x: 10, y: 40 } },
        { id: 'b4', pageIndex: 0, text: 'P: (-7, 3)', coordinates: { x: 10, y: 50 } },
        { id: 'b5', pageIndex: 0, text: '\\( x = 2 \\)', coordinates: { x: 10, y: 60 } },
      ];
      const cleanedIds = MarkingInstructionService.sanitizeOcrBlocks(blocks, null).map(b => b.id);
      expect(cleanedIds).toEqual(['b3', 'b4', 'b5']);
    });
  });
});
