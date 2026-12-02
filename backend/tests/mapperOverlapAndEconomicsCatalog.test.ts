import { test } from '@jest/globals';
import assert from 'node:assert/strict';
import { ClassificationMapper, type PageMap } from '../services/marking/ClassificationMapper.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { buildUnattemptedQuestionResult } from '../services/marking/MarkingExecutor.js';
import { ModelProvider } from '../utils/ModelProvider.js';

test('ClassificationMapper.reconcileBucketOverlaps propagates canonical 12e across overlap and continuation page 3', () => {
  const batch4: PageMap[] = [
    { pageIndex: 31, questions: [], flatQuestions: [], category: 'metadata' },
    { pageIndex: 32, questions: [{ questionNumber: '12', subQuestions: ['e'] }], flatQuestions: ['12e'], category: 'questionAnswer' },
    { pageIndex: 33, questions: [{ questionNumber: '12', subQuestions: ['e'] }], flatQuestions: ['12e'], category: 'questionAnswer' },
  ];
  const batch5: PageMap[] = [
    { pageIndex: 32, questions: [{ questionNumber: '2', subQuestions: ['e'] }], flatQuestions: ['2e'], category: 'questionAnswer' },
    { pageIndex: 33, questions: [{ questionNumber: '2', subQuestions: ['e'] }], flatQuestions: ['2e'], category: 'questionAnswer' },
    { pageIndex: 34, questions: [{ questionNumber: '2', subQuestions: ['e'] }], flatQuestions: ['2e'], category: 'questionAnswer' },
    { pageIndex: 35, questions: [{ questionNumber: '14' }], flatQuestions: ['14'], category: 'questionAnswer' },
    { pageIndex: 36, questions: [{ questionNumber: '14' }], flatQuestions: ['14'], category: 'questionAnswer' },
  ];

  ClassificationMapper.reconcileBucketOverlaps([batch4, batch5], 'Questions 12e and 14');

  // Overlap pages + continuation page 34 in batch 5 are all reconciled to 12e
  assert.deepEqual(batch5[0].flatQuestions, ['12e']);
  assert.deepEqual(batch5[1].flatQuestions, ['12e']);
  assert.deepEqual(batch5[2].flatQuestions, ['12e']);
  assert.deepEqual(batch5[2].questions, [{ questionNumber: '12', subQuestions: ['e'] }]);

  // Subsequent Q14 pages remain completely untouched
  assert.deepEqual(batch5[3].flatQuestions, ['14']);
  assert.deepEqual(batch5[4].flatQuestions, ['14']);
});

test('ClassificationMapper.reconcileBucketOverlaps leaves unrelated non-digit-drop labels untouched when no scope is set', () => {
  const batch1: PageMap[] = [
    { pageIndex: 8, questions: [{ questionNumber: '5', subQuestions: ['a'] }], flatQuestions: ['5a'], category: 'questionAnswer' },
  ];
  const batch2: PageMap[] = [
    { pageIndex: 8, questions: [{ questionNumber: '6', subQuestions: ['b'] }], flatQuestions: ['6b'], category: 'questionAnswer' },
    { pageIndex: 9, questions: [{ questionNumber: '6', subQuestions: ['b'] }], flatQuestions: ['6b'], category: 'questionAnswer' },
  ];

  ClassificationMapper.reconcileBucketOverlaps([batch1, batch2]);

  assert.deepEqual(batch1[0].flatQuestions, ['5a']);
  assert.deepEqual(batch2[0].flatQuestions, ['6b']);
  assert.deepEqual(batch2[1].flatQuestions, ['6b']);
});

