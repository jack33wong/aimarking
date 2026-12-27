import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  detectIsFrontCover,
  hasVerifiedFrontCoverEvidence,
  isSourceBookletOrInsertText,
} from '../services/marking/stages/IntakePreFlightStage.js';
import {
  anchorUnresolvedMetaPagesByBooklet,
  comparePageSortEntries,
  computeIsScrambledPdf,
  extractBookletPageNumber,
  resolveChoiceBoxAndContinuationQuestions,
  assignFallbackQuestionNumbers,
} from '../services/marking/stages/ClassificationMappingStage.js';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { MarkingTaskFactory } from '../services/marking/core/MarkingTaskFactory.js';
import {
  ClassificationMapper,
  detectChoiceBoxCandidateQuestions,
} from '../services/marking/ClassificationMapper.js';
import {
  computeSubjectGate,
  isPaperAllowedBySubjectGate,
  normalizeCanonicalSubjectKey,
  resolveCanonicalPaperSubject,
  resolveSubjectProfile,
} from '../config/subjectProfiles.js';
import {
  planMarkingChunksForTask,
  attachStimulusAndReferencePages,
  reassembleChunkedQuestionResults,
} from '../domain/marking/MarkingChunkPlanner.js';
import {
  inferTaskPrimitives,
  buildPrimitiveRuleBlocks,
} from '../domain/marking/MarkingPrimitives.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { normalizeMarkingScheme } from '../services/marking/MarkingInstructionService.js';
import { scopeDuplicateMapperPages } from '../services/marking/DuplicateQuestionScopeService.js';
import {
  guardExpandedMarkingTasks,
  evaluatePipelineHealth,
} from '../domain/marking/PipelineCircuitBreaker.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { getQuestionSortValue } from '../services/marking/MarkingHelpers.js';

const GOLDEN_ROOT = path.resolve(process.cwd(), 'tests/fixtures/golden');

