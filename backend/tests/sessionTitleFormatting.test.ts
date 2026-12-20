import {
  formatRejectionTitle,
  generateGenericTitleFromText,
  sanitizePaperCodeForTitle,
  stripLatexAndMathForTitle
} from '../utils/TextNormalizationUtils.js';
import { generateSessionTitleFromDetectionResults } from '../services/marking/questionDetectionService.js';
import { generateSessionTitle } from '../services/marking/MarkingHelpers.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { extractPaperCodeFromHint } from '../services/marking/stages/IntakePreFlightStage.js';
import { extractQualTierAndPaperNumberFromGeometry } from '../domain/curriculum/index.js';
import { resolveSubjectProfile } from '../config/subjectProfiles.js';
import { ExamReferenceService } from '../services/ExamReferenceService.js';
import modelAnswerHtmlSystemPrompt from '../config/prompts/model_answer_html_system_prompt.js';

describe('Session Title & Canonical Formatting', () => {
  it('preserves readable inline math while rejecting pure-math-only stems without date fallback', () => {
    expect(stripLatexAndMathForTitle('\\mathrm{f}(x) = \\frac{2 + 11x}{(1 + x)(2 + 5x)}')).toBe('');
    expect(generateGenericTitleFromText('\\mathrm{f}(x) = \\frac{2 + 11x}{(1 + x)(2 + 5x)}', 'Marking'))
      .toBe('Untitled Paper');
    expect(generateGenericTitleFromText('\\mathrm{f}(x) = \\frac{2 + 11x}{(1 + x)(2 + 5x)}', 'Marking', 48, { subject: 'Maths' }))
      .toBe('Maths Practice');

    expect(stripLatexAndMathForTitle('$A$ and $B$ are points on the circumference of a circle.'))
      .toBe('A and B are points on the circumference of a circle');
    expect(generateGenericTitleFromText('$A$ and $B$ are points on the circumference of a circle.', 'Marking'))
      .toBe('A and B are points on the circumference of a…');

    expect(stripLatexAndMathForTitle('Write \\mathrm{f}(x) in partial fraction form.'))
      .toBe('Write f(x) in partial fraction form');
    expect(generateGenericTitleFromText('Write \\mathrm{f}(x) in partial fraction form.', 'Marking'))
      .toBe('Write f(x) in partial fraction form');
  });

  it('sanitizes raw paper codes and filename artifacts', () => {
    expect(sanitizePaperCodeForTitle('9MA0_02_2606_MS |')).toBe('9MA0/02');
    expect(sanitizePaperCodeForTitle('WMA14_01_2406_QP.pdf')).toBe('WMA14/01');
    expect(sanitizePaperCodeForTitle('1MA1/1H')).toBe('1MA1/1H');
  });

  it('formats canonical front-loaded past paper titles (Board Subject Code · Series Tier QRange)', () => {
    const detectionResults = [
      {
        question: { questionNumber: '1', text: 'Work out...' },
        detectionResult: {
          found: true,
          match: {
            board: 'OCR',
            qualification: 'GCSE',
            paperCode: 'J560/04',
            examSeries: 'May 2023',
            tier: 'Higher',
            subject: 'Mathematics',
            questionNumber: '1',
            marks: 4
          }
        }
      },
      {
        question: { questionNumber: '4', text: 'Solve...' },
        detectionResult: {
          found: true,
          match: {
            board: 'OCR',
            qualification: 'GCSE',
            paperCode: 'J560/04',
            examSeries: 'May 2023',
            tier: 'Higher',
            subject: 'Mathematics',
            questionNumber: '4',
            marks: 6
          }
        }
      }
    ];

    expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
      .toBe('OCR Maths J560/04 · May 2023 Higher Q1–Q4');
  });

  it('uses canonical front-loaded meta info for unmatched papers with examPaperHint (e.g. WMA14/01)', () => {
    const detectionResults = Array.from({ length: 8 }, (_, idx) => ({
      question: {
        questionNumber: String(idx + 1),
        text: idx === 0 ? '\\mathrm{f}(x) = \\frac{2 + 11x}{(1 + x)(2 + 5x)}' : `Question ${idx + 1}`
      },
      detectionResult: {
        found: false,
        match: {
          board: 'Edexcel',
          qualification: 'General',
          paperCode: 'WMA14/01',
          examSeries: 'N/A',
          tier: 'N/A',
          subject: 'Mathematics',
          questionNumber: String(idx + 1),
          marks: idx === 0 ? 9 : 0,
          isGeneric: true
        }
      }
    }));

    expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
      .toBe('Edexcel Maths WMA14/01 · Q1–Q8');
  });

  it('skips pure-math Q1 stem and picks first natural-language prose when no meta info exists', () => {
    const detectionResults = [
      {
        question: {
          questionNumber: '1',
          text: '\\mathrm{f}(x) = \\frac{2 + 11x}{(1 + x)(2 + 5x)}',
          subQuestions: [
            { part: 'a', text: 'Write \\mathrm{f}(x) in partial fraction form.' }
          ]
        },
        detectionResult: {
          found: false,
          match: {
            board: 'Unknown',
            qualification: 'General',
            paperCode: 'Generic Question',
            examSeries: 'N/A',
            tier: 'N/A',
            subject: 'General',
            questionNumber: '1',
            marks: 0,
            isGeneric: true
          }
        }
      }
    ];

    expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
      .toBe('Write f(x) in partial fraction form');
  });

  it('formats descriptive rejection titles instead of bare dates', () => {
    expect(formatRejectionTitle('### Unsupported Page Layout Detected\n\nPlease re-upload')).toBe('Unsupported Page Layout');
    expect(formatRejectionTitle('', 'History', true)).toBe('History · Mark Scheme Needed');
    expect(formatRejectionTitle('The uploaded image is blurry or unreadable')).toBe('Unreadable Upload');
  });

  it('uses cover/hint metadata for DB-miss Further Maths papers instead of Practice Paper', () => {
    const detectionResults = Array.from({ length: 10 }, (_, i) => ({
      question: { questionNumber: String(i + 1), text: `Q${i + 1} text` },
      detectionResult: {
        found: false,
        match: {
          board: 'Edexcel',
          qualification: 'General',
          paperCode: '8FM0/01',
          examSeries: 'May 2019',
          tier: 'N/A',
          subject: 'Further Mathematics',
          questionNumber: String(i + 1),
          marks: 8,
          isGeneric: true
        }
      }
    }));

    expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
      .toBe('Edexcel Further Maths 8FM0/01 · May 2019 Q1–Q10');
  });

  describe('3-tier title hierarchy & DB-miss metadata preservation', () => {
    it('handles bare syllabus code AQA Chemistry 8462 June 2023 Higher Q1–Q9 (exact log scenario)', () => {
      const detectionResults = Array.from({ length: 9 }, (_, i) => ({
        question: { questionNumber: String(i + 1), text: `Chemistry Q${i + 1}` },
        detectionResult: {
          found: false,
          match: {
            board: 'AQA',
            qualification: 'GCSE',
            paperCode: '8462',
            examSeries: 'June 2023',
            tier: 'Higher',
            paperNumber: 'Paper 2',
            subject: 'Chemistry',
            questionNumber: String(i + 1),
            marks: 7,
            isGeneric: true
          }
        }
      }));

      expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
        .toBe('AQA Chemistry 8462 · June 2023 Higher Q1–Q9');
    });

    it('uses paperNumber when paperCode is Generic Question (no code extracted)', () => {
      const detectionResults = Array.from({ length: 9 }, (_, i) => ({
        question: { questionNumber: String(i + 1), text: `Chemistry Q${i + 1}` },
        detectionResult: {
          found: false,
          match: {
            board: 'AQA',
            qualification: 'GCSE',
            paperCode: 'Generic Question',
            examSeries: 'June 2023',
            tier: 'Higher',
            paperNumber: 'Paper 2',
            subject: 'Chemistry',
            questionNumber: String(i + 1),
            marks: 7,
            isGeneric: true
          }
        }
      }));

      expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
        .toBe('AQA Chemistry Paper 2 · June 2023 Higher Q1–Q9');
    });

    it('uses board + subject + series when neither paperCode nor paperNumber is present', () => {
      const detectionResults = Array.from({ length: 9 }, (_, i) => ({
        question: { questionNumber: String(i + 1), text: `Chemistry Q${i + 1}` },
        detectionResult: {
          found: false,
          match: {
            board: 'AQA',
            paperCode: 'Generic Question',
            examSeries: 'June 2023',
            tier: 'N/A',
            subject: 'Chemistry',
            questionNumber: String(i + 1),
            isGeneric: true
          }
        }
      }));

      expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
        .toBe('AQA Chemistry · June 2023 Q1–Q9');
    });

    it('uses board + subject when only board is present on DB miss', () => {
      const detectionResults = Array.from({ length: 9 }, (_, i) => ({
        question: { questionNumber: String(i + 1), text: `Chemistry Q${i + 1}` },
        detectionResult: {
          found: false,
          match: {
            board: 'AQA',
            paperCode: 'Generic Question',
            examSeries: 'N/A',
            tier: 'N/A',
            subject: 'Chemistry',
            questionNumber: String(i + 1),
            isGeneric: true
          }
        }
      }));

      expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
        .toBe('AQA Chemistry · Q1–Q9');
    });

    it('falls back to Tier 3 ("Chemistry Paper · Q1–Q9") for custom worksheet with no board/code/series/paperNumber', () => {
      const detectionResults = Array.from({ length: 9 }, (_, i) => ({
        question: { questionNumber: String(i + 1), text: `Worksheet Q${i + 1}` },
        detectionResult: {
          found: false,
          match: {
            board: 'Unknown',
            paperCode: 'Generic Question',
            examSeries: 'N/A',
            tier: 'N/A',
            subject: 'Chemistry',
            questionNumber: String(i + 1),
            isGeneric: true
          }
        }
      }));

      expect(generateSessionTitleFromDetectionResults(detectionResults, 'Marking'))
        .toBe('Chemistry Paper · Q1–Q9');
    });

    it('supports Tier 2 in MarkingHelpers.generateSessionTitle when found is false', () => {
      expect(
        generateSessionTitle(
          {
            found: false,
            match: {
              board: 'AQA',
              subject: 'Chemistry',
              paperCode: '8462',
              examSeries: 'June 2023',
              tier: 'Higher'
            }
          },
          'Some question text',
          'Marking'
        )
      ).toBe('AQA Chemistry 8462 · June 2023 Higher');

      expect(
        generateSessionTitle(
          {
            found: false,
            match: {
              board: 'Unknown',
              subject: 'Chemistry',
              paperCode: 'Generic Question',
              examSeries: 'N/A'
            }
          },
          'Explain dynamic equilibrium in a sealed syringe.',
          'Marking'
        )
      ).toBe('Chemistry · Explain dynamic equilibrium in a sealed syringe');
    });

    it('extractPaperCodeFromHint preserves bare syllabus codes while rejecting years and artwork IDs', () => {
      expect(extractPaperCodeFromHint('8462')).toBe('8462');
      expect(extractPaperCodeFromHint('8462/2H')).toBe('8462/2H');
      expect(extractPaperCodeFromHint('8462-2h')).toBe('8462/2H');
      expect(extractPaperCodeFromHint('AQA 8462 June 2023')).toBe('8462');
      expect(extractPaperCodeFromHint('C112U10-1 Summer 2024')).toBe('C112U10-1');
      expect(extractPaperCodeFromHint('2026')).toBeUndefined();
      expect(extractPaperCodeFromHint('P71234A')).toBeUndefined();
    });

    it('extractQualTierAndPaperNumberFromGeometry extracts GCSE Higher Paper 2 without science-prose false positives', () => {
      expect(
        extractQualTierAndPaperNumberFromGeometry(
          [
            {
              is_cover_page: true,
              visual_observations: 'AQA GCSE Chemistry Higher Tier Paper 2 cover page'
            }
          ],
          '8462'
        )
      ).toEqual({
        qualification: 'GCSE',
        tier: 'Higher',
        paperNumber: 'Paper 2'
      });

      expect(
        extractQualTierAndPaperNumberFromGeometry([
          {
            is_cover_page: false,
            evidence_text_snippet: 'At higher temperature and higher pressure the rate increases.'
          }
        ])
      ).toEqual({});
    });

    it('end-to-end orchestration with skipDbDetectionReason + coverMeta produces AQA Chemistry 8462 · June 2023 Higher Q1–Q9', async () => {
      const individualQuestions = Array.from({ length: 9 }, (_, i) => ({
        questionNumber: String(i + 1),
        text: `Question ${i + 1} about reversible reactions`,
        sourceImageIndex: i
      }));
      const profile = resolveSubjectProfile({ subject: 'Chemistry', paperCode: '8462' });
      const orchestration = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        individualQuestions,
        { category: 'questionAnswer', questions: individualQuestions },
        '8462',
        undefined,
        false,
        profile,
        null,
        {
          examBoard: 'AQA',
          subject: 'Chemistry',
          paperCode: '8462',
          examSeries: 'June 2023',
          tier: 'Higher',
          paperNumber: 'Paper 2',
          qualification: 'GCSE'
        },
        { skipDbDetectionReason: 'Test DB miss' }
      );

      expect(generateSessionTitleFromDetectionResults(orchestration.detectionResults, 'Marking'))
        .toBe('AQA Chemistry 8462 · June 2023 Higher Q1–Q9');
    });
  });

  describe('ExamReferenceService.formatCanonicalPaperTitle & unified MCQ prompt', () => {
    it('formats canonical Model Answer and Marking Scheme titles for WEC11/01 January 2025', () => {
      const meta = {
        exam_board: 'Pearson Edexcel',
        subject: 'Economics',
        exam_code: 'WEC11/01',
        exam_series: 'January 2025',
        tier: 'N/A',
      };

      expect(ExamReferenceService.formatCanonicalPaperTitle(meta, 'Model Answer')).toEqual({
        paperLabel: 'Edexcel Economics WEC11/01 · January 2025',
        sessionTitle: 'Edexcel Economics WEC11/01 · January 2025 · Model Answer',
        subject: 'Economics',
      });

      expect(ExamReferenceService.formatCanonicalPaperTitle(meta, 'Marking Scheme')).toEqual({
        paperLabel: 'Edexcel Economics WEC11/01 · January 2025',
        sessionTitle: 'Edexcel Economics WEC11/01 · January 2025 · Marking Scheme',
        subject: 'Economics',
      });
    });

    it('compacts Higher Tier and falls back to inferSubjectFromCode when subject is omitted', () => {
      expect(
        ExamReferenceService.formatCanonicalPaperTitle(
          {
            exam_board: 'Pearson Edexcel',
            exam_code: '1MA1/1H',
            exam_series: 'June 2026',
            tier: 'Higher Tier',
          },
          'Marking Scheme'
        )
      ).toEqual({
        paperLabel: 'Edexcel Maths 1MA1/1H · June 2026 Higher',
        sessionTitle: 'Edexcel Maths 1MA1/1H · June 2026 Higher · Marking Scheme',
        subject: 'Mathematics',
      });

      expect(
        ExamReferenceService.formatCanonicalPaperTitle(
          {
            exam_board: 'Pearson Edexcel',
            exam_code: 'WEC11/01',
            exam_series: 'January 2025',
          },
          'Model Answer'
        ).subject
      ).toBe('Economics');
    });

    it('prescribes structured .mcq-options markup instead of inline green pill spans', () => {
      expect(modelAnswerHtmlSystemPrompt).toContain('<div class="mcq-options">');
      expect(modelAnswerHtmlSystemPrompt).toContain('<div class="mcq-option mcq-correct">');
      expect(modelAnswerHtmlSystemPrompt).toContain('<div class="mcq-options mcq-inline">');
      expect(modelAnswerHtmlSystemPrompt).toContain('NEVER use inline pill styles');
    });
  });
});
