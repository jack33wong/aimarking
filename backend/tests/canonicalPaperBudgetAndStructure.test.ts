import {
  lookupCanonicalSubQuestionMark,
  resolveGenericGroupBudget,
  reconcileAndValidatePaperBudgets,
  type DigitalPaperStructure,
} from '../domain/marking/QuestionBudgetResolver.js';
import { DigitalPaperStructureService } from '../services/marking/DigitalPaperStructureService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { UsageTracker } from '../utils/UsageTracker.js';

describe('Canonical 3-Pillar Paper Structure, Budget Resolver & Invariant Gate', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Helper: AQA 8464/B/1F 6 questions / 49 sub-questions totaling exact 70 marks
  const aqa8464Spec: Array<{ q: string; total: number; parts: Array<[string, number]> }> = [
    { q: '1', total: 11, parts: [['1', 1], ['2', 1], ['3', 2], ['4', 1], ['5', 1], ['6', 2], ['7', 1], ['8', 1], ['9', 1]] },
    { q: '2', total: 17, parts: [['1', 2], ['2', 1], ['3', 2], ['4', 2], ['5', 2], ['6', 2], ['7', 1], ['8', 4], ['9', 1]] },
    { q: '3', total: 9, parts: [['1', 1], ['2', 1], ['3', 2], ['4', 1], ['5', 1], ['6', 2], ['7', 1]] },
    { q: '4', total: 10, parts: [['1', 1], ['2', 1], ['3', 1], ['4', 1], ['5', 1], ['6', 1], ['7', 1], ['8', 2], ['9', 1]] },
    { q: '5', total: 9, parts: [['1', 1], ['2', 1], ['3', 1], ['4', 1], ['5', 1], ['6', 1], ['7', 2], ['8', 1]] },
    { q: '6', total: 14, parts: [['1', 1], ['2', 1], ['3', 1], ['4', 1], ['5', 2], ['6', 6], ['7', 2]] },
  ];

  const makeAqaRawJson = (overrideLastMark?: number) => ({
    questions: aqa8464Spec.map((item, qIdx) => ({
      questionNumber: item.q,
      text: `Stem for Q${item.q}`,
      marks: null,
      pageIndices: [qIdx * 4 + 1],
      subQuestions: item.parts.map(([pt, m], pIdx) => ({
        part: pt,
        text: `Printed question text for ${item.q}.${pt} [${m} mark${m > 1 ? 's' : ''}]`,
        marks:
          overrideLastMark !== undefined && qIdx === 5 && pIdx === item.parts.length - 1
            ? overrideLastMark
            : m,
        pageIndices: [qIdx * 4 + 1],
      })),
    })),
  });

  const makeAqaDbPaper = () => ({
    id: 'official_paper_aqa_8464_b_1f_summer_2022',
    metadata: {
      exam_board: 'AQA',
      exam_code: '8464/B/1F',
      exam_series: 'June 2022',
      subject: 'Combined Science: Trilogy',
      qualification: 'GCSE',
      tier: 'Foundation',
      total_marks: 70,
    },
    questions: aqa8464Spec.map((item) => ({
      question_number: item.q,
      question_text: `Stem for Q${item.q}`,
      marks: item.total,
      sub_questions: item.parts.map(([pt, m]) => ({
        part: pt,
        text: `Printed question text for ${item.q}.${pt}`,
        marks: m,
      })),
    })),
  });

  describe('Pillar 2: Cross-board lookupCanonicalSubQuestionMark & resolveGenericGroupBudget', () => {
    test('never leaks parent total onto distinct child sub-questions', () => {
      const parentOnlyMap = { '1': 11 };
      expect(lookupCanonicalSubQuestionMark('1', '1.1', parentOnlyMap)).toBeUndefined();
      expect(lookupCanonicalSubQuestionMark('1', '1', parentOnlyMap)).toBe(11);
      // Relative key '1' IS valid when map holds child keys alongside others
      expect(lookupCanonicalSubQuestionMark('2', '2.1', { '1': 2, '2': 1 })).toBe(2);
    });

    test('AQA decimal (8464/B/1F QP-only DB match): resolves 11 (NEVER 99), 17 (NEVER 153), 14 (NEVER 98) = 70/70', () => {
      let paperSum = 0;
      for (const spec of aqa8464Spec) {
        const subMap: Record<string, number> = {};
        for (const [pt, m] of spec.parts) subMap[pt] = m;

        const masterMatch = {
          marks: spec.total,
          parentQuestionMarks: spec.total,
          subQuestionMaxScores: subMap,
        };
        // Simulate cloneAndExtractSubQuestionMatch cloning parent total onto EVERY sub-question
        const groupItems = spec.parts.map(([pt]) => ({
          rawQNum: `${spec.q}.${pt}`,
          questionText: '',
          itemMatch: { ...masterMatch, marks: spec.total, subQuestionNumber: undefined },
          estimatedTextMarks: 0,
        }));

        const budget = resolveGenericGroupBudget({
          baseQuestionNumber: spec.q,
          groupItems,
          masterMatch,
        });

        expect(budget.hasIncompleteSubQuestionBudgets).toBe(false);
        expect(budget.totalMarks).toBe(spec.total);
        expect(budget.source).toBe('db_qp');
        if (spec.q === '1') {
          expect(budget.subQuestionMaxScores['1.3']).toBe(2);
          expect(budget.subQuestionMaxScores['1.6']).toBe(2);
        }
        paperSum += budget.totalMarks;
      }
      expect(paperSum).toBe(70);
    });

    test('Edexcel nested letters & roman numerals (1MA1/1H): 1(a)(i)=2, 1(a)(ii)=3, 1(b)=4 -> 9', () => {
      const budget = resolveGenericGroupBudget({
        baseQuestionNumber: '1',
        groupItems: [
          { rawQNum: '1ai', questionText: '' },
          { rawQNum: '1aii', questionText: '' },
          { rawQNum: '1b', questionText: '' },
        ],
        masterMatch: {
          marks: 9,
          parentQuestionMarks: 9,
          subQuestionMaxScores: { ai: 2, aii: 3, b: 4 },
        },
      });
      expect(budget.totalMarks).toBe(9);
      expect(budget.subQuestionMaxScores).toEqual({ '1ai': 2, '1aii': 3, '1b': 4 });
      expect(budget.hasIncompleteSubQuestionBudgets).toBe(false);
    });

    test('CIE multi-part & single-part (9700/22): Q1=6, Q2=8', () => {
      const q1 = resolveGenericGroupBudget({
        baseQuestionNumber: '1',
        groupItems: [
          { rawQNum: '1a', estimatedTextMarks: 2 },
          { rawQNum: '1bi', estimatedTextMarks: 1 },
          { rawQNum: '1bii', estimatedTextMarks: 3 },
        ],
      });
      const q2 = resolveGenericGroupBudget({
        baseQuestionNumber: '2',
        groupItems: [{ rawQNum: '2', estimatedTextMarks: 8 }],
      });
      expect(q1.totalMarks).toBe(6);
      expect(q1.subQuestionMaxScores).toEqual({ '1a': 2, '1bi': 1, '1bii': 3 });
      expect(q2.totalMarks).toBe(8);
    });

    test('OCR / AQA English single-part essays (8700/1): Q1=4, Q2=8, Q3=8, Q4=20, Q5=40 -> 80', () => {
      const marks = [4, 8, 8, 20, 40];
      const total = marks.reduce((sum, m, idx) => {
        const b = resolveGenericGroupBudget({
          baseQuestionNumber: String(idx + 1),
          groupItems: [{ rawQNum: String(idx + 1), estimatedTextMarks: m }],
        });
        expect(b.totalMarks).toBe(m);
        return sum + b.totalMarks;
      }, 0);
      expect(total).toBe(80);
    });
  });

  describe('Pillar 3: Hard Mathematical Invariant Gate (reconcileAndValidatePaperBudgets)', () => {
    test('repairs cloned-parent anomaly (1.1=11..1.9=11, total=99) back to exact 11', () => {
      const poisonedTask = {
        questionNumber: '1',
        markingScheme: {
          isGeneric: true,
          totalMarks: 99,
          parentQuestionMarks: 99,
          subQuestionMaxScores: {
            '1.1': 11, '1.2': 11, '1.3': 11, '1.4': 11, '1.5': 11,
            '1.6': 11, '1.7': 11, '1.8': 11, '1.9': 11,
          },
          questionDetection: {
            match: {
              parentQuestionMarks: 11,
              subQuestionMaxScores: { '1': 1, '2': 1, '3': 2, '4': 1, '5': 1, '6': 2, '7': 1, '8': 1, '9': 1 },
            },
          },
        },
      };

      const audit = reconcileAndValidatePaperBudgets({
        markingTasks: [poisonedTask],
        coverTotalMarks: 70,
        isScopedMarking: true,
      });
      expect(poisonedTask.markingScheme.totalMarks).toBe(11);
      expect(poisonedTask.markingScheme.subQuestionMaxScores['1.3']).toBe(2);
      expect(audit.repairedQuestions).toContain('1');
      expect(audit.status).toBe('OK');
    });

    test('clamps poisoned task safely when no DB sub-map exists', () => {
      const poisonedNoMap = {
        questionNumber: '2',
        markingScheme: {
          isGeneric: true,
          totalMarks: 153,
          parentQuestionMarks: 153,
          subQuestionMaxScores: { '2.1': 17, '2.2': 17, '2.3': 17 },
          questionDetection: { match: { parentQuestionMarks: 17 } },
        },
      };
      const audit = reconcileAndValidatePaperBudgets({
        markingTasks: [poisonedNoMap],
        coverTotalMarks: 70,
        isScopedMarking: true,
      });
      expect(poisonedNoMap.markingScheme.totalMarks).toBe(17);
      expect(poisonedNoMap.markingScheme.subQuestionMaxScores).toEqual({});
      expect(audit.repairedQuestions).toContain('2');
    });

    test('backfills missing generic budgets from DigitalPaperStructure and verifies full-paper checksum', () => {
      const digitalStruct: DigitalPaperStructure = {
        source: 'llm_lite',
        questions: [],
        subQuestionMaxScoresByBase: {
          '1': { '1.1': 1, '1.2': 1, '1.3': 2 },
          '2': { '2.1': 2, '2.2': 4 },
        },
        questionTotalsByBase: { '1': 4, '2': 6 },
        extractedTotalMarks: 10,
        expectedTotalMarks: 10,
        checksumMatched: true,
      };
      const tasks = [
        { questionNumber: '1', markingScheme: { isGeneric: true, totalMarks: 0, subQuestionMaxScores: {} } },
        { questionNumber: '2', markingScheme: { isGeneric: true, totalMarks: 0, subQuestionMaxScores: {} } },
      ];

      const okAudit = reconcileAndValidatePaperBudgets({
        markingTasks: tasks,
        digitalPaperStructure: digitalStruct,
        coverTotalMarks: 10,
        isScopedMarking: false,
      });
      expect(tasks[0].markingScheme.totalMarks).toBe(4);
      expect(tasks[1].markingScheme.totalMarks).toBe(6);
      expect(okAudit.sumOfTasks).toBe(10);
      expect(okAudit.status).toBe('OK');

      const mismatchAudit = reconcileAndValidatePaperBudgets({
        markingTasks: tasks,
        digitalPaperStructure: digitalStruct,
        coverTotalMarks: 20,
        isScopedMarking: false,
      });
      expect(mismatchAudit.status).toBe('MISMATCH');

      const scopedAudit = reconcileAndValidatePaperBudgets({
        markingTasks: tasks,
        digitalPaperStructure: digitalStruct,
        coverTotalMarks: 20,
        isScopedMarking: true,
      });
      expect(scopedAudit.status).toBe('OK');
    });
  });

  describe('Pillar 1: DigitalPaperStructureService (DB Hit + Lite Checksum + Helium Escalation)', () => {
    const samplePageTexts = Array.from({ length: 26 }, (_, idx) => ({
      pageIndex: idx,
      text: idx === 0
        ? 'AQA GCSE Combined Science 8464/B/1F June 2022 Total marks is 70'
        : `Page ${idx + 1} printed exam question content with marks allocation [${idx % 2 === 0 ? 1 : 2} marks]`,
    }));
    const sampleGeo = samplePageTexts.map((_, idx) => ({
      is_cover_page: idx === 0,
      has_printed_questions: idx > 0 && idx % 4 === 1,
    }));

    test('State 1: brand-new digital PDF extracts unified structure + pageQuestionLists in 1 Lite call', async () => {
      jest.spyOn(QuestionDetectionService.getInstance(), 'getExamPapersList').mockResolvedValue([]);
      const tracker = new UsageTracker();
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify(makeAqaRawJson()),
        modelName: 'gemini-3.5-flash-lite',
        usageTokens: 4000,
        inputTokens: 2500,
        outputTokens: 1500,
      } as any);

      const res = await DigitalPaperStructureService.resolveDigitalPaperStructure({
        pageTexts: samplePageTexts.slice(0, 10),
        geometryResults: sampleGeo.slice(0, 10),
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        coverTotalMarks: 70,
        tracker,
      });

      expect(llmSpy).toHaveBeenCalledTimes(1);
      expect(llmSpy.mock.calls[0][2]).toEqual([]);
      expect(llmSpy.mock.calls[0][3]).toBe('lite');
      expect(res).not.toBeNull();
      expect(res!.source).toBe('llm_lite');
      expect(res!.extractedTotalMarks).toBe(70);
      expect(res!.checksumMatched).toBe(true);
      expect(res!.pageQuestionLists).toBeDefined();
      expect(res!.questionTotalsByBase['2']).toBe(17);
      expect(res!.questionTotalsByBase['6']).toBe(14);
    });

    test('State 1b: Lite checksum mismatch (74 !== 70) automatically escalates ONCE to gemini-helium', async () => {
      jest.spyOn(QuestionDetectionService.getInstance(), 'getExamPapersList').mockResolvedValue([]);
      const llmSpy = jest
        .spyOn(ModelProvider, 'callGeminiChat')
        .mockResolvedValueOnce({
          content: JSON.stringify(makeAqaRawJson(6)), // 6 instead of 2 -> sum = 74 (!== 70)
          modelName: 'gemini-3.5-flash-lite',
          usageTokens: 3000,
        } as any)
        .mockResolvedValueOnce({
          content: JSON.stringify(makeAqaRawJson(2)), // exact 70/70 on Helium escalation
          modelName: 'gemini-helium',
          usageTokens: 3200,
        } as any);

      const res = await DigitalPaperStructureService.resolveDigitalPaperStructure({
        pageTexts: samplePageTexts.slice(0, 10),
        geometryResults: sampleGeo.slice(0, 10),
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        coverTotalMarks: 70,
      });

      expect(llmSpy).toHaveBeenCalledTimes(2);
      expect(llmSpy.mock.calls[0][3]).toBe('lite');
      expect(llmSpy.mock.calls[1][3]).toBe('fast');
      expect(res!.source).toBe('llm_helium');
      expect(res!.extractedTotalMarks).toBe(70);
      expect(res!.checksumMatched).toBe(true);
    });

    test('State 2: repeat upload of cataloged DB QP returns source="db_qp" with 0 LLM calls', async () => {
      jest.spyOn(QuestionDetectionService.getInstance(), 'getExamPapersList').mockResolvedValue([makeAqaDbPaper()]);
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat');

      const res = await DigitalPaperStructureService.resolveDigitalPaperStructure({
        pageTexts: samplePageTexts.slice(0, 10),
        geometryResults: sampleGeo.slice(0, 10),
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        coverTotalMarks: 70,
      });

      expect(llmSpy).not.toHaveBeenCalled();
      expect(res).not.toBeNull();
      expect(res!.source).toBe('db_qp');
      expect(res!.extractedTotalMarks).toBe(70);
      expect(res!.checksumMatched).toBe(true);
      expect(res!.subQuestionMaxScoresByBase['6']['6.6']).toBe(6);
    });
  });

  describe('State 2 End-to-End Orchestration & Zero-Duplicate Auto-Catalog Reuse', () => {
    test('full 6-question, 49-sub-question QP-only DB match totals exact 70/70 (NOT 487)', async () => {
      const individualQuestions = aqa8464Spec.flatMap((spec) => [
        { questionNumber: spec.q, text: `Stem Q${spec.q}`, sourceImageIndex: 1 },
        ...spec.parts.map(([pt]) => ({
          questionNumber: `${spec.q}.${pt}`,
          text: `Question ${spec.q}.${pt}`,
          sourceImageIndex: 1,
        })),
      ]);

      jest.spyOn(QuestionDetectionService.getInstance(), 'detectQuestion').mockImplementation(async (text) => {
        const m = String(text || '').match(/Q([1-6])/);
        const qNum = m ? m[1] : '1';
        const spec = aqa8464Spec.find((s) => s.q === qNum) || aqa8464Spec[0];
        const subMap: Record<string, number> = {};
        for (const [pt, mark] of spec.parts) subMap[pt] = mark;
        return {
          found: true,
          match: {
            board: 'AQA',
            qualification: 'GCSE',
            paperCode: '8464/B/1F',
            examSeries: 'June 2022',
            tier: 'Foundation',
            subject: 'Combined Science: Trilogy',
            paperTitle: 'AQA GCSE 8464/B/1F June 2022',
            questionNumber: spec.q,
            databaseQuestionText: `Stem Q${spec.q}`,
            confidence: 0.95,
            marks: spec.total,
            parentQuestionMarks: spec.total,
            subQuestionMaxScores: subMap,
            markingScheme: undefined,
          },
        } as any;
      });

      const res = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        individualQuestions,
        { questions: individualQuestions },
        '8464/B/1F June 2022'
      );

      const schemes = Array.from(res.markingSchemesMap.values());
      expect(schemes).toHaveLength(6);
      const totals = Object.fromEntries(schemes.map((s) => [s.questionNumber, s.totalMarks]));
      expect(totals).toEqual({ '1': 11, '2': 17, '3': 9, '4': 10, '5': 9, '6': 14 });
      const sum = schemes.reduce((acc, s) => acc + s.totalMarks, 0);
      expect(sum).toBe(70);
    });

    test('persistStandaloneQuestionPaperIfComplete reuses preExtractedDigitalQuestions with 0 extra LLM calls', async () => {
      jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat');
      const saveSpy = jest
        .spyOn(ExamCatalogRepository, 'saveStandaloneQuestionPaperToDatabase')
        .mockResolvedValue(true);

      const preExtracted = aqa8464Spec.flatMap((spec) =>
        spec.parts.map(([pt, m]) => ({
          questionNumber: `${spec.q}.${pt}`,
          text: `Question ${spec.q}.${pt} text`,
          marks: m,
        }))
      );

      const res = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        subject: 'Combined Science: Trilogy',
        hasCoverVerifiedMetadata: true,
        extractedQuestions: [],
        paperStatedTotal: 70,
        qpSourceIsDigitalPdf: true,
        digitalQpPageTexts: ['Long enough printed digital page text to bypass empty check.'],
        preExtractedDigitalQuestions: preExtracted,
      });

      expect(res.persisted).toBe(true);
      expect(llmSpy).not.toHaveBeenCalled();
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy.mock.calls[0][0].totalMarks).toBe(70);
    });

    test('persistOfficialPastPaperIfComplete reuses preExtractedDigitalQuestions with 0 extra LLM calls on MS+QP upload', async () => {
      jest.spyOn(MarkingSchemeParserService, 'schemeExistsInDatabase').mockResolvedValue(false);
      jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);
      jest.spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase').mockResolvedValue('official_aqa_8464_b_1f_summer_2022');
      const saveQpSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase')
        .mockResolvedValue();
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat');

      const parsedScheme = {
        examDetails: {
          board: 'AQA',
          paperCode: '8464/B/1F',
          exam_series: 'June 2022',
          subject: 'Combined Science: Trilogy',
          totalMarks: 70,
        },
        questions: Object.fromEntries(
          aqa8464Spec.flatMap((spec) =>
            spec.parts.map(([pt, m]) => [
              `${spec.q}.${pt}`,
              { marks: [{ mark: 'B1', value: m, answer: `Ans ${spec.q}.${pt}` }] },
            ])
          )
        ),
        subQuestionMaxScores: Object.fromEntries(
          aqa8464Spec.flatMap((spec) => spec.parts.map(([pt, m]) => [`${spec.q}.${pt}`, m]))
        ),
      };

      const preExtracted = aqa8464Spec.flatMap((spec) =>
        spec.parts.map(([pt, m]) => ({
          questionNumber: `${spec.q}.${pt}`,
          text: `Question ${spec.q}.${pt} text`,
          marks: m,
        }))
      );

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme,
        extractedQuestions: [],
        paperStatedTotal: 70,
        sourceIsDigitalPdf: true,
        qpSourceIsDigitalPdf: true,
        digitalQpPageTexts: ['Long enough printed digital page text to bypass empty check.'],
        preExtractedDigitalQuestions: preExtracted,
      });

      expect(res.schemePersisted).toBe(true);
      expect(res.paperPersisted).toBe(true);
      expect(llmSpy).not.toHaveBeenCalled();
      expect(saveQpSpy).toHaveBeenCalledTimes(1);
    });
  });
});