test('MarkingSchemeParserService recognizes Economics as multi-option while keeping Maths & English Language strict', () => {
  assert.equal(MarkingSchemeParserService.isMultiOptionPaperSubject('Economics', 'WEC11/01'), true);
  assert.equal(MarkingSchemeParserService.isMultiOptionPaperSubject('Business', 'WBS11/01'), true);
  assert.equal(MarkingSchemeParserService.isMultiOptionPaperSubject('Mathematics', '1MA1/1H'), false);
  assert.equal(MarkingSchemeParserService.isMultiOptionPaperSubject('English Language', '8700/1'), false);
  assert.equal(MarkingSchemeParserService.isMultiOptionPaperSubject('Physics', '8463/1H'), false);
});

test('MarkingSchemeParserService.assessSchemeCompleteness accepts complete Edexcel WEC11/01 (100 option marks vs 80 paper total)', () => {
  const mkQ = (totalMarks: number) => ({
    totalMarks,
    marks: Array.from({ length: totalMarks }, () => ({ mark: 'K1', criterion: 'Valid point' })),
  });
  const parsedEconScheme = {
    examDetails: {
      board: 'Pearson Edexcel',
      subject: 'Economics',
      paperCode: 'WEC11/01',
      totalMarks: 80,
    },
    documentCompleteness: { isComplete: true },
    questions: {
      '1': mkQ(1),
      '2': mkQ(1),
      '3': mkQ(1),
      '4': mkQ(1),
      '5': mkQ(1),
      '6': mkQ(1),
      '7': mkQ(4),
      '8': mkQ(4),
      '9': mkQ(4),
      '10': mkQ(4),
      '11': mkQ(4),
      '12a': mkQ(2),
      '12b': mkQ(4),
      '12c': mkQ(6),
      '12d': mkQ(8),
      '12e': mkQ(14),
      '13': mkQ(20),
      '14': mkQ(20),
    },
  };

  const econCheck = MarkingSchemeParserService.assessSchemeCompleteness(parsedEconScheme, 80);
  assert.equal(econCheck.isComplete, true, `Expected Economics WEC11/01 to pass completeness, got reasons: ${econCheck.reasons.join('; ')}`);
  assert.equal(econCheck.schemeTotalMarks, 100);
  assert.equal(econCheck.expectedTotalMarks, 80);

  // Same mismatch on Mathematics MUST still fail strictly
  const parsedMathsScheme = {
    ...parsedEconScheme,
    examDetails: { board: 'Pearson Edexcel', subject: 'Mathematics', paperCode: '1MA1/1H', totalMarks: 80 },
  };
  const mathsCheck = MarkingSchemeParserService.assessSchemeCompleteness(parsedMathsScheme, 80);
  assert.equal(mathsCheck.isComplete, false);
});