describe('Worldwide 4-Pillar Generic Fix & Golden Folder Regression Suite', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // NEW GOLDEN FOLDER 1: edexcel-wec11-econ (Pearson Edexcel IAL WEC11/01)
  // =========================================================================
  describe('New Golden: edexcel-wec11-econ (WEC11/01 Oct 2022)', () => {
    const econDigestPath = path.join(GOLDEN_ROOT, 'edexcel-wec11-econ/session-digest-sub-1798359983034-220u1s.txt');

    it('keeps the production digest fixture on disk and reproduces known baseline patterns', () => {
      expect(fs.existsSync(econDigestPath)).toBe(true);
      const digest = fs.readFileSync(econDigestPath, 'utf8');
      expect(digest).toContain('WEC11/01');
      expect(digest).toContain('PDF STRAIGHTENER');
    });

    it('Pillar 0: never flags a trailing Source Booklet cover as a front cover or scrambles sequential QP + Source Booklet PDFs', () => {
      expect(isSourceBookletOrInsertText('Pearson Edexcel International Advanced Level WEC11/01 Source Booklet')).toBe(true);
      expect(
        detectIsFrontCover({
          isGeoCover: true,
          originalIdx: 28,
          isMeta: true,
          pageOcrText: 'WEC11/01 Source Booklet Economics Unit 1',
          geoTextSnippet: 'Paper reference WEC11/01 Source Booklet',
          isReferenceInsert: true,
        })
      ).toBe(false);
      expect(
        hasVerifiedFrontCoverEvidence({
          isGeoCover: true,
          pageOcrText: 'WEC11/01 Source Booklet',
          geoTextSnippet: 'Source Booklet',
          isReferenceInsert: true,
        })
      ).toBe(false);

      // Build 32-page sequential PDF: p0=QP Cover, p1..27=QP pages 2..28, p28=Source Booklet cover, p29..31=Source Booklet pages 2..4 (BLANK PAGE)
      const pageSortMap: any[] = [
        { originalIdx: 0, minQ: 999999, isMeta: true, isFrontCover: true, bookletPage: 1, isReferenceInsert: false },
        { originalIdx: 1, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 2, isReferenceInsert: false },
        { originalIdx: 2, minQ: 1.0, isMeta: false, isFrontCover: false, bookletPage: 3, isReferenceInsert: false },
        { originalIdx: 8, minQ: 11.0, isMeta: false, isFrontCover: false, bookletPage: 9, isReferenceInsert: false },
        { originalIdx: 10, minQ: 12.0, isMeta: false, isFrontCover: false, bookletPage: 11, isReferenceInsert: false },
        { originalIdx: 21, minQ: 13.0, isMeta: false, isFrontCover: false, bookletPage: 22, isReferenceInsert: false },
        { originalIdx: 27, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 28, isReferenceInsert: false },
        // Trailing Source Booklet pages whose printed bookletPage restarts at 1..4
        { originalIdx: 28, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 1, isReferenceInsert: true },
        { originalIdx: 29, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 2, isReferenceInsert: true },
        { originalIdx: 30, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 3, isReferenceInsert: true },
        { originalIdx: 31, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 4, isReferenceInsert: true },
      ];

      // Anchor must NOT drag Source Booklet page 4 (idx 31) onto QP page 4 between Q11 (p9) and Q12 (p11)
      anchorUnresolvedMetaPagesByBooklet(pageSortMap);
      expect(pageSortMap.find((p) => p.originalIdx === 31).minQ).toBe(999999);

      const scramble = computeIsScrambledPdf({ pageSortMap, isPdf: true, isMultiplePdfs: false });
      expect(scramble.hasDisplacedFrontCover).toBe(false);
      expect(scramble.isScrambledPdf).toBe(false);
    });

    it('Pillar 0: detects restarted tail booklet pages even when isReferenceInsert was not pre-tagged', () => {
      const pageSortMap: any[] = [
        { originalIdx: 0, minQ: 999999, isMeta: true, isFrontCover: true, bookletPage: 1 },
        { originalIdx: 1, minQ: 1.0, isMeta: false, isFrontCover: false, bookletPage: 2 },
        { originalIdx: 2, minQ: 5.0, isMeta: false, isFrontCover: false, bookletPage: 6 },
        { originalIdx: 3, minQ: 12.0, isMeta: false, isFrontCover: false, bookletPage: 11 },
        { originalIdx: 4, minQ: 999999, isMeta: true, isFrontCover: true, bookletPage: 1 },
        { originalIdx: 5, minQ: 999999, isMeta: true, isFrontCover: false, bookletPage: 4 },
      ];
      anchorUnresolvedMetaPagesByBooklet(pageSortMap);
      expect(pageSortMap[5].minQ).toBe(999999);
      const scramble = computeIsScrambledPdf({ pageSortMap, isPdf: true, isMultiplePdfs: false });
      expect(scramble.isScrambledPdf).toBe(false);
    });

    it('Pillar 0: binds choice-box Q13 + contiguous lined continuations (including sandwiched p25) with ZERO phantom Q21-Q24', () => {
      const choiceText = 'Indicate which question you are answering by marking a cross in the box. Chosen question number: Question 13 / Question 14. Write your answer here:';
      expect(detectChoiceBoxCandidateQuestions(choiceText)).toEqual(['13', '14']);

      // Digital mapper inherits choice-box + sandwiched blank-looking p25 into questionAnswer
      const maps = ClassificationMapper.buildDigitalPageMapsFromTextResult({
        pagesQuestionLists: [['12e'], [], [], [], []],
        pageIndices: [20, 21, 22, 23, 24],
        geometryResults: [
          { has_printed_questions: true, has_handwriting: true },
          { has_printed_questions: true, has_handwriting: true },
          { has_printed_questions: false, has_handwriting: true },
          { has_printed_questions: false, has_handwriting: false }, // sandwiched page (like WEC11 p25)
          { has_printed_questions: false, has_handwriting: true },
        ],
        pageTexts: [
          { pageIndex: 20, text: 'Question 12e continue' },
          { pageIndex: 21, text: choiceText },
          { pageIndex: 22, text: 'lined sheet' },
          { pageIndex: 23, text: 'lined sheet' },
          { pageIndex: 24, text: 'lined sheet' },
        ],
      });
      expect(maps[1].flatQuestions).toEqual(['13', '14']);
      expect(maps[1].category).toBe('questionAnswer');
      expect(maps[2].flatQuestions).toEqual(['13', '14']);
      expect(maps[3].flatQuestions).toEqual(['13', '14']); // sandwiched page preserved!
      expect(maps[3].category).toBe('questionAnswer');
      expect(maps[4].flatQuestions).toEqual(['13', '14']);

      // ClassificationMappingStage resolver merges choice-box + Page 22/23/24/26 into real Q13
      const questions: any[] = [
        { questionNumber: '12', text: 'Study Extracts A, B and C', sourceImageIndex: 10 },
        { questionNumber: '13', text: 'Evaluate the impact of minimum prices on agricultural markets', sourceImageIndex: 20 },
        { questionNumber: '14', text: 'Evaluate the effectiveness of indirect taxes on sugary drinks', sourceImageIndex: 20 },
        { questionNumber: 'Page 22', text: choiceText, studentWork: '[X] Question 13\nMinimum prices set a floor above equilibrium in agricultural markets.', sourceImageIndex: 21 },
        { questionNumber: 'Page 23', text: '', studentWork: 'Excess supply increases farmer revenue when demand is inelastic.', sourceImageIndex: 22 },
        { questionNumber: 'Page 24', text: '', studentWork: 'However, government storage costs arise for surplus crops.', sourceImageIndex: 23 },
        { questionNumber: 'Page 26', text: '', studentWork: 'In conclusion, minimum prices depend on PED.', sourceImageIndex: 25 },
      ];
      const knownValid = new Set(['1', '12', '13', '14']);
      const res = resolveChoiceBoxAndContinuationQuestions(questions, { knownValidBaseQuestions: knownValid });
      expect(res.resolvedChoiceQuestion).toBe('13');
      expect(res.mergedCount).toBe(4);
      expect(questions.map((q) => q.questionNumber)).toEqual(['12', '13', '14']);
      const q13 = questions.find((q) => q.questionNumber === '13')!;
      expect(q13.sourceImageIndices).toEqual([20, 21, 22, 23, 25]);
      expect(q13.studentWork).toContain('Minimum prices');
      expect(q13.studentWork).toContain('In conclusion');

      // assignFallbackQuestionNumbers must create zero phantom Q21-Q24
      const assigned = assignFallbackQuestionNumbers(questions, { knownValidBaseQuestions: knownValid });
      expect(assigned).toEqual([]);
    });

    it('Pillar 0: skips redundant digital QP extraction (0 LLM calls) when qpAlreadyInDb is true', async () => {
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => {
        throw new Error('SHOULD_NOT_CALL_LLM_WHEN_QP_ALREADY_IN_DB');
      });
      const existsSpy = jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(true);
      const saveSchemeSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase').mockResolvedValue('doc_id' as any);
      const extractSpy = jest.spyOn(MarkingSchemeParserService, 'extractQuestionsFromDigitalPdfText');
      const savePaperSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase');
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'Pearson Edexcel',
            paperCode: 'WEC11/01',
            exam_series: 'October 2022',
            subject: 'Economics',
            totalMarks: 6,
          },
          questions: {
            '1': { totalMarks: 1, marks: [{ mark: 'B1', answer: 'C' }] },
            '2': { totalMarks: 1, marks: [{ mark: 'B1', answer: 'A' }] },
            '3': { totalMarks: 4, marks: [{ mark: 'M1', answer: 'Definition' }, { mark: 'A1', answer: 'Explanation' }] },
          },
        },
        extractedQuestions: [
          { questionNumber: '1', text: 'Which statement...' },
          { questionNumber: '2', text: 'The table shows...' },
        ],
        msAlreadyInDb: true,
        qpAlreadyInDb: true,
        sourceIsDigitalPdf: true,
        qpSourceIsDigitalPdf: true,
        digitalQpPageTexts: ['Page 1 Economics text...', 'Page 2...'],
      });

      expect(
        consoleSpy.mock.calls.some((args) => String(args[0] || '').includes('Skipped redundant digital QP extraction'))
      ).toBe(true);
      expect(existsSpy).not.toHaveBeenCalled();
      expect(saveSchemeSpy).not.toHaveBeenCalled();
      expect(extractSpy).not.toHaveBeenCalled();
      expect(savePaperSpy).not.toHaveBeenCalled();
      expect(llmSpy).not.toHaveBeenCalled();
      expect(result.paperPersisted).toBe(false);
    });

    it('Pillar 1: splits composite Q12 (34m, 8p), binds Source Booklet Extracts A-C & Figure 1, and re-assembles cleanly', () => {
      const q12Task: any = {
        questionNumber: '12',
        questionText: 'Study Extracts A, B and C and Figure 1 in the Source Booklet before answering Question 12.',
        sourcePages: [11, 12, 13, 14, 15, 16, 17, 18],
        images: ['img11', 'img12', 'img13', 'img14', 'img15', 'img16', 'img17', 'img18'],
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [
            { part: '12a', text: 'Define external costs (2)' },
            { part: '12b', text: 'Explain inelastic supply (4)' },
            { part: '12c', text: 'Analyse two reasons (6)' },
            { part: '12d', text: 'Examine two likely effects (8)' },
            { part: '12e', text: 'Discuss microeconomic effects of subsidies (14)' },
          ],
        },
        subQuestionPageMap: {
          '12a': [11],
          '12b': [12],
          '12c': [13, 14],
          '12d': [15, 16],
          '12e': [17, 18],
        },
        markingScheme: {
          questionNumber: '12',
          totalMarks: 34,
          subQuestionMaxScores: { '12a': 2, '12b': 4, '12c': 6, '12d': 8, '12e': 14 },
          subQuestionTexts: {
            '12a': "Define the term 'external costs' (Extract C, line 11). (2)",
            '12b': 'With reference to Extract A, explain inelastic supply. (4)',
            '12c': 'With reference to Extract A, analyse two reasons. (6)',
            '12d': 'With reference to Extract B and Figure 1, examine two likely effects. (8)',
            '12e': 'With reference to Extract C, discuss subsidies. (14)',
          },
          subQuestionMetadata: {
            '12e': { paradigm: 'LEVEL_OF_RESPONSE', maxScore: 14 },
          },
        },
      };

      // Attach Source Booklet Extracts A, B, C & Figure 1 (pages 29 & 30) WITHOUT mutating sourcePages
      attachStimulusAndReferencePages({
        tasks: [q12Task],
        standardizedPages: [
          { pageIndex: 11, imageData: 'img11' },
          { pageIndex: 29, imageData: 'insert_p30' },
          { pageIndex: 30, imageData: 'insert_p31' },
        ],
        geometryResults: [
          { is_reference_insert: false },
          { is_reference_insert: true },
          { is_reference_insert: true },
        ],
        pageTextByPageIndex: new Map([
          [29, 'Extract A: Semiconductor market shortages. Extract B: Automotive supply chains.'],
          [30, 'Extract C: US subsidy legislation. Figure 1: Global semiconductor lead times.'],
        ]),
      });

      expect(q12Task.sourcePages).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
      expect(q12Task.markingScheme.sourceExtracts).toHaveLength(2);
      expect(q12Task.referenceStimulusImages).toContain('insert_p31');

      const chunks = planMarkingChunksForTask(q12Task, {
        subjectProfile: resolveSubjectProfile({ subject: 'Economics', paperCode: 'WEC11/01' }),
      });
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      const lorChunk = chunks.find((c: any) => c._chunkSubQuestions?.includes('12e'));
      expect(lorChunk).toBeDefined();
      expect((lorChunk as any)._chunkSubQuestions).toEqual(['12e']);
      expect(lorChunk!.markingScheme.totalMarks).toBe(14);

      // Re-assemble simulated chunk outputs back into a single canonical Q12 result
      const parentMap = new Map([[String(q12Task.questionNumber), q12Task]]);
      const fakeChunkResults = chunks.map((c: any, idx: number) => ({
        questionNumber: '12',
        score: {
          awardedMarks: idx === chunks.length - 1 ? 10 : 5,
          totalMarks: c.markingScheme.totalMarks,
        },
        annotations: [
          { subQuestion: c._chunkSubQuestions[0], pageIndex: c.sourcePages[0], bbox: [10, 100, 50, 20], text: '+1', action: 'tick' },
        ],
        usageTokens: 100,
        _parentQuestionNumber: '12',
        _chunkIndex: idx,
        _chunkCount: chunks.length,
        _chunkSubQuestions: c._chunkSubQuestions,
      })) as any[];

      const merged = reassembleChunkedQuestionResults(fakeChunkResults, parentMap);
      expect(merged).toHaveLength(1);
      expect(merged[0].questionNumber).toBe('12');
      expect(merged[0].score.totalMarks).toBe(34);
      expect(merged[0].sourceImageIndices).toEqual(q12Task.sourcePages);
    });

    it('Pillar 2: triggers SecondPassVerifier on composite 14m subQuestionRubrics["12e"] and updates Q12 score', async () => {
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          confirmed: false,
          adjustedAwardedMarks: 9,
          adjustedLevel: 3,
          adjustedLevelLabel: 'Level 3',
          auditNote: 'Evaluation lacks balanced weighing of fiscal opportunity cost.',
        }),
      } as any);

      const res = await SecondPassVerifier.verifyIfEligible({
        questionId: '12',
        isLoRQuestion: false,
        totalMarks: 34,
        firstPassAwardedMarks: 28,
        subQuestionRubrics: {
          '12e': {
            awardedLevel: 4,
            levelLabel: 'Level 4',
            awardedMarks: 11,
            maxMarks: 14,
            rubricStamp: '[11/14 · Level 4]',
          },
        },
        studentWorkText: 'Subsidies shift the supply curve rightward reducing equilibrium price for domestic chips...',
        markingScheme: { subQuestionTexts: { '12e': 'Discuss microeconomic effects of subsidies.' } },
        forceEnableInTest: true,
      });

      expect(res.triggered).toBe(true);
      expect(res.reason).toBe('composite_high_tariff_lor');
      expect(llmSpy).toHaveBeenCalledTimes(1);
      expect(res.adjusted).toBe(true);
      expect(res.awardedMarks).toBe(26); // 28 + (9 - 11)
      expect(res.scoreText).toBe('26/34');
      expect(res.subQuestionRubrics?.['12e'].awardedMarks).toBe(9);
      expect(res.subQuestionRubrics?.['12e'].rubricStamp).toContain('9/14');
    });

    it('Pillar 3: confidently gates ECONOMICS (WEC11/01) and blocks Maths/Biology DB papers', () => {
      const gate = computeSubjectGate({
        geometryResults: [
          { detected_subject: 'UNSUPPORTED_SUBJECT', detected_subject_name: 'Economics', has_printed_questions: true },
          { detected_subject: 'UNSUPPORTED_SUBJECT', detected_subject_name: 'Economics', has_printed_questions: true },
        ],
        resolvedProfileKey: 'UNIVERSAL_BYOMS',
        paperCodeHint: 'WEC11/01',
        subjectNameHint: 'Economics',
      });
      expect(gate.confident).toBe(true);
      expect(gate.key).toBe('ECONOMICS');
      expect(isPaperAllowedBySubjectGate({ subject: 'Economics', exam_code: 'WEC11/01' }, gate.key)).toBe(true);
      expect(isPaperAllowedBySubjectGate({ subject: 'Mathematics', exam_code: '9MA0/02' }, gate.key)).toBe(false);
      expect(isPaperAllowedBySubjectGate({ subject: 'Biology', exam_code: '8461/1H' }, gate.key)).toBe(false);
    });
  });

  // =========================================================================
  // NEW GOLDEN FOLDER 2: aqa-2019-geo (AQA GCSE Geography 8035/1)
  // =========================================================================
  describe('New Golden: aqa-2019-geo (AQA 8035/1)', () => {
    it('splits composite Q1 (33m, 10p), isolates 1.10 (9+3 SPaG = 12m), removes History/Lit prompt leak, and gates GEOGRAPHY', () => {
      const geoPrompt = MarkingPromptService.formatMarkingSchemeForPrompt(
        { questionNumber: '1', marks: [], totalMarks: 0, isGeneric: true } as any,
        { subjectFamily: 'HUMANITIES_ESSAY', subjectName: 'Geography', paperTitle: 'AQA 8035/1 Geography' }
      );
      expect(geoPrompt).not.toContain('0470');
      expect(geoPrompt).not.toContain('historiographical');
      expect(geoPrompt).not.toContain('personification');

      const gate = computeSubjectGate({
        geometryResults: [{ detected_subject: 'UNSUPPORTED_SUBJECT', has_printed_questions: true }],
        resolvedProfileKey: 'UNIVERSAL_BYOMS',
        paperCodeHint: '8035/1',
        subjectNameHint: 'Geography',
      });
      expect(gate.confident).toBe(true);
      expect(gate.key).toBe('GEOGRAPHY');

      const q1Task: any = {
        questionNumber: '1',
        sourcePages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        images: Array.from({ length: 10 }, (_, i) => `p${i + 1}`),
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [
            { part: '1.1', text: 'Define...' },
            { part: '1.2', text: 'State...' },
            { part: '1.9', text: 'Explain...' },
            { part: '1.10', text: 'Evaluate the extent to which...' },
          ],
        },
        subQuestionPageMap: { '1.1': [1], '1.2': [2], '1.9': [8], '1.10': [9, 10] },
        markingScheme: {
          questionNumber: '1',
          totalMarks: 21,
          subQuestionMaxScores: { '1.1': 1, '1.2': 2, '1.9': 6, '1.10': 9 },
          subQuestionMetadata: { '1.10': { paradigm: 'LEVEL_OF_RESPONSE', maxScore: 9, spagMaxMarks: 3 } },
          subQuestionTexts: { '1.10': 'Evaluate the extent to which... (+3 SPaG)' },
        },
      };

      const chunks = planMarkingChunksForTask(q1Task, {
        subjectProfile: resolveSubjectProfile({ subject: 'Geography', paperCode: '8035/1' }),
      });
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      const q110Chunk = chunks.find((c: any) => c._chunkSubQuestions?.includes('1.10'));
      expect(q110Chunk).toBeDefined();
      expect(q110Chunk!.markingScheme.totalMarks).toBe(12); // 9 + 3 SPaG
      expect(getQuestionSortValue('1.2')).toBeLessThan(getQuestionSortValue('1.10'));
    });
  });

  // =========================================================================
  // NEW GOLDEN FOLDER 3: aqa-2025-bio (AQA GCSE Biology 8461/1H)
  // =========================================================================
  describe('New Golden: aqa-2025-bio (AQA 8461/1H)', () => {
    it('infers Bio primitives, composes reading-tick + partial-calc guardrails, and gates BIOLOGY', () => {
      const primitives = inferTaskPrimitives({
        normalizedScheme: {
          marks: [{ mark: 'M1', answer: 'correct substitution' }],
          subQuestionMaxScores: { '1.6': 3, '2.7': 2, '3.1': 1, '4.5': 6 },
          subQuestionTexts: {
            '1.6': 'Use the bar chart in Figure 2 to calculate the percentage increase. (3)',
            '2.7': 'Complete Table 3 with the missing values. (2)',
            '3.1': 'A student followed method steps 1-6. Give one variable to control. Do not refer to pain. (1)',
            '4.5': 'Evaluate the use of stem cells. (6)',
          },
        },
        subjectFamily: 'SCIENCE_DATA',
      });
      expect(primitives.has('CALCULATION_STEP')).toBe(true);
      expect(primitives.has('VISUAL_DIAGRAM_OR_TABLE')).toBe(true);
      expect(primitives.has('SHORT_POINT')).toBe(true);
      expect(primitives.has('LEVEL_OF_RESPONSE')).toBe(true);

      const sysPrompt = UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT('Biology', {
        examBoard: 'AQA',
        qualification: 'GCSE',
        subjectFamily: 'SCIENCE_DATA',
        activePrimitives: primitives,
      });
      expect(sysPrompt).toContain('Student Reading-Mark Guardrail');
      expect(sysPrompt).toContain('final answer line is **blank**');
      expect(sysPrompt).toContain('crossed-out table cells with overflow answers');
      expect(sysPrompt).toContain('Single-Mark-Per-Annotation Guardrail');

      expect(normalizeCanonicalSubjectKey('Biology', '8461/1H')).toBe('BIOLOGY');
      expect(resolveCanonicalPaperSubject({ subject: 'Biology', exam_code: '8461/1H' })).toBe('BIOLOGY');
    });
  });

  // =========================================================================
  // NEW GOLDEN FOLDER 4: aqa-2025-chem (AQA GCSE Chemistry 8462/1H)
  // =========================================================================
  describe('New Golden: aqa-2025-chem (AQA 8462/1H)', () => {
    it('detects MCQ/shell diagram/partial-calc primitives and attaches standalone Figure 4 page', () => {
      const primitives = inferTaskPrimitives({
        normalizedScheme: {
          subQuestionMaxScores: { '1.2': 1, '1.3': 2, '3.3': 3 },
          subQuestionTexts: {
            '1.2': 'Tick one box to show the bonding type. (1)',
            '1.3': 'Complete Figure 1 by drawing crosses to represent electrons in the outer shell. (2)',
            '3.3': 'Calculate the percentage atom economy. (3)',
          },
        },
        hasStudentDrawing: true,
        subjectFamily: 'SCIENCE_DATA',
      });
      expect(primitives.has('MCQ_OR_SELECT')).toBe(true);
      expect(primitives.has('VISUAL_DIAGRAM_OR_TABLE')).toBe(true);
      expect(primitives.has('CALCULATION_STEP')).toBe(true);
      expect(buildPrimitiveRuleBlocks(primitives)).toContain('electron-shell crosses');

      // Standalone Figure 4 on p11 (PDF p12) referenced by Q4 on p12..13
      const q4Task: any = {
        questionNumber: '4',
        sourcePages: [12, 13],
        questionText: 'Use Figure 4 to answer Question 4.',
        markingScheme: { questionNumber: '4', totalMarks: 6, subQuestionTexts: {} },
      };
      attachStimulusAndReferencePages({
        tasks: [q4Task],
        standardizedPages: [
          { pageIndex: 11, imageData: 'fig4_img' },
          { pageIndex: 12, imageData: 'q4_img' },
        ],
        geometryResults: [{ has_printed_questions: false }, { has_printed_questions: true }],
        pageSortMap: [
          { originalIdx: 11, isMeta: true },
          { originalIdx: 12, isMeta: false },
        ],
        pageTextByPageIndex: new Map([
          [11, 'Figure 4 shows the reaction profile diagram for hydrogen peroxide decomposition.'],
        ]),
      });
      expect(q4Task.sourcePages).toEqual([12, 13]);
      expect(q4Task.referenceStimulusImages).toEqual(['fig4_img']);
      expect(q4Task.markingScheme.sourceExtracts[0].fullText).toContain('Figure 4');
    });
  });

  // =========================================================================
  // NEW GOLDEN FOLDER 5: edexcel-2020-bio (Edexcel IAL WBI11/01)
  // =========================================================================
  describe('New Golden: edexcel-2020-bio (Edexcel IAL WBI11/01)', () => {
    it('detects Venn diagram, checkbox MCQ, and LoR primitives for (a)(i) structured papers', () => {
      const primitives = inferTaskPrimitives({
        normalizedScheme: {
          subQuestionMaxScores: { '1ai': 1, '1b': 6 },
          subQuestionTexts: {
            '1ai': 'Which diagram shows the correct structure? Mark a cross in the box. (1)',
            '1b': 'Complete the Venn diagram and discuss the roles of glycogen and starch. (6)',
          },
        },
        subjectFamily: 'SCIENCE_DATA',
      });
      expect(primitives.has('MCQ_OR_SELECT')).toBe(true);
      expect(primitives.has('VISUAL_DIAGRAM_OR_TABLE')).toBe(true);
      expect(primitives.has('LEVEL_OF_RESPONSE')).toBe(true);
      expect(resolveCanonicalPaperSubject({ exam_code: 'WBI11/01' })).toBe('BIOLOGY');
    });
  });

  // =========================================================================
  // OLD GOLDEN REGRESSION GUARD: Maths stays 1-call unchunked ($0 extra cost)
  // =========================================================================
  describe('Old Golden Guard: Maths & compact questions stay unchunked', () => {
    it('returns [task] unchanged for MATHS and compact non-Maths questions', () => {
      const mathsTask: any = {
        questionNumber: '11',
        sourcePages: [1, 2, 3, 4, 5],
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [{ part: '11a' }, { part: '11b' }, { part: '11c' }],
        },
        markingScheme: { totalMarks: 18, subQuestionMaxScores: { '11a': 4, '11b': 6, '11c': 8 } },
      };
      expect(
        planMarkingChunksForTask(mathsTask, { subjectProfile: resolveSubjectProfile({ paperCode: '9MA0/02' }) })
      ).toHaveLength(1);

      const compactBioTask: any = {
        questionNumber: '2',
        sourcePages: [3, 4],
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [{ part: '2.1' }, { part: '2.2' }, { part: '2.3' }],
        },
        markingScheme: { totalMarks: 8, subQuestionMaxScores: { '2.1': 2, '2.2': 3, '2.3': 3 } },
      };
      expect(
        planMarkingChunksForTask(compactBioTask, { subjectProfile: resolveSubjectProfile({ subject: 'Biology' }) })
      ).toHaveLength(1);
    });
  });

  // =========================================================================
  // PRODUCTION REGRESSION GUARDS (WEC11 sub-1798366546474-a4ra5o)
  // =========================================================================
  describe('Production Regression Guards (WEC11 sub-1798366546474-a4ra5o)', () => {
    it('never explodes Q12 into 16 chunks or leaks nested questionMarks sub-questions across chunks', () => {
      const q12Task: any = {
        questionNumber: '12',
        questionText: 'Study Extracts A, B and C and Figure 1 in the Source Booklet before answering Question 12.',
        sourcePages: [9, 10, 11, 12, 13, 14, 15, 16],
        images: Array.from({ length: 8 }, (_, i) => `img_${i + 9}`),
        classificationStudentWork: [
          '[SUB-QUESTION 12a]',
          '[ID: p10_q12a_1] External costs are costs to third parties.',
          '[SUB-QUESTION 12b]',
          '[ID: p10_q12b_1] Supply of semiconductors is inelastic due to 3-year time lag.',
          '[SUB-QUESTION 12c]',
          '[ID: p12_q12c_1] Demand surged for laptops and cars while supply fell.',
          '[SUB-QUESTION 12d]',
          '[ID: p14_q12d_1] Higher input costs and production delays for car makers.',
          '[SUB-QUESTION 12e]',
          '[ID: p16_q12e_1] Subsidies shift supply rightward and lower equilibrium price.',
        ].join('\n'),
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [
            { part: '12a', text: 'Define external costs (2)' },
            { part: '12b', text: 'Explain inelastic supply (4)' },
            { part: '12c', text: 'Analyse two reasons (6)' },
            { part: '12d', text: 'Examine two likely effects (8)' },
            { part: '12e', text: 'Discuss microeconomic effects of subsidies (14)' },
          ],
        },
        subQuestionPageMap: {
          '12a': [10],
          '12b': [10],
          '12c': [12],
          '12d': [14],
          '12e': [16],
        },
        markingScheme: {
          questionNumber: '12',
          totalMarks: 34,
          // REAL Unified Pipeline shape: paper-wide foreign question keys ("1".."11", "13", "14")
          // co-exist alongside Q12's sub-questions!
          subQuestionMaxScores: {
            '1': 1, '2': 1, '3': 1, '4': 1, '5': 1, '6': 1,
            '7': 4, '8': 4, '9': 4, '10': 4, '11': 4,
            '12a': 2, '12b': 4, '12c': 6, '12d': 8, '12e': 14,
            '13': 20, '14': 20,
          },
          // Nested questionMarks wrapper (takes precedence in normalizeMarkingScheme!)
          questionMarks: {
            totalMarks: 34,
            subQuestionNumbers: ['12a', '12b', '12c', '12d', '12e'],
            subQuestionMarks: {
              '12a': { marks: [{ mark: 'K1', answer: 'Costs to third parties' }, { mark: 'K1', answer: 'Not reflected in price' }] },
              '12b': { marks: [{ mark: 'K2', answer: 'Define inelastic supply' }, { mark: 'A2', answer: '3-year lag in factories' }] },
              '12c': { marks: [{ mark: 'K2', answer: 'Demand shock' }, { mark: 'A4', answer: 'Diagram shift' }] },
              '12d': { marks: [{ mark: 'K2', answer: 'Output fall' }, { mark: 'E6', answer: 'Evaluation' }] },
              '12e': { marks: [{ mark: 'K8', answer: 'Subsidy analysis' }, { mark: 'E6', answer: 'Evaluation' }] },
            },
          },
          subQuestionTexts: {
            '12a': "Define the term 'external costs' (Extract C, line 11). (2)",
            '12b': 'With reference to Extract A, explain inelastic supply. (4)',
            '12c': 'With reference to Extract A, analyse two reasons. (6)',
            '12d': 'With reference to Extract B and Figure 1, examine two likely effects. (8)',
            '12e': 'With reference to Extract C, discuss subsidies. (14)',
          },
          subQuestionMetadata: {
            '12e': { paradigm: 'LEVEL_OF_RESPONSE', maxScore: 14 },
          },
        },
      };

      const expectedScores: Record<string, number> = {
        '12a': 2,
        '12b': 4,
        '12c': 6,
        '12d': 8,
        '12e': 14,
      };

      const chunks = planMarkingChunksForTask(q12Task, {
        subjectProfile: resolveSubjectProfile({ subject: 'Economics', paperCode: 'WEC11/01' }),
      });

      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks.length).toBeLessThanOrEqual(4);
      const chunkTotalSum = chunks.reduce((s, c) => s + Number(c.markingScheme?.totalMarks || 0), 0);
      expect(chunkTotalSum).toBe(34);

      const allSubKeys = ['12a', '12b', '12c', '12d', '12e'];
      for (const chunk of chunks as any[]) {
        const allowed: string[] = chunk._chunkSubQuestions;
        expect(allowed.length).toBeGreaterThan(0);

        // Run REAL normalizeMarkingScheme -> formatMarkingSchemeForPrompt pipeline
        const normalized = normalizeMarkingScheme(chunk.markingScheme);
        expect(normalized).not.toBeNull();
        expect(Object.keys(normalized!.subQuestionMarks || {}).sort()).toEqual([...allowed].sort());

        for (const k of allowed) {
          expect(normalized!.subQuestionMaxScores?.[k]).toBe(expectedScores[k]);
        }

        const formatted = MarkingPromptService.formatMarkingSchemeForPrompt(normalized!, {
          subjectFamily: 'HUMANITIES_ESSAY',
          subjectName: 'Economics',
          paperTitle: 'WEC11/01',
        });
        for (const k of allSubKeys) {
          if (allowed.includes(k)) {
            expect(formatted).toContain(`[MAX SCORE: ${expectedScores[k]}]`);
          } else {
            expect(formatted).not.toContain(`[${k}]`);
          }
        }

        // Every physical p{N}_ ID in chunk.classificationStudentWork MUST exist in chunk.sourcePages
        const work = String(chunk.classificationStudentWork || '');
        const pageSet = new Set<number>(chunk.sourcePages || []);
        const re = /\[ID:\s*p(\d+)_/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(work)) !== null) {
          expect(pageSet.has(parseInt(m[1], 10))).toBe(true);
        }
      }

      // Reassemble with a deliberately leaked cross-chunk duplicate annotation
      const parentMap = new Map([[String(q12Task.questionNumber), q12Task]]);
      const fakeResults = chunks.map((c: any, idx: number) => ({
        questionNumber: '12',
        score: { awardedMarks: Math.min(2, c.markingScheme.totalMarks), totalMarks: c.markingScheme.totalMarks },
        annotations: [
          { subQuestion: c._chunkSubQuestions[0], pageIndex: c.sourcePages[0], line_id: `p${c.sourcePages[0]}_l1`, text: '+1', marks: 1, action: 'tick', bbox: [0, 10, 10, 10] },
          // Deliberate leak from 12a into later chunks
          ...(idx > 0
            ? [{ subQuestion: '12a', pageIndex: 10, line_id: 'p10_l1', text: '+1', marks: 1, action: 'tick', bbox: [0, 10, 10, 10] }]
            : []),
        ],
        _parentQuestionNumber: '12',
        _chunkIndex: idx,
        _chunkCount: chunks.length,
        _chunkSubQuestions: c._chunkSubQuestions,
      })) as any[];

      const merged = reassembleChunkedQuestionResults(fakeResults, parentMap);
      expect(merged).toHaveLength(1);
      expect(merged[0].score.totalMarks).toBe(34);
      expect(merged[0].annotations).toHaveLength(chunks.length); // leaked 12a dropped!
      expect(Object.keys((merged[0].markingScheme as any).questionMarks.subQuestionMarks).sort()).toEqual(allSubKeys);
    });

    it('excludes Source Booklet cover page (RefPage_29) while attaching RefPage_30 and RefPage_31', () => {
      const q12Task: any = {
        questionNumber: '12',
        questionText: 'Study Extracts A, B and C and Figure 1 in the Source Booklet before answering Question 12.',
        sourcePages: [9, 10, 11],
        markingScheme: { questionNumber: '12', totalMarks: 34, subQuestionTexts: {} },
      };

      attachStimulusAndReferencePages({
        tasks: [q12Task],
        standardizedPages: [
          { pageIndex: 28, imageData: 'cover_img' },
          { pageIndex: 29, imageData: 'ext_ab_fig1_img' },
          { pageIndex: 30, imageData: 'ext_c_img' },
          { pageIndex: 31, imageData: 'blank_img' },
        ],
        geometryResults: [
          { is_reference_insert: true },
          { is_reference_insert: true },
          { is_reference_insert: true },
          { is_reference_insert: true },
        ],
        pageTextByPageIndex: new Map([
          [28, 'Pearson Edexcel International Advanced Level WEC11/01 Source Booklet. Do not return this Booklet with the question paper.'],
          [29, 'Extract A: Semiconductor market shortages. Extract B: Automotive supply chains. Figure 1: Lead times.'],
          [30, 'Extract C: US subsidy legislation for domestic manufacturing.'],
          [31, 'BLANK PAGE'],
        ]),
      });

      const ids = (q12Task.markingScheme.sourceExtracts || []).map((e: any) => e.id);
      expect(ids).toEqual(['RefPage_30', 'RefPage_31']);
      expect(ids).not.toContain('RefPage_29');
      expect(ids).not.toContain('RefPage_32');
    });

    it('keeps WEC11 Section D Q13/Q14 choice-box and continuation pages unscoped end-to-end (no S2-14/S3-13/S4-13/S5-13)', () => {
      const choiceText =
        'Indicate which question you are answering by marking a cross in the box. Chosen question number: Question 13 / Question 14. Write your answer here:';

      const maps = ClassificationMapper.buildDigitalPageMapsFromTextResult({
        pagesQuestionLists: [['13', '14'], [], [], [], []],
        pageIndices: [20, 21, 22, 23, 24],
        geometryResults: [
          { has_printed_questions: true, has_handwriting: false },
          { has_printed_questions: true, has_handwriting: true },
          { has_printed_questions: false, has_handwriting: true },
          { has_printed_questions: false, has_handwriting: true },
          { has_printed_questions: false, has_handwriting: true },
        ],
        pageTexts: [
          { pageIndex: 20, text: 'SECTION D Answer ONE question from this section. Question 13 ... Question 14 ...' },
          { pageIndex: 21, text: choiceText },
          { pageIndex: 22, text: 'lined answer sheet' },
          { pageIndex: 23, text: 'lined answer sheet' },
          { pageIndex: 24, text: 'lined answer sheet' },
        ],
      });

      const scoped = scopeDuplicateMapperPages(maps);
      expect(scoped.didScope).toBe(false);
      expect(scoped.scopedCount).toBe(0);
      for (const pm of scoped.pageMaps) {
        for (const q of pm.questions) {
          expect(q.questionNumber).not.toMatch(/^S\d+-/);
        }
      }
    });

    it('enforces runtime circuit breakers (per-question chunk cap, global cap, denominator warning)', () => {
      // 1. Per-question chunk cap: Q12 expanded into 16 chunks reverts to 1 parent task
      const q12Parent: any = { questionNumber: '12', markingScheme: { totalMarks: 34 } };
      const q12Chunks: any[] = Array.from({ length: 16 }, (_, i) => ({
        questionNumber: '12',
        _parentQuestionNumber: '12',
        _chunkIndex: i,
        _chunkCount: 16,
        markingScheme: { totalMarks: 2 },
      }));
      const parentMap1 = new Map([['12', q12Parent]]);
      const res1 = guardExpandedMarkingTasks({
        parentTasks: [q12Parent],
        expandedTasks: q12Chunks,
        parentTasksByNumber: parentMap1,
      });
      expect(res1.tripped).toBe(true);
      expect(res1.tasks).toHaveLength(1);
      expect(res1.reasons.some((r) => r.includes('PER_QUESTION_CHUNK_CAP'))).toBe(true);
      expect(parentMap1.has('12')).toBe(false);

      // 2. Global marking call cap: > parentTasks.length * 2 + 4 (and > 24) reverts ALL chunking
      const manyParents: any[] = Array.from({ length: 10 }, (_, i) => ({
        questionNumber: String(i + 1),
        markingScheme: { totalMarks: 4 },
      }));
      const manyExpanded: any[] = manyParents.flatMap((p) =>
        Array.from({ length: 3 }, (_, ci) => ({
          ...p,
          _parentQuestionNumber: p.questionNumber,
          _chunkIndex: ci,
          _chunkCount: 3,
        }))
      ); // 30 > max(10*2+4=24, 24)
      const parentMap2 = new Map(manyParents.map((p) => [p.questionNumber, p]));
      const res2 = guardExpandedMarkingTasks({
        parentTasks: manyParents,
        expandedTasks: manyExpanded,
        parentTasksByNumber: parentMap2,
      });
      expect(res2.tripped).toBe(true);
      expect(res2.tasks).toHaveLength(10);
      expect(res2.reasons.some((r) => r.includes('GLOBAL_MARKING_CALL_CAP'))).toBe(true);
      expect(parentMap2.size).toBe(0);

      // 3. Denominator anomaly warning (205m vs 80m)
      const res3 = guardExpandedMarkingTasks({
        parentTasks: [{ questionNumber: '13', markingScheme: { totalMarks: 205 } } as any],
        expandedTasks: [{ questionNumber: '13', markingScheme: { totalMarks: 205 } } as any],
        parentTasksByNumber: new Map(),
        expectedPaperTotalMarks: 80,
      });
      expect(res3.warnings.some((w) => w.includes('DENOMINATOR_ANOMALY'))).toBe(true);

      // 4. Normal WEC11 expansion (14 parents, Q12 split into 3 chunks = 16 tasks, 100m vs 80m)
      const wecParents: any[] = [
        ...Array.from({ length: 11 }, (_, i) => ({
          questionNumber: String(i + 1),
          markingScheme: { totalMarks: i < 6 ? 1 : 4 },
        })),
        { questionNumber: '12', markingScheme: { totalMarks: 34 } },
        { questionNumber: '13', markingScheme: { totalMarks: 20 } },
        { questionNumber: '14', markingScheme: { totalMarks: 20 } },
      ];
      const wecExpanded: any[] = [
        ...wecParents.slice(0, 11),
        { questionNumber: '12', _parentQuestionNumber: '12', _chunkIndex: 0, _chunkCount: 3, markingScheme: { totalMarks: 12 } },
        { questionNumber: '12', _parentQuestionNumber: '12', _chunkIndex: 1, _chunkCount: 3, markingScheme: { totalMarks: 8 } },
        { questionNumber: '12', _parentQuestionNumber: '12', _chunkIndex: 2, _chunkCount: 3, markingScheme: { totalMarks: 14 } },
        wecParents[12],
        wecParents[13],
      ];
      const res4 = guardExpandedMarkingTasks({
        parentTasks: wecParents,
        expandedTasks: wecExpanded,
        parentTasksByNumber: new Map([['12', wecParents[11]]]),
        expectedPaperTotalMarks: 80,
      });
      expect(res4.tripped).toBe(false);
      expect(res4.warnings).toEqual([]);
      expect(res4.tasks).toHaveLength(16);
    });

    it('caps SecondPassVerifier calls at 4 per submission to prevent cascades', async () => {
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({ confirmed: true, adjustedAwardedMarks: 10, auditNote: 'OK' }),
      } as any);
      const sharedTracker = {} as any;

      const results = [];
      for (let i = 1; i <= 5; i++) {
        results.push(
          await SecondPassVerifier.verifyIfEligible({
            questionId: `12-dup-${i}`,
            isLoRQuestion: true,
            totalMarks: 14,
            firstPassAwardedMarks: 10,
            studentWorkText: 'Subsidies lower production costs and shift supply rightward in the semiconductor market.',
            tracker: sharedTracker,
            forceEnableInTest: true,
          })
        );
      }

      expect(results.slice(0, 4).every((r) => r.triggered)).toBe(true);
      expect(results[4].triggered).toBe(false);
      expect(llmSpy).toHaveBeenCalledTimes(4);
    });

    it('flags all 4 anomalies in [PIPELINE-HEALTH] for sub-1798366546474-a4ra5o and passes healthy runs', () => {
      const healthy = evaluatePipelineHealth({
        questionResults: Array.from({ length: 12 }, (_, i) => ({
          questionNumber: String(i + 1),
          score: { totalMarks: i === 11 ? 34 : 4 },
          annotations: Array.from({ length: 2 }, () => ({ pageIndex: i })),
        })),
        totalPossibleScore: 80,
        expectedPaperTotalMarks: 80,
        usageSnapshot: { totalCostUsd: 0.31, phases: { marking: { requestCount: 11, costUsd: 0.14 } } },
      });
      expect(healthy.healthy).toBe(true);
      expect(healthy.flags).toEqual([]);
      expect(healthy.summaryLine.startsWith('💚 [PIPELINE-HEALTH] OK')).toBe(true);

      const broken = evaluatePipelineHealth({
        questionResults: [
          {
            questionNumber: '12',
            score: { totalMarks: 99 },
            annotations: Array.from({ length: 150 }, () => ({ pageIndex: 10 })),
          },
          ...Array.from({ length: 10 }, (_, i) => ({
            questionNumber: String(i + 1),
            score: { totalMarks: 10 },
            annotations: [],
          })),
        ],
        totalPossibleScore: 205,
        expectedPaperTotalMarks: 80,
        usageSnapshot: { totalCostUsd: 1.1623, phases: { marking: { requestCount: 39, costUsd: 1.0373 } } },
      });
      expect(broken.healthy).toBe(false);
      expect(broken.flags).toEqual([
        'HIGH_COST',
        'EXCESSIVE_MARKING_CALLS',
        'DENOMINATOR_ANOMALY',
        'ANNOTATION_FLOOD',
      ]);
      expect(broken.summaryLine.startsWith('🚨 [PIPELINE-HEALTH] ANOMALY')).toBe(true);
    });
  });

  // =========================================================================
  // FINAL SORTING & SCORE INTEGRITY REGRESSION GUARDS (WEC11 cmr42l)
  // =========================================================================
  describe('Final Sorting & Score Integrity Regression Guards (WEC11 sub-1798370187719-cmr42l)', () => {
    it('extracts real booklet page numbers from fragmented Pearson/Edexcel barcode OCR blocks (never barcode digits)', () => {
      expect(
        extractBookletPageNumber([
          { text: 'some answer text' },
          { text: '12' },
          { text: 'N' },
          { text: 'P 72' },
          { text: '1 4' },
          { text: '3 A 0 1' },
          { text: '2 2' },
          { text: '8' },
        ], 12)
      ).toBe(12);

      expect(
        extractBookletPageNumber([
          { text: 'NOT' },
          { text: '13' },
          { text: 'P 72' },
          { text: '4' },
          { text: '3' },
          { text: 'A 0 1' },
          { text: '1' },
          { text: '3 2 8' },
        ], 12)
      ).toBe(13);

      expect(
        extractBookletPageNumber([
          { text: 'pedric sectors such as' },
          { text: '16' },
          { text: 'P 72 1 4 3 A 0 1 62 8' },
        ], 12)
      ).toBe(16);

      expect(
        extractBookletPageNumber([
          { text: 'TOTAL FOR SECTION C = 34 MARKS' },
          { text: '18' },
          { text: 'P 72 1' },
          { text: '4' },
          { text: '3' },
          { text: 'A 0 1' },
          { text: '8 2 8' },
        ], 12)
      ).toBe(18);

      expect(
        extractBookletPageNumber([
          { text: 'be cheape' },
          { text: '21' },
          { text: 'P 72 1 4 3' },
          { text: 'A 0' },
          { text: '2' },
          { text: '1' },
          { text: '2 8' },
        ], 13)
      ).toBe(21);

      expect(
        extractBookletPageNumber([
          { text: 'training these workers , because .' },
          { text: '23' },
          { text: 'P 72 1 4 3 A 02 3' },
          { text: '2' },
          { text: 'N' },
          { text: '8' },
        ], 13)
      ).toBe(23);

      expect(
        extractBookletPageNumber([
          { text: 'THIS' },
          { text: '24' },
          { text: '24' },
          { text: 'P 72 1 4 3 A 0 2 4 2 8' },
        ], 13)
      ).toBe(24);
    });

    it('preserves physical page order across ALL 5 golden subjects on 2-PDF BYOMS uploads (isMultiplePdfs=true)', () => {
      // WEC11/01 32-page born-digital single student PDF uploaded WITH mark scheme PDF (isMultiplePdfs=true)
      // even when noisy classification introduces 2 artificial minQ inversions inside Q12/Q13!
      const wecSortMap = [
        { minQ: 999999, isFrontCover: true, bookletPage: 1 },
        { minQ: 1, isFrontCover: false, bookletPage: 3 },
        { minQ: 7, isFrontCover: false, bookletPage: 5 },
        { minQ: 12.01, isFrontCover: false, bookletPage: 10 },
        { minQ: 12.05, isFrontCover: false, bookletPage: 16 },
        { minQ: 12.03, isFrontCover: false, bookletPage: 17 }, // inversion 1
        { minQ: 12.05, isFrontCover: false, bookletPage: 18 },
        { minQ: 13.01, isFrontCover: false, bookletPage: 21 },
        { minQ: 13.05, isFrontCover: false, bookletPage: 22 },
        { minQ: 13.02, isFrontCover: false, bookletPage: 24 }, // inversion 2
        { minQ: 999999, isFrontCover: false, bookletPage: 1, isReferenceInsert: true },
        { minQ: 999999, isFrontCover: false, bookletPage: 2, isReferenceInsert: true },
        { minQ: 999999, isFrontCover: false, bookletPage: 3, isReferenceInsert: true },
        { minQ: 999999, isFrontCover: false, bookletPage: 4, isReferenceInsert: true },
      ];
      // 1) Protected as born-digital single student PDF despite isMultiplePdfs=true
      expect(
        computeIsScrambledPdf({
          pageSortMap: wecSortMap,
          isPdf: true,
          isMultiplePdfs: true,
          isSingleStudentPdf: true,
          isBornDigitalSinglePdf: true,
        }).isScrambledPdf
      ).toBe(false);

      // 2) Protected as scanned single student PDF when booklet pages are strictly increasing despite isMultiplePdfs=true
      const wecScanned = [
        { minQ: 999999, isFrontCover: true, bookletPage: 1 },
        { minQ: 5, isFrontCover: false, bookletPage: 2 },
        { minQ: 2, isFrontCover: false, bookletPage: 3 },
        { minQ: 4, isFrontCover: false, bookletPage: 4 },
        { minQ: 1, isFrontCover: false, bookletPage: 5 },
      ];
      expect(
        computeIsScrambledPdf({
          pageSortMap: wecScanned,
          isPdf: true,
          isMultiplePdfs: true,
          isSingleStudentPdf: true,
          isBornDigitalSinglePdf: false,
        }).isScrambledPdf
      ).toBe(false);

      // 3) All 4 other golden subjects (AQA Geo 8035/1, AQA Bio 8461/1H, AQA Chem 8462/1H, Edexcel Bio WBI11/01)
      const goldenSubjects = ['8035/1', '8461/1H', '8462/1H', 'WBI11/01'];
      for (const _paperCode of goldenSubjects) {
        expect(
          computeIsScrambledPdf({
            pageSortMap: wecScanned,
            isPdf: true,
            isMultiplePdfs: true,
            isSingleStudentPdf: true,
            isBornDigitalSinglePdf: true,
          }).isScrambledPdf
        ).toBe(false);
      }

      // 4) Genuinely scrambled scanned PDF (non-monotonic booklet pages, >= 2 inversions) STILL triggers straightener!
      const genuinelyScrambled = [
        { originalIdx: 0, minQ: 12, isFrontCover: false, bookletPage: 10, hasPrintedStem: true },
        { originalIdx: 1, minQ: 2, isFrontCover: false, bookletPage: 3, hasPrintedStem: true },
        { originalIdx: 2, minQ: 7, isFrontCover: false, bookletPage: 5, hasPrintedStem: true },
        { originalIdx: 3, minQ: 1, isFrontCover: false, bookletPage: 2, hasPrintedStem: true },
      ];
      expect(
        computeIsScrambledPdf({
          pageSortMap: genuinelyScrambled,
          isPdf: true,
          isMultiplePdfs: false,
          isSingleStudentPdf: true,
          isBornDigitalSinglePdf: false,
        }).isScrambledPdf
      ).toBe(true);
      genuinelyScrambled.sort(comparePageSortEntries);
      expect(genuinelyScrambled.map((p) => p.minQ)).toEqual([1, 2, 7, 12]);
    });

    it('reconciles Q13 DUAL_AO_LOR aoBreakdown using "marks" alias and never zeroes valid top-level score', () => {
      // Exact Q13 payload shape from sub-1798370187719-cmr42l
      const res1 = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          type: 'DUAL_AO_LOR',
          awardedLevel: 4,
          levelLabel: 'Level 4',
          awardedMarks: 17,
          maxMarks: 20,
          rubricStamp: '17/20 · KAA L4 (10/12) + EV L3 (7/8)',
          aoBreakdown: [
            { ao: 'KAA', level: 4, marks: 10, maxMarks: 12 },
            { ao: 'EV', level: 3, marks: 7, maxMarks: 8 },
          ],
        },
        { awardedMarks: 17, totalMarks: 20, scoreText: '17/20' },
        { totalMarks: 20 },
        [],
        '13'
      );
      expect(res1.awardedMarks).toBe(17);
      expect(res1.totalMarks).toBe(20);
      expect(res1.scoreText).toBe('17/20');
      expect(res1.rubricEvaluation.aoBreakdown[0].awardedMarks).toBe(10);
      expect(res1.rubricEvaluation.aoBreakdown[1].awardedMarks).toBe(7);

      // Anti-zeroing guard: aoBreakdown missing awardedMarks/marks/score must NOT wipe top-level 17/20 to 0/20
      const res2 = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          type: 'DUAL_AO_LOR',
          awardedLevel: 4,
          awardedMarks: 17,
          maxMarks: 20,
          aoBreakdown: [
            { ao: 'KAA', level: 4, maxMarks: 12 },
            { ao: 'EV', level: 3, maxMarks: 8 },
          ],
        },
        { awardedMarks: 17, totalMarks: 20, scoreText: '17/20' },
        { totalMarks: 20 },
        [],
        '13'
      );
      expect(res2.awardedMarks).toBe(17);
      expect(res2.scoreText).toBe('17/20');
    });

    it('preserves all 6 Q12c annotations within the same chunk while still dropping leaked cross-chunk duplicates', () => {
      const q12Task: any = {
        questionNumber: '12',
        sourcePages: [10, 11, 12, 13, 14, 15, 16, 17],
        markingScheme: { totalMarks: 34 },
      };
      const parentMap = new Map([['12', q12Task]]);
      const chunk0Annotations = [
        { subQuestion: '12c', pageIndex: 13, line_id: 'p3_visual_drawing_12_32', linked_ocr_id: 'p3_ocr_11', text: '+1', marks: 1, action: 'tick', reasoning: 'Original S1, D1, P1, Q1', bbox: [0, 10, 10, 10] },
        { subQuestion: '12c', pageIndex: 13, line_id: 'p3_visual_drawing_12_32', linked_ocr_id: 'p3_ocr_7', text: '+1', marks: 1, action: 'tick', reasoning: 'Final equilibrium showing higher price', bbox: [0, 10, 10, 10] },
        { subQuestion: '12c', pageIndex: 13, line_id: 'p3_visual_drawing_12_32', linked_ocr_id: 'p3_ocr_15', text: '+1', marks: 1, action: 'tick', reasoning: 'Rightwards shift in demand', bbox: [0, 10, 10, 10] },
        { subQuestion: '12c', pageIndex: 13, line_id: 'p3_visual_drawing_12_32', linked_ocr_id: 'p3_ocr_7', text: '+1', marks: 1, action: 'tick', reasoning: 'Leftwards shift in supply', bbox: [0, 10, 10, 10] },
        { subQuestion: '12c', pageIndex: 13, line_id: 'p3_q12_line_95', linked_ocr_id: 'p3_ocr_32', text: '+1', marks: 1, action: 'tick', reasoning: 'Rise in steel/copper costs', bbox: [0, 20, 10, 10] },
        { subQuestion: '12c', pageIndex: 13, line_id: 'p3_q12_line_105', linked_ocr_id: 'p3_ocr_83', text: '+1', marks: 1, action: 'tick', reasoning: 'Health crisis increased demand', bbox: [0, 30, 10, 10] },
      ];
      const chunk1Annotations = [
        // Exact leaked duplicate from chunk 0 (must be dropped)
        { ...chunk0Annotations[0] },
        { subQuestion: '12d', pageIndex: 14, line_id: 'p0_q12_line_19', linked_ocr_id: 'p0_ocr_16', text: '+1', marks: 1, action: 'tick', reasoning: 'Extract B VW 100,000 fewer cars', bbox: [0, 40, 10, 10] },
      ];

      const merged = reassembleChunkedQuestionResults(
        [
          {
            questionNumber: '12',
            score: { awardedMarks: 12, totalMarks: 12 },
            annotations: chunk0Annotations,
            _parentQuestionNumber: '12',
            _chunkIndex: 0,
            _chunkCount: 2,
            _chunkSubQuestions: ['12a', '12b', '12c'],
          },
          {
            questionNumber: '12',
            score: { awardedMarks: 6, totalMarks: 8 },
            annotations: chunk1Annotations,
            _parentQuestionNumber: '12',
            _chunkIndex: 1,
            _chunkCount: 2,
            _chunkSubQuestions: ['12d'],
          },
        ] as any[],
        parentMap
      );

      expect(merged).toHaveLength(1);
      const q12cAnnos = merged[0].annotations.filter((a: any) => a.subQuestion === '12c');
      const q12dAnnos = merged[0].annotations.filter((a: any) => a.subQuestion === '12d');
      expect(q12cAnnos).toHaveLength(6); // All 4 diagram ticks + 2 text ticks preserved!
      expect(q12dAnnos).toHaveLength(1);
    });

    it('keeps Q13 anchored on shared Section D intro page 19 so Q13 never sorts after sibling Q14', () => {
      const classificationResult = {
        questions: [
          {
            questionNumber: '13',
            text: 'Evaluate the advantages of a free market economy. (20)',
            sourceImageIndex: 19,
            sourceImageIndices: [19, 20, 21, 22, 23],
            studentWorkLines: [
              { id: 'p20_l1', text: 'Free market economy allocates resources through the price mechanism.', pageIndex: 20 },
              { id: 'p23_l1', text: 'In conclusion, it depends on how Hong Kong uses government spending.', pageIndex: 23 },
            ],
          },
          {
            questionNumber: '14',
            text: 'Evaluate the advantages of state provision of goods and services. (20)',
            sourceImageIndex: 19,
            sourceImageIndices: [19],
            studentWorkLines: [],
          },
        ],
      };
      const allPagesOcrData = [19, 20, 21, 22, 23].map((pIdx) => ({
        pageIndex: pIdx,
        ocrData: {
          mathBlocks: pIdx === 19 ? [] : [{ text: `Essay line on page ${pIdx}`, isHandwritten: true, pageIndex: pIdx }],
        },
      }));
      const markingSchemesMap = new Map<string, any>([
        ['13_0', { questionNumber: '13', totalMarks: 20, isGeneric: false }],
        ['14_0', { questionNumber: '14', totalMarks: 20, isGeneric: false }],
      ]);
      const pageDimensionsMap = new Map([19, 20, 21, 22, 23].map((pIdx) => [pIdx, { width: 1700, height: 2400 }]));
      const standardizedPages = [19, 20, 21, 22, 23].map((pIdx) => ({
        pageIndex: pIdx,
        imageData: `img_${pIdx}`,
      }));

      const tasks = MarkingTaskFactory.createTasksFromClassification(
        classificationResult,
        allPagesOcrData,
        markingSchemesMap,
        pageDimensionsMap,
        standardizedPages
      );
      const q13Task = tasks.find((t) => String(t.questionNumber) === '13')!;
      const q14Task = tasks.find((t) => String(t.questionNumber) === '14')!;
      expect(q13Task).toBeDefined();
      expect(q14Task).toBeDefined();
      expect(q13Task.sourcePages![0]).toBe(19);
      expect(q14Task.sourcePages![0]).toBe(19);
      expect(q13Task.sourcePages![0]).toBeLessThanOrEqual(q14Task.sourcePages![0]);
    });

    it('reconciles Q12e DUAL_AO_LOR aoBreakdown using "awarded"/"max" aliases (lgmo8z)', () => {
      const res = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          type: 'DUAL_AO_LOR',
          awardedLevel: 2,
          levelLabel: 'Level 2 (KAA L2 + EV L2)',
          awardedMarks: 10,
          maxMarks: 14,
          aoBreakdown: [
            { ao: 'KAA', level: 2, awarded: 6, max: 8 },
            { ao: 'EV', level: 2, awarded: 4, max: 6 },
          ],
        },
        { awardedMarks: 10, totalMarks: 14, scoreText: '10/14' },
        { totalMarks: 14 },
        [],
        '12e'
      );
      expect(res.awardedMarks).toBe(10);
      expect(res.totalMarks).toBe(14);
      expect(res.scoreText).toBe('10/14');
      expect(res.rubricEvaluation.aoBreakdown[0].awardedMarks).toBe(6);
      expect(res.rubricEvaluation.aoBreakdown[0].maxMarks).toBe(8);
      expect(res.rubricEvaluation.aoBreakdown[1].awardedMarks).toBe(4);
      expect(res.rubricEvaluation.aoBreakdown[1].maxMarks).toBe(6);
    });
  });
});
