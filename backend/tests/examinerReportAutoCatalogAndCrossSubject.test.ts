import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { ExaminerReportParserService } from '../services/marking/ExaminerReportParserService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { UNIVERSAL_BYOMS_MARKING_USER_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { precomputePointBasedBatches } from '../services/marking/MarkingExecutor.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import * as firebaseConfig from '../config/firebase.js';

async function createTextPdfBuffer(lines: string[]): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  lines.forEach((line, idx) => {
    page.drawText(line, { x: 50, y: 780 - idx * 24, size: 12, font });
  });
  return Buffer.from(await pdfDoc.save());
}

describe('Examiner Report Auto-Catalog & Cross-Subject Pipeline Support', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    ExaminerReportParserService.clearCacheForTesting();
    QuestionDetectionService.invalidateExaminerReportsCache();
  });

  it('parseDigitalPdfExaminerReport parses digital PDFs via lite LLM (thinking=NONE), caches by SHA-256, and skips LLM on DB hit', async () => {
    const erBuf = await createTextPdfBuffer([
      'Pearson Edexcel International Advanced Level Psychology',
      'WPS03/01 January 2017 Principal Examiner Feedback',
      'Question 4: Candidates often lacked a clear concluding judgement.',
      'Question 5: Stronger responses evaluated imposed etic with supporting evidence.'
    ]);

    const findSpy = jest.spyOn(ExaminerReportParserService, 'findCatalogedExaminerReport');
    const callTextSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
      content: JSON.stringify({
        examDetails: {
          board: 'Pearson Edexcel',
          qualification: 'IAL',
          subject: 'Psychology',
          paperCode: 'WPS03/01',
          tier: 'N/A',
          paper: 'Applications of Psychology',
          exam_series: 'January 2017'
        },
        questions: {
          'Q4': {
            questionNumber: '4',
            whatWorkedWell: ['Accurate classical conditioning terminology'],
            commonPitfalls: ['Missing conclusion caps response at Level 1'],
            levelSeparators: ['Comparative judgement unlocks Level 3/4']
          },
          '5': {
            questionNumber: '5',
            commonPitfalls: ['Incomplete evaluation of imposed etic']
          }
        }
      }),
      usageTokens: 600
    } as any);

    const parsed = await ExaminerReportParserService.parseDigitalPdfExaminerReport({
      pdfBuffer: erBuf,
      originalFileName: 'WPS03_01_pef_20170301.pdf'
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.totalQuestions).toBe(2);
    expect(parsed!.questions['4'].commonPitfalls).toContain('Missing conclusion caps response at Level 1');
    expect(callTextSpy).toHaveBeenCalledTimes(1);
    expect(callTextSpy.mock.calls[0][2]).toBe('lite');
    expect(callTextSpy.mock.calls[0][6]).toBe('NONE');

    // Second call hits SHA-256 memory cache (0 extra LLM calls)
    const cached = await ExaminerReportParserService.parseDigitalPdfExaminerReport({
      pdfBuffer: erBuf,
      originalFileName: 'renamed.pdf'
    });
    expect(cached!.totalQuestions).toBe(2);
    expect(callTextSpy).toHaveBeenCalledTimes(1);

    // Different PDF with DB cache hit -> skips LLM completely
    ExaminerReportParserService.clearCacheForTesting();
    findSpy.mockResolvedValueOnce({
      ...parsed!,
      _fromDbCache: true
    });
    const dbHit = await ExaminerReportParserService.parseDigitalPdfExaminerReport({
      pdfBuffer: erBuf,
      fallbackExamDetails: { board: 'Pearson Edexcel', paperCode: 'WPS03/01', exam_series: 'January 2017' }
    });
    expect(dbHit?._fromDbCache).toBe(true);
    expect(callTextSpy).toHaveBeenCalledTimes(1);
  });

  it('persistOfficialExaminerReportIfEligible writes admin-compatible schema, preserves curated admin docs, and rejects unofficial reports', async () => {
    const writtenDocs: Record<string, any> = {};
    const mockDb = {
      collection: (name: string) => ({
        doc: (id: string) => ({
          get: async () => {
            const data = writtenDocs[`${name}/${id}`];
            return { exists: Boolean(data), data: () => data };
          },
          set: async (data: any) => {
            writtenDocs[`${name}/${id}`] = data;
          }
        })
      })
    };
    jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(mockDb as any);

    const officialReport = {
      examDetails: {
        board: 'Pearson Edexcel',
        qualification: 'IAL',
        subject: 'Psychology',
        paperCode: 'WPS03/01',
        tier: 'N/A',
        paper: 'Applications of Psychology',
        exam_series: 'January 2017'
      },
      questions: {
        '4': { questionNumber: '4', commonPitfalls: ['Missing conclusion'] },
        '5': { questionNumber: '5', commonPitfalls: ['No final judgement'] }
      },
      totalQuestions: 2
    };

    const docId = await ExaminerReportParserService.persistOfficialExaminerReportIfEligible(officialReport, {
      userId: 'u1',
      sessionId: 's1',
      sourceFileName: 'WPS03_01_pef_20170301.pdf'
    });
    expect(docId).toBe('official_examiner_report_pearson_edexcel_wps03_01_winter_2017');
    const saved = writtenDocs[`examinerReports/${docId}`];
    expect(saved.persistenceType).toBe('auto');
    expect(saved.isAutoPersisted).toBe(true);
    expect(saved.totalQuestions).toBe(2);
    expect(saved.examDetails.paperCode).toBe('WPS03/01');

    // Curated/admin doc (without persistenceType='auto') MUST NOT be overwritten
    const curatedData = { ...saved, persistenceType: 'admin', isAutoPersisted: false, questions: { '4': { questionNumber: '4', commonPitfalls: ['CURATED'] } } };
    writtenDocs[`examinerReports/${docId}`] = curatedData;
    await ExaminerReportParserService.persistOfficialExaminerReportIfEligible({
      ...officialReport,
      questions: { ...officialReport.questions, '14': { questionNumber: '14', commonPitfalls: ['New'] } },
      totalQuestions: 3
    });
    expect(writtenDocs[`examinerReports/${docId}`].questions['4'].commonPitfalls).toEqual(['CURATED']);

    // Unofficial board rejected
    const rejected = await ExaminerReportParserService.persistOfficialExaminerReportIfEligible({
      ...officialReport,
      examDetails: { ...officialReport.examDetails, board: 'Custom Practice' }
    });
    expect(rejected).toBeNull();
  });

  it('QuestionDetectionService.matchMarkingSchemeWithExamPaper attaches external examinerReport to composite multi-part questions', () => {
    const svc = QuestionDetectionService.getInstance() as any;
    const match = svc.matchMarkingSchemeWithExamPaper(
      {
        questionNumber: '2',
        board: 'Pearson Edexcel',
        paperCode: 'WPS03/01',
        examSeries: 'January 2017'
      },
      {
        id: 'ms_wps03',
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WPS03/01',
          exam_series: 'January 2017'
        },
        questions: {
          '2a': { marks: [{ mark: 'AO3' }] },
          '2b': { marks: [{ mark: 'AO1' }] }
        }
      },
      [
        {
          examDetails: {
            board: 'Pearson Edexcel',
            paperCode: 'WPS03-01', // hyphenated variant tests normalization
            exam_series: 'January 2017'
          },
          questions: {
            '2': { questionNumber: '2', commonPitfalls: ['Students reversed Condition A and B'] }
          }
        }
      ]
    );
    expect(match).not.toBeNull();
    expect(match.questionMarks.isComposite).toBe(true);
    expect(match.questionMarks.examinerReport).toEqual({
      questionNumber: '2',
      commonPitfalls: ['Students reversed Condition A and B']
    });
  });

  it('UNIVERSAL_BYOMS_MARKING_USER_PROMPT, generateFromOCR (Maths & Universal), and precomputePointBasedBatches inject Examiner Report only when present', async () => {
    const withEr = UNIVERSAL_BYOMS_MARKING_USER_PROMPT(
      '4',
      '[4] [MAX SCORE: 8]',
      'Student essay',
      [],
      'Evaluate learning theories.',
      undefined,
      '',
      'Psychology',
      '- **Common Pitfalls**:\n  * Missing conclusion'
    );
    expect(withEr).toContain('## CHIEF EXAMINER REPORT INSIGHTS (APPLY STRICTLY)');
    expect(withEr).toContain('Missing conclusion');

    const withoutEr = UNIVERSAL_BYOMS_MARKING_USER_PROMPT(
      '4',
      '[4] [MAX SCORE: 8]',
      'Student essay',
      [],
      'Evaluate learning theories.',
      undefined,
      '',
      'Psychology'
    );
    expect(withoutEr).not.toContain('CHIEF EXAMINER REPORT INSIGHTS');

    const capturedPrompts: string[] = [];
    jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys: any, userPrompt: any) => {
      capturedPrompts.push(String(userPrompt));
      if (capturedPrompts.length === 1) {
        return {
          content: JSON.stringify({
            questionNumber: '1',
            annotations: [
              { action: 'tick', text: 'M1', line_id: 'p0_q1_line_1', linked_ocr_id: 'p0_ocr_1', subQuestion: '1', reasoning: 'Correct' }
            ],
            studentScore: { awardedMarks: 1, totalMarks: 2, scoreText: '1/2' }
          }),
          usageTokens: 100
        } as any;
      }
      return {
        content: JSON.stringify({
          results: [
            { qn: '1', s: [1, 2], qMax: 2, an: [{ a: 'tick', t: '+1', l: 'p0_q1_line_1', o: 'p0_ocr_1', q: '1', r: 'Correct' }] },
            { qn: '2', s: [1, 2], qMax: 2, an: [{ a: 'tick', t: '+1', l: 'p0_q2_line_1', o: 'p0_ocr_2', q: '2', r: 'Correct' }] }
          ]
        }),
        usageTokens: 100
      } as any;
    });

    // Maths generateFromOCR with examinerReport
    await MarkingInstructionService.generateFromOCR(
      'fast' as any,
      'x = 5',
      {
        questionNumber: '1',
        totalMarks: 2,
        marks: [{ mark: 'M1', answer: 'x = 5' }],
        examinerReport: { commonPitfalls: ['Forgot negative root'] }
      } as any,
      { subject: 'Mathematics', paperCode: '1MA1/1H' },
      'Solve x^2 = 25',
      [{ id: 'p0_ocr_1', text: 'x = 5', pageIndex: 0 }],
      '[ID: p0_q1_line_1] x = 5',
      '1',
      undefined,
      undefined,
      'data:image/jpeg;base64,AAAA',
      ['data:image/jpeg;base64,AAAA'],
      undefined,
      [0]
    );
    expect(capturedPrompts[0]).toContain('## CHIEF EXAMINER REPORT INSIGHTS');
    expect(capturedPrompts[0]).toContain('Forgot negative root');

    // Batched point-based marking includes ## EXAMINER REPORT NOTES
    const prevFlag = process.env.FORCE_POINT_BASED_BATCH_MARKING;
    process.env.FORCE_POINT_BASED_BATCH_MARKING = 'true';
    try {
      await precomputePointBasedBatches(
        [
          {
            questionNumber: '1',
            questionText: 'Define ZPD.',
            sourcePages: [0],
            imageData: 'data:image/jpeg;base64,AAAA',
            images: ['data:image/jpeg;base64,AAAA'],
            classificationStudentWork: '[ID: p0_q1_line_1] Difference with help',
            mathBlocks: [{ id: 'p0_ocr_1', pageIndex: 0, text: 'Difference with help' }],
            markingScheme: {
              questionMarks: { marks: [{ mark: 'AO1', answer: 'With help' }] },
              totalMarks: 2,
              subject: 'Psychology',
              examinerReport: { commonPitfalls: ['Be specific about assistance'] }
            }
          } as any,
          {
            questionNumber: '2',
            questionText: 'State mode.',
            sourcePages: [1],
            imageData: 'data:image/jpeg;base64,BBBB',
            images: ['data:image/jpeg;base64,BBBB'],
            classificationStudentWork: '[ID: p1_q2_line_1] 4',
            mathBlocks: [{ id: 'p1_ocr_2', pageIndex: 1, text: '4' }],
            markingScheme: {
              questionMarks: { marks: [{ mark: 'AO2', answer: '4' }] },
              totalMarks: 2,
              subject: 'Psychology'
            }
          } as any
        ],
        'gemini-helium' as any
      );
      expect(capturedPrompts[1]).toContain('## EXAMINER REPORT NOTES');
      expect(capturedPrompts[1]).toContain('Be specific about assistance');
    } finally {
      if (prevFlag === undefined) delete process.env.FORCE_POINT_BASED_BATCH_MARKING;
      else process.env.FORCE_POINT_BASED_BATCH_MARKING = prevFlag;
    }
  });
});