test('MarkingInstructionService.generateFromOCR retries once with maxOutputTokens=32768 and thinking=LOW when MAX_TOKENS truncates before annotations', async () => {
  const originalCallGeminiChat = ModelProvider.callGeminiChat;
  const calls: Array<{ thinkingOverride: any; callOptions: any }> = [];

  (ModelProvider as any).callGeminiChat = async (
    _sys: string,
    _user: string,
    _img: any,
    _model: any,
    _json: boolean,
    _tracker: any,
    _phase: any,
    thinkingOverride?: any,
    callOptions?: any
  ) => {
    calls.push({ thinkingOverride, callOptions });
    if (calls.length === 1) {
      return {
        content: '{"questionNumber":"12","subQuestionRubrics":{"12e":{"awardedMarks":12,"maxMarks":14',
        usageTokens: 32000,
        inputTokens: 16000,
        outputTokens: 16384,
        finishReason: 'MAX_TOKENS',
      };
    }
    return {
      content: JSON.stringify({
        questionNumber: '12',
        annotations: [
          {
            line_id: 'p0_q12_line_1',
            step_id: 'p0_q12_line_1',
            pageIndex: 0,
            subQuestion: '12e',
            student_text: 'Subsidy shifts supply right',
            action: 'tick',
            text: 'L3 KAA',
            reasoning: 'Good analysis',
            linked_ocr_id: 'p0_ocr_1',
            ocr_match_status: 'MATCHED',
          },
        ],
        studentScore: { awardedMarks: 12, totalMarks: 14, scoreText: '12/14' },
      }),
      usageTokens: 20000,
      inputTokens: 16000,
      outputTokens: 4000,
      finishReason: 'STOP',
    };
  };

  try {
    const result = await MarkingInstructionService.generateFromOCR(
      'fast' as any,
      'Subsidy shifts supply right',
      {
        questionNumber: '12',
        marks: [],
        subQuestionMarks: { '12e': [{ mark: 'L3', criterion: 'Analysis' }] },
        subQuestionMaxScores: { '12e': 14 },
        levels: [{ level: 'Level 3', marks: '7-8', descriptor: 'Clear analysis' }],
      } as any,
      { subject: 'Economics', paperCode: 'WEC11/01' },
      'Discuss the effects of a subsidy',
      [{ id: 'p0_ocr_1', text: 'Subsidy shifts supply right', pageIndex: 0 }],
      '[SUB-QUESTION 12e]\nSubsidy shifts supply right',
      '12',
      undefined,
      undefined,
      'data:image/jpeg;base64,AAAA',
      ['data:image/jpeg;base64,AAAA'],
      undefined,
      [0],
      { '12e': [0] }
    );

    assert.equal(calls.length, 2, 'Expected exactly 1 dynamic retry after MAX_TOKENS truncation');
    assert.equal(calls[0].thinkingOverride, 'MEDIUM');
    assert.equal(calls[0].callOptions, undefined);
    assert.equal(calls[1].thinkingOverride, 'LOW');
    assert.deepEqual(calls[1].callOptions, { maxOutputTokensOverride: 32768, forceThinkingLevel: true });
    assert.ok(Array.isArray(result.annotations) && result.annotations.length === 1);
  } finally {
    (ModelProvider as any).callGeminiChat = originalCallGeminiChat;
  }
});

test('buildUnattemptedQuestionResult places sub-questions on their mapped pages and spaces same-page pills without stacking', () => {
  const pageDimensions = new Map<number, { width: number; height: number }>([
    [22, { width: 1650, height: 2339 }],
    [23, { width: 1650, height: 2339 }],
    [24, { width: 1650, height: 2339 }],
    [25, { width: 1650, height: 2339 }],
  ]);
  const res = buildUnattemptedQuestionResult(
    {
      questionNumber: '8',
      sourcePages: [22, 23, 24, 25],
      subQuestionPageMap: {
        '8.1': [22],
        '8.2': [22],
        '8.3': [23],
        '8.4': [24],
        '8.5': [25],
        '8.6': [25],
      },
      pageDimensions,
      markingScheme: {
        totalMarks: 13,
        subQuestionMaxScores: { '8.1': 1, '8.2': 4, '8.3': 1, '8.4': 4, '8.5': 1, '8.6': 2 },
      },
    } as any,
    {},
    13
  );

  const bySub = new Map(res.annotations.map((a: any) => [a.subQuestion, a]));
  assert.equal(bySub.get('8.1').pageIndex, 22);
  assert.equal(bySub.get('8.2').pageIndex, 22);
  assert.equal(bySub.get('8.3').pageIndex, 23);
  assert.equal(bySub.get('8.4').pageIndex, 24);
  assert.equal(bySub.get('8.5').pageIndex, 25);
  assert.equal(bySub.get('8.6').pageIndex, 25);

  // Same-page pills (8.1 and 8.2) must NOT stack at identical Y coordinates
  assert.notEqual(bySub.get('8.1').bbox[1], bySub.get('8.2').bbox[1]);
  assert.match(bySub.get('8.1').scoreBadgeText, /^8\.1 · 0\/1$/);
  assert.match(bySub.get('8.2').scoreBadgeText, /^8\.2 · 0\/4$/);
  // Single-pill page (8.3) sits cleanly in the lower answer area (> 60% height)
  assert.ok(bySub.get('8.3').bbox[1] > 2339 * 0.6);
});
