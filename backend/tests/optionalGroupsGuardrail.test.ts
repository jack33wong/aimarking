import {
  calculateOverallScore,
  extractOptionalGroupsFromClassification
} from '../services/marking/MarkingHelpers.js';
import { normalizeOptionalGroups } from '../services/marking/ClassificationService.js';
import { isPdfUploadedFile } from '../services/marking/PreInspectService.js';

describe('Classification optionalGroups guardrail & misnamed PDF detection', () => {
  describe('normalizeOptionalGroups & extractOptionalGroupsFromClassification', () => {
    it('normalizes compact and verbose optional group payloads and rejects invalid entries', () => {
      const normalized = normalizeOptionalGroups([
        { qs: ['Q6', 'Question 7', '6'], ch: 1 },
        { questions: ['8', '9', '10'], choose: 2 },
        { qs: ['11'], ch: 1 },          // invalid: < 2 questions
        { qs: ['12', '13'], ch: 2 },    // invalid: choose >= length
        { qs: ['14', '15'], ch: 0 }     // invalid: choose < 1
      ]);

      expect(normalized).toEqual([
        { questions: ['6', '7'], choose: 1 },
        { questions: ['8', '9', '10'], choose: 2 }
      ]);
    });

    it('deduplicates identical optional groups reported across multiple pages', () => {
      const groups = extractOptionalGroupsFromClassification([
        { result: { optionalGroups: [{ questions: ['6', '7'], choose: 1 }] } },
        { result: { optionalGroups: [{ questions: ['7', '6'], choose: 1 }] } }
      ]);

      expect(groups).toEqual([{ questions: ['6', '7'], choose: 1 }]);
    });
  });

  describe('calculateOverallScore with optionalGroups guardrail', () => {
    const paper4EA1Results: any[] = [
      { questionNumber: '1', score: { awardedMarks: 2, totalMarks: 2 } },
      { questionNumber: '2', score: { awardedMarks: 4, totalMarks: 4 } },
      { questionNumber: '3', score: { awardedMarks: 5, totalMarks: 5 } },
      { questionNumber: '4', score: { awardedMarks: 9, totalMarks: 12 } },
      { questionNumber: '5', score: { awardedMarks: 0, totalMarks: 22 } },
      { questionNumber: '6', score: { awardedMarks: 0, totalMarks: 45 }, annotations: [{ action: 'not_attempted' }] },
      { questionNumber: '7', score: { awardedMarks: 0, totalMarks: 45 }, annotations: [{ action: 'not_attempted' }] }
    ];

    it('computes 20/90 (not 20/135) for 4EA1/01R even when front cover is missing (authoritativePaperTotalMarks = null)', () => {
      const res = calculateOverallScore(
        paper4EA1Results,
        undefined,
        null,
        [{ questions: ['6', '7'], choose: 1 }]
      );

      expect(res.overallScore).toBe(20);
      expect(res.totalPossibleScore).toBe(90);
      expect(res.overallScoreText).toBe('20/90');
    });

    it('computes 30/45 on a partial upload containing only Section B (Q6 attempted, Q7 unattempted, no cover)', () => {
      const sectionBOnly: any[] = [
        { questionNumber: '6', score: { awardedMarks: 30, totalMarks: 45 }, annotations: [{ action: 'tick' }] },
        { questionNumber: '7', score: { awardedMarks: 0, totalMarks: 45 }, annotations: [{ action: 'not_attempted' }] }
      ];

      const res = calculateOverallScore(
        sectionBOnly,
        undefined,
        null,
        [{ questions: ['6', '7'], choose: 1 }]
      );

      expect(res.overallScore).toBe(30);
      expect(res.totalPossibleScore).toBe(45);
      expect(res.overallScoreText).toBe('30/45');
    });

    it('does not deduct when only 1 question from an optional group is present in the upload', () => {
      const singleOptional: any[] = [
        { questionNumber: '6', score: { awardedMarks: 30, totalMarks: 45 } }
      ];

      const res = calculateOverallScore(
        singleOptional,
        undefined,
        null,
        [{ questions: ['6', '7'], choose: 1 }]
      );

      expect(res.overallScore).toBe(30);
      expect(res.totalPossibleScore).toBe(45);
    });

    it('handles multi-part sub-questions inside optional groups (e.g. Q8a+8b vs Q9a+9b, choose 1)', () => {
      const results: any[] = [
        { questionNumber: '8a', score: { awardedMarks: 4, totalMarks: 6 }, annotations: [{ action: 'tick' }] },
        { questionNumber: '8b', score: { awardedMarks: 8, totalMarks: 14 }, annotations: [{ action: 'tick' }] },
        { questionNumber: '9a', score: { awardedMarks: 0, totalMarks: 6 }, annotations: [{ action: 'not_attempted' }] },
        { questionNumber: '9b', score: { awardedMarks: 0, totalMarks: 14 }, annotations: [{ action: 'not_attempted' }] }
      ];

      const res = calculateOverallScore(
        results,
        undefined,
        null,
        [{ questions: ['8', '9'], choose: 1 }]
      );

      expect(res.overallScore).toBe(12);
      expect(res.totalPossibleScore).toBe(20);
    });

    it('does not produce impossible score (>100%) if student answered both optional questions above adjusted cap', () => {
      const answeredBoth: any[] = [
        { questionNumber: '6', score: { awardedMarks: 30, totalMarks: 45 }, annotations: [{ action: 'tick' }] },
        { questionNumber: '7', score: { awardedMarks: 25, totalMarks: 45 }, annotations: [{ action: 'tick' }] }
      ];

      const res = calculateOverallScore(
        answeredBoth,
        undefined,
        null,
        [{ questions: ['6', '7'], choose: 1 }]
      );

      expect(res.overallScore).toBe(55);
      expect(res.totalPossibleScore).toBe(90);
    });
  });

  describe('isPdfUploadedFile (%PDF- magic byte detection)', () => {
    it('detects a PDF misnamed with a .png extension and image/png mimetype', () => {
      const misnamedPdf = {
        originalname: '4ea1-01r-que-20230606.png',
        mimetype: 'image/png',
        buffer: Buffer.from('%PDF-1.7\n1 0 obj\n', 'ascii')
      };

      expect(isPdfUploadedFile(misnamedPdf)).toBe(true);
    });

    it('returns false for an actual PNG image buffer', () => {
      const realPng = {
        originalname: 'page1.png',
        mimetype: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      };

      expect(isPdfUploadedFile(realPng)).toBe(false);
    });
  });
});
