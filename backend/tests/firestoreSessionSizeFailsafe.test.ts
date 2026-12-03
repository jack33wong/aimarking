import {
  buildCompactDetectedQuestion,
  buildLastMessagePreview,
  trimFirestoreSessionPayload
} from '../services/firestoreService.js';

function makeSyntheticRubric(count: number = 10) {
  const rubric: any[] = [];
  for (let i = 1; i <= count; i++) {
    rubric.push({
      mark: `M${i}`,
      value: 1,
      guidance: 'Method: Correct approach, substitution, or rearrangement.',
      comments: 'Method mark',
      notes: 'Method',
      details: 'Method'
    });
    rubric.push({
      mark: `A${i}`,
      value: 1,
      guidance: 'Accuracy: Correct final answer or intermediate precision.',
      comments: 'Accuracy mark',
      notes: 'Accuracy',
      details: 'Accuracy'
    });
    rubric.push({
      mark: `B${i}`,
      value: 1,
      guidance: 'Independent: Correct statement, definition, or property.',
      comments: 'Independent mark',
      notes: 'Independent',
      details: 'Independent'
    });
  }
  return rubric;
}

function makeBloatedGenericQuestions(total: number = 49) {
  const rubric = makeSyntheticRubric(10);
  return Array.from({ length: total }, (_, idx) => {
    const qNum = `${Math.floor(idx / 5) + 1}.${(idx % 5) + 1}`;
    return {
      questionNumber: qNum,
      questionText: `Question ${qNum}: A student investigated how current varies with potential difference across a diode. `.repeat(4),
      extractedQuestionText: `Question ${qNum}: A student investigated how current varies with potential difference across a diode. `.repeat(4),
      marks: 3,
      markingScheme: '',
      sourceImageIndex: idx % 40,
      detection: {
        found: false,
        match: {
          board: 'AQA',
          paperCode: '8463/1H',
          questionNumber: qNum,
          marks: 3,
          isGeneric: true,
          markingScheme: {
            questionMarks: {
              marks: rubric,
              subQuestionMarks: { [qNum]: rubric }
            },
            generalMarkingGuidance: 'NO OFFICIAL MARKING SCHEME AVAILABLE (GENERIC MODE). '.repeat(12)
          }
        }
      }
    };
  });
}

describe('Firestore 1MB session persistence failsafe (Generic Question Mode)', () => {
  it('buildCompactDetectedQuestion compacts root questions[] and strips heavy detection payloads', () => {
    const questions = makeBloatedGenericQuestions(49);
    const fullDetectedQuestion = {
      found: false,
      multipleExamPapers: false,
      multipleQuestions: true,
      totalMarks: 0,
      examPapers: [],
      questions
    };

    const rawBytes = Buffer.byteLength(JSON.stringify(fullDetectedQuestion), 'utf8');
    expect(rawBytes).toBeGreaterThan(500_000);

    const compact = buildCompactDetectedQuestion(fullDetectedQuestion);
    const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8');

    expect(compactBytes).toBeLessThan(10_000);
    expect(compact.questions).toHaveLength(49);
    expect(compact.questions[0].questionNumber).toBe('1.1');
    expect(compact.questions[0].marks).toBe(3);
    expect(compact.questions[0].detection).toEqual({ found: false });
    expect((compact.questions[0].detection as any).match).toBeUndefined();
    expect((compact.questions[0] as any).questionText).toBeUndefined();
  });

  it('buildLastMessagePreview truncates large HTML responses', () => {
    const largeHtml = '<div class="model_answer"><p>Answer point</p></div>'.repeat(700);
    const preview = buildLastMessagePreview({
      role: 'assistant',
      content: largeHtml,
      timestamp: '2026-12-03T09:47:16.000Z'
    });

    expect(preview.content.length).toBeLessThanOrEqual(503);
    expect(preview.content.endsWith('...')).toBe(true);
    expect(preview.role).toBe('assistant');
  });

  it('trimFirestoreSessionPayload shrinks a >1.1MB 49-question Generic Mode session well under Firestore 1MiB limit', () => {
    const questions = makeBloatedGenericQuestions(49);
    const largeHtml = '<div class="model_answer"><p>Model answer HTML</p></div>'.repeat(600);
    const detectedQuestion = {
      found: false,
      multipleExamPapers: false,
      multipleQuestions: true,
      totalMarks: 0,
      examPapers: [],
      questions
    };

    const payload: any = {
      id: 'sub-1796291015572-19b4f6',
      userId: 'user-1',
      detectedQuestion: JSON.parse(JSON.stringify(detectedQuestion)),
      lastMessagePreview: { role: 'assistant', content: largeHtml, timestamp: '2026-12-03T09:47:16.000Z' },
      unifiedMessages: [
        { role: 'user', content: 'I have uploaded 1 file(s) for analysis.' },
        {
          role: 'assistant',
          content: largeHtml,
          detectedQuestion: JSON.parse(JSON.stringify(detectedQuestion)),
          markingContext: {
            questionResults: questions.map(q => ({
              number: q.questionNumber,
              text: q.questionText,
              scheme: '',
              totalMarks: q.marks,
              earnedMarks: 0,
              hasScheme: false,
              pageIndex: q.sourceImageIndex
            }))
          }
        }
      ]
    };

    const beforeBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    expect(beforeBytes).toBeGreaterThan(1_048_576);

    const { byteSize, heavyData, strippedCount } = trimFirestoreSessionPayload(payload);

    expect(strippedCount).toBeGreaterThan(0);
    expect(Object.keys(heavyData).length).toBeGreaterThan(0);
    expect(byteSize).toBeLessThan(850_000);
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThan(850_000);
    // Downstream consumers still see detection.found === false on message questions
    expect(payload.unifiedMessages[1].detectedQuestion.questions[0].detection).toEqual({ found: false });
    expect(payload.lastMessagePreview.content.length).toBeLessThanOrEqual(503);
  });

  it('trimFirestoreSessionPayload respects existingBaseBytes for incremental addMessageToUnifiedSession updates', () => {
    const questions = makeBloatedGenericQuestions(49);
    const updateData: any = {
      unifiedMessages: [
        {
          role: 'assistant',
          content: 'Model answer',
          detectedQuestion: {
            found: false,
            examPapers: [],
            questions
          }
        }
      ],
      detectedQuestion: {
        found: false,
        examPapers: [],
        questions: JSON.parse(JSON.stringify(questions))
      }
    };

    const { byteSize, strippedCount } = trimFirestoreSessionPayload(updateData, 50_000);
    expect(strippedCount).toBeGreaterThan(0);
    expect(byteSize).toBeLessThan(850_000);
  });
});
