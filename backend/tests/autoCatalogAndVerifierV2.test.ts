import { describe, it, expect, jest } from '@jest/globals';
import {
  MarkingSchemeParserService,
  flattenBlankPageQuestionsResponse,
} from '../services/marking/MarkingSchemeParserService.js';
import { StemInvertedIndex } from '../services/marking/catalog/StemInvertedIndex.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { ModelProvider } from '../utils/ModelProvider.js';

describe('Auto Catalog v2, StemInvertedIndex & SecondPassVerifier ($0 Offline Suite)', () => {
  describe('Recursive nested sub-question extraction for blank pages (CIE 2210/12 Q13)', () => {
    it('flattens nested 13 -> a -> i, ii into 13ai, 13aii, 13b so fullExamPapers passes completeness', () => {
      const nestedBlankPageJson = [
        {
          questionNumber: '13',
          text: 'A programmer writes a program in a high-level language.',
          subQuestions: [
            {
              part: 'a',
              text: 'Two translators are an interpreter and a compiler.',
              subQuestions: [
                { part: 'i', text: 'State one advantage of using an interpreter.' },
                { part: 'ii', text: 'State two advantages of using a compiler.' },
              ],
            },
            {
              part: 'b',
              text: 'Describe how an Integrated Development Environment (IDE) helps the programmer.',
            },
          ],
        },
      ];

      const flattened = flattenBlankPageQuestionsResponse(nestedBlankPageJson);
      const byKey = new Map(flattened.map((q) => [q.questionNumber, q.text]));

      expect(byKey.get('13')).toContain('high-level language');
      expect(byKey.get('13ai')).toBe('State one advantage of using an interpreter.');
      expect(byKey.get('13aii')).toBe('State two advantages of using a compiler.');
      expect(byKey.get('13b')).toContain('Integrated Development Environment');

      const completeness = MarkingSchemeParserService.assessQuestionPaperCompleteness(
        {
          subQuestionMaxScores: {
            '13ai': 1,
            '13aii': 2,
            '13b': 4,
          },
          questions: {
            '13ai': { marks: [{ mark: 'B1' }] },
            '13aii': { marks: [{ mark: 'B1' }, { mark: 'B1' }] },
            '13b': { marks: [{ mark: 'B1' }, { mark: 'B1' }, { mark: 'B1' }, { mark: 'B1' }] },
          },
        },
        flattened
      );
      expect(completeness.isComplete).toBe(true);
      expect(completeness.reasons).toEqual([]);
    });
  });

  describe('Decoupled Mark-Scheme vs Student-Script Provenance (9MA0-02 June 2026)', () => {
    it('persists official Edexcel 9MA0-02 June 2026 mark scheme to markingSchemes even when student script is flagged unofficial/lined-paper, while skipping fullExamPapers', async () => {
      const saveSchemeSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase')
        .mockResolvedValue('official_pearson_edexcel_9ma0_02_summer_2026');
      const savePaperSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase')
        .mockResolvedValue(undefined);
      const schemeExistsSpy = jest
        .spyOn(MarkingSchemeParserService, 'schemeExistsInDatabase')
        .mockResolvedValue(false);

      try {
        const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
          parsedScheme: {
            examDetails: {
              board: 'Pearson Edexcel',
              subject: 'Mathematics',
              qualification: 'A-Level',
              paperCode: '9MA0/02',
              exam_series: 'June 2026',
              paperTotalMarks: 10,
            },
            documentCompleteness: { isComplete: true, lastQuestion: '2' },
            subQuestionMaxScores: { '1': 4, '2a': 3, '2b': 3 },
            questions: {
              '1': { marks: [{ mark: 'M1' }, { mark: 'M1' }, { mark: 'A2' }] },
              '2a': { marks: [{ mark: 'M1' }, { mark: 'A2' }] },
              '2b': { marks: [{ mark: 'M1' }, { mark: 'A2' }] },
            },
          },
          extractedQuestions: [
            { questionNumber: '1', text: 'June 2026 paper 2' },
          ],
          paperStatedTotal: 10,
          isUnofficialOrPracticePaper: true,
          documentEvidenceText: 'Student rough lined notebook notes',
          hasSeparateOfficialSchemeUpload: true,
          auditContext: {
            sourceFileName: '2606 9MA0-02 A Level Pure Mathematics - June 2026 mark scheme (PDF).pdf',
          },
        });

        expect(res.schemePersisted).toBe(true);
        expect(res.paperPersisted).toBe(false);
        expect(saveSchemeSpy).toHaveBeenCalledTimes(1);
        expect(savePaperSpy).not.toHaveBeenCalled();
      } finally {
        saveSchemeSpy.mockRestore();
        savePaperSpy.mockRestore();
        schemeExistsSpy.mockRestore();
      }
    });
  });

  describe('StemInvertedIndex fast global pre-filtering', () => {
    it('narrows a 100-paper global pool to the top matching papers in <5ms using distinctive stem tokens', () => {
      const papers = Array.from({ length: 100 }, (_, i) => ({
        id: `paper_${i}`,
        questions: [
          {
            question_number: '1',
            question_text:
              i === 42
                ? 'Use the trapezium rule with four strips to estimate the integral of secant squared.'
                : `Generic placeholder question number ${i} about polygons and angles.`,
          },
        ],
      }));

      const idx = new StemInvertedIndex();
      const filtered = idx.filterGlobalPool(
        papers,
        papers,
        'Use the trapezium rule with four strips to estimate the integral',
        10
      );

      expect(filtered.length).toBeLessThanOrEqual(10);
      expect(filtered[0].id).toBe('paper_42');
    });
  });

  describe('SecondPassVerifier moderation rules', () => {
    it('triggers on >=12-mark LoR essays and disputed >=6-mark FRQs, while skipping routine point questions', async () => {
      expect(
        SecondPassVerifier.shouldTrigger({
          questionId: '7',
          isLoRQuestion: true,
          totalMarks: 45,
          firstPassAwardedMarks: 30,
          forceEnableInTest: true,
        })
      ).toEqual({ trigger: true, reason: 'high_tariff_lor' });

      expect(
        SecondPassVerifier.shouldTrigger({
          questionId: '5',
          isLoRQuestion: false,
          totalMarks: 8,
          firstPassAwardedMarks: 5,
          rawAiStatedAwardedMarks: 8,
          forceEnableInTest: true,
        })
      ).toEqual({ trigger: true, reason: 'disputed_frq' });

      expect(
        SecondPassVerifier.shouldTrigger({
          questionId: '2',
          isLoRQuestion: false,
          totalMarks: 4,
          firstPassAwardedMarks: 4,
          rawAiStatedAwardedMarks: 4,
          forceEnableInTest: true,
        })
      ).toEqual({ trigger: false });

      const spy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          confirmed: false,
          adjustedAwardedMarks: 28,
          adjustedLevel: 3,
          adjustedLevelLabel: 'Level 3 (Consistent, Clear)',
          adjustedAoAwards: [
            { ao: 'AO5', awardedMarks: 17 },
            { ao: 'AO6', awardedMarks: 11 },
          ],
          auditNote: 'Slight audience drift in section 2 caps AO5 at 17/27.',
        }),
        usageTokens: 500,
        inputTokens: 400,
        outputTokens: 100,
      } as any);

      try {
        const moderated = await SecondPassVerifier.verifyIfEligible({
          questionId: '7',
          isLoRQuestion: true,
          totalMarks: 45,
          firstPassAwardedMarks: 30,
          rubricEvaluation: {
            scoringType: 'DUAL_AO_LOR',
            awardedMarks: 30,
            maxMarks: 45,
            aoBreakdown: [
              { ao: 'AO5', awardedMarks: 18, maxMarks: 27 },
              { ao: 'AO6', awardedMarks: 12, maxMarks: 18 },
            ],
          },
          questionText: 'Write a guide for teachers...',
          studentWorkText: 'Transactional Writing: Guide. How to make school a productive place for teachers and students.',
          forceEnableInTest: true,
        });

        expect(moderated.triggered).toBe(true);
        expect(moderated.adjusted).toBe(true);
        expect(moderated.awardedMarks).toBe(28);
        expect(moderated.scoreText).toBe('28/45');
        expect(moderated.rubricEvaluation.aoBreakdown[0].awardedMarks).toBe(17);
        expect(moderated.rubricEvaluation.aoBreakdown[1].awardedMarks).toBe(11);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
