import { describe, it, expect } from '@jest/globals';
import {
  resolveAnnotationSubQuestionLabel,
  parseCanonicalQuestionId,
  parseAwardedMarkValue,
  computeBucketEffectiveMarkValues,
  inferExamBoardFromCode,
  inferSubjectFromCode,
  isBuiltInOfficialSupportedPaper,
  canonicalizeExamSeries,
  areExamSeriesEquivalent,
  evaluateMarkSchemeProvenance,
  isArchiveHostWatermarkOnly,
} from '../domain/curriculum/index.js';

describe('Domain Curriculum Foundation (Registry, Canonical IDs, Mark Codes & Provenance)', () => {
  describe('CanonicalQuestionId & standalone question preservation', () => {
    it('keeps standalone questions ("1", "6", "9") intact instead of turning them into "1.1", "6.6", "9.9"', () => {
      expect(resolveAnnotationSubQuestionLabel('1', '1', { subQuestionMaxScores: {} })).toBe('1');
      expect(resolveAnnotationSubQuestionLabel('6', '6', { subQuestionMaxScores: {} })).toBe('6');
      expect(resolveAnnotationSubQuestionLabel('9', '9', { subQuestionMaxScores: {} })).toBe('9');
    });

    it('preserves genuine AQA decimal sub-questions ("1.1") when decimal siblings exist in scheme', () => {
      expect(
        resolveAnnotationSubQuestionLabel('1', '1', {
          subQuestionMaxScores: { '1.1': 2, '1.2': 3 },
        })
      ).toBe('1.1');
      expect(resolveAnnotationSubQuestionLabel('5', '.2', {})).toBe('5.2');
    });

    it('parses nested Roman and section-prefixed question identifiers cleanly', () => {
      const parsed = parseCanonicalQuestionId('13(a)(ii)');
      expect(parsed.canonicalKey).toBe('13aii');
      expect(parsed.baseNumber).toBe('13');
      expect(parsed.subParts).toEqual(['a', 'ii']);

      const dotted = parseCanonicalQuestionId('13a.i');
      expect(dotted.canonicalKey).toBe('13ai');

      const sectioned = parseCanonicalQuestionId('Section B Q4(a)');
      expect(sectioned.section).toBe('B');
      expect(sectioned.baseNumber).toBe('4');
    });
  });

  describe('MarkCodeParser across UK, CIE, IB, SQA & AP® FRQ conventions', () => {
    it('parses dependent M-marks (dM1, depM1), AP® FRQ points (+1, 1 pt), and multi-mark B2/A2 accurately', () => {
      expect(parseAwardedMarkValue('dM1', 'tick')).toBe(1);
      expect(parseAwardedMarkValue('depM1', 'tick')).toBe(1);
      expect(parseAwardedMarkValue('+1', 'tick')).toBe(1);
      expect(parseAwardedMarkValue('2 pts', 'tick')).toBe(2);
      expect(parseAwardedMarkValue('B2', 'tick')).toBe(2);
      expect(parseAwardedMarkValue('[AO5 L3]', 'tick')).toBe(1);
      expect(parseAwardedMarkValue('B0', 'cross')).toBe(0);
    });

    it('distinguishes CIE sequential ordinal codes (M1 + M2 = 1+1) from lone official Maths B2 overflow', () => {
      const cieAnns = [
        { action: 'tick', text: 'M1' },
        { action: 'tick', text: 'M2' },
      ];
      const cieMap = computeBucketEffectiveMarkValues(cieAnns, 2);
      expect(cieMap.get(cieAnns[0])).toBe(1);
      expect(cieMap.get(cieAnns[1])).toBe(1);

      const loneB2 = [{ action: 'tick', text: 'B2' }];
      const mathsMap = computeBucketEffectiveMarkValues(loneB2, 1);
      expect(mathsMap.get(loneB2[0])).toBe(2);
    });
  });

  describe('BoardAndSubjectRegistry & Canonical Exam Series', () => {
    it('recognizes UK GCSE/A-Level, CIE O-Level/IGCSE/IAL, and SQA National 5 paper codes', () => {
      expect(inferExamBoardFromCode('2210/12')).toBe('CIE');
      expect(inferSubjectFromCode('2210/12')).toBe('Computer Science');
      expect(inferExamBoardFromCode('4EA1/01')).toBe('Pearson Edexcel');
      expect(inferSubjectFromCode('4EA1/01')).toBe('English Language');
      expect(inferExamBoardFromCode('9MA0/02')).toBe('Pearson Edexcel');
      expect(inferSubjectFromCode('9MA0/02')).toBe('Mathematics');
      expect(inferExamBoardFromCode('X847/75')).toBe('SQA');

      expect(isBuiltInOfficialSupportedPaper('9MA0/02')).toBe(true);
      expect(isBuiltInOfficialSupportedPaper('4EA1/01')).toBe(true);
      expect(isBuiltInOfficialSupportedPaper('2210/12')).toBe(false);
    });

    it('canonicalizes equivalent exam sittings ("May 2025", "June 2025", "May/June 2025", "2606")', () => {
      expect(areExamSeriesEquivalent('May 2025', 'June 2025')).toBe(true);
      expect(areExamSeriesEquivalent('May/June 2025', 'June 2025')).toBe(true);
      expect(areExamSeriesEquivalent('October/November 2023', 'November 2023')).toBe(true);
      expect(canonicalizeExamSeries('2606').canonicalSittingKey).toBe('summer-2026');
    });
  });

  describe('ProvenanceGuard', () => {
    it('accepts official Edexcel 9MA0-02 June 2026 mark scheme independently of student lined paper', () => {
      const check = evaluateMarkSchemeProvenance({
        parsedScheme: {
          examDetails: {
            board: 'Pearson Edexcel',
            subject: 'Mathematics',
            paperCode: '9MA0/02',
            exam_series: 'June 2026',
          },
          documentCompleteness: { isComplete: true },
        },
        schemeFileNames: ['2606 9MA0-02 A Level Pure Mathematics - June 2026 mark scheme (PDF).pdf'],
      });
      expect(check.isOfficialScheme).toBe(true);
    });

    it('treats cambridgeassistant.com and PapaCambridge watermarks as archive hosts rather than synthetic practice papers', () => {
      expect(isArchiveHostWatermarkOnly('Cambridge Assistant cambridgeassistant.com')).toBe(true);
      expect(isArchiveHostWatermarkOnly('PapaCambridge.com')).toBe(true);
      expect(isArchiveHostWatermarkOnly('Predicted Paper by SaveMyExams')).toBe(false);
    });
  });
});
