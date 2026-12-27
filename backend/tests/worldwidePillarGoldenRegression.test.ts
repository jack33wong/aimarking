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
  computeIsScrambledPdf,
  resolveChoiceBoxAndContinuationQuestions,
  assignFallbackQuestionNumbers,
} from '../services/marking/stages/ClassificationMappingStage.js';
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
});
