import { isRecognizedAcademicSubject, ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { isVisionVerbatimSubject, resolveSubjectProfile } from '../config/subjectProfiles.js';
import { hasSymbolicLatexRequiringMathpix, resolvePageOcrStrategy } from '../services/ocr/ScriptRoutingUtils.js';
import { normalizeFullPaperCode, extractPaperCodeFromText } from '../domain/curriculum/PaperIdentity.js';
import { runFastDbPreCheck } from '../services/marking/stages/SchemeCatalogStage.js';
import { extractPrintedTotalMarksFromQuestionText } from '../services/marking/stages/PipelineQuotaHelpers.js';
import { MarkingPromptAdapter } from '../services/marking/core/MarkingPromptAdapter.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';

describe('Worldwide All-Subject Pipeline Upgrade Audit', () => {
  describe('1. LLM-first subject routing & inverted zero-Mathpix default', () => {
    it('routes unlisted worldwide prose/essay/social/computing subjects to VISION_VERBATIM by default', () => {
      expect(isVisionVerbatimSubject('Global Perspectives')).toBe(true);
      expect(isVisionVerbatimSubject('Environmental Management')).toBe(true);
      expect(isVisionVerbatimSubject('Art History')).toBe(true);
      expect(isVisionVerbatimSubject('Theory of Knowledge')).toBe(true);
      expect(isVisionVerbatimSubject('Computer Science')).toBe(true);
      expect(isVisionVerbatimSubject('Biology')).toBe(true);
      expect(isVisionVerbatimSubject('日本語')).toBe(true);
    });

    it('keeps quantitative/symbolic STEM subjects strictly on MATHPIX_LATEX', () => {
      expect(isVisionVerbatimSubject('Mathematics')).toBe(false);
      expect(isVisionVerbatimSubject('Further Maths')).toBe(false);
      expect(isVisionVerbatimSubject('Physics')).toBe(false);
      expect(isVisionVerbatimSubject('Chemistry')).toBe(false);
      expect(isVisionVerbatimSubject('Combined Science: Trilogy')).toBe(false);
      expect(isVisionVerbatimSubject('Electrical Engineering')).toBe(false);
    });

    it('keeps Combined Science Biology components on VISION_VERBATIM', () => {
      expect(isVisionVerbatimSubject('Combined Science', '8464/B/1F')).toBe(true);
      expect(isVisionVerbatimSubject('Combined Science', '1SC0/1B')).toBe(true);
      expect(isVisionVerbatimSubject('Combined Science', '8464/C/1F')).toBe(false);
    });

    it('resolves LLM-detected non-Maths subjects to UNIVERSAL_BYOMS without being overridden by Maths code regex', () => {
      const profile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'AP Macroeconomics',
        paperCode: 'WMA14/01A',
      });
      expect(profile.key).toBe('UNIVERSAL_BYOMS');
      expect(profile.displayName).toBe('AP Macroeconomics');
      expect(profile.ocrStrategy).toBe('VISION_VERBATIM');
    });

    it('resolves LLM-detected Physics to UNIVERSAL_BYOMS with MATHPIX_LATEX', () => {
      const profile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'Physics',
      });
      expect(profile.key).toBe('UNIVERSAL_BYOMS');
      expect(profile.displayName).toBe('Physics');
      expect(profile.ocrStrategy).toBe('MATHPIX_LATEX');
    });

    it('falls back to inferSubjectFromCode only when LLM subject is empty', () => {
      const profile = resolveSubjectProfile({
        paperCode: '9700/22',
      });
      expect(profile.key).toBe('UNIVERSAL_BYOMS');
      expect(profile.ocrStrategy).toBe('VISION_VERBATIM');
    });
  });

  describe('2. isRecognizedAcademicSubject Unicode & long worldwide titles', () => {
    it('accepts long AP/IB/international and Unicode academic subject names', () => {
      expect(isRecognizedAcademicSubject('AP Environmental Science')).toBe(true);
      expect(isRecognizedAcademicSubject('IB Diploma Programme Global Politics HL')).toBe(true);
      expect(isRecognizedAcademicSubject('World History: Modern (1200 to Present)')).toBe(true);
      expect(isRecognizedAcademicSubject('数学')).toBe(true);
      expect(isRecognizedAcademicSubject('Physique-Chimie')).toBe(true);
    });

    it('continues rejecting non-academic and placeholder labels', () => {
      expect(isRecognizedAcademicSubject('')).toBe(false);
      expect(isRecognizedAcademicSubject('unknown')).toBe(false);
      expect(isRecognizedAcademicSubject('non-academic')).toBe(false);
      expect(isRecognizedAcademicSubject('Restaurant Menu')).toBe(false);
      expect(isRecognizedAcademicSubject('Parking')).toBe(false);
    });

    it('expands compact eq -> needs_latex_ocr in ImageGeometryService', () => {
      const expanded = ImageGeometryService.expandCompactGeometryItem({
        s: 'US',
        sn: 'Biochemistry',
        eq: true,
        hw: true,
      });
      expect(expanded.needs_latex_ocr).toBe(true);
      expect(expanded.has_handwriting).toBe(true);
      expect(expanded.detected_subject).toBe('UNSUPPORTED_SUBJECT');
    });
  });

  describe('3. resolvePageOcrStrategy dynamic LaTeX upgrade & script guard', () => {
    it('detects symbolic LaTeX requiring Mathpix', () => {
      expect(hasSymbolicLatexRequiringMathpix('Evaluate \\int_0^1 \\frac{x^2}{\\sqrt{1+x}} dx')).toBe(true);
      expect(hasSymbolicLatexRequiringMathpix('The mitochondria produces ATP for respiration.')).toBe(false);
    });

    it('upgrades VISION_VERBATIM page to MATHPIX_LATEX only when both needs_latex_ocr and symbolic LaTeX are present', () => {
      expect(
        resolvePageOcrStrategy('VISION_VERBATIM', 'The student wrote \\frac{a}{b} = 2', true)
      ).toEqual({
        strategy: 'MATHPIX_LATEX',
        routedForUnsupportedScript: false,
        upgradedToMathpixForEquations: true,
      });

      expect(
        resolvePageOcrStrategy('VISION_VERBATIM', 'The student wrote \\frac{a}{b} = 2', false)
      ).toEqual({
        strategy: 'VISION_VERBATIM',
        routedForUnsupportedScript: false,
      });

      expect(
        resolvePageOcrStrategy('VISION_VERBATIM', 'Photosynthesis occurs in chloroplasts.', true)
      ).toEqual({
        strategy: 'VISION_VERBATIM',
        routedForUnsupportedScript: false,
      });
    });

    it('keeps unsupported Unicode scripts strictly on VISION_VERBATIM even when needs_latex_ocr is true', () => {
      const sinhalaText = 'ශ්‍රී ලංකාවේ අධ්‍යාපන ක්‍රමය සහ ගණිතය \\frac{1}{2}';
      const res = resolvePageOcrStrategy('MATHPIX_LATEX', sinhalaText, true);
      expect(res.strategy).toBe('VISION_VERBATIM');
      expect(res.routedForUnsupportedScript).toBe(true);
    });
  });

  describe('4. Worldwide PaperIdentity codes', () => {
    it('normalizes IB Diploma and 4-segment CBSE codes while preserving AQA footer extraction', () => {
      expect(normalizeFullPaperCode('M25/4/BIOLO/SPM/ENG/TZ1/XX')).toBe('M25/4/BIOLO/SPM/ENG/TZ1/XX');
      expect(normalizeFullPaperCode('041/30/1/1')).toBe('041/30/1/1');
      expect(normalizeFullPaperCode('IB / M / Jun22 / 8464 / B / 1F')).toBe('8464/B/1F');
      expect(normalizeFullPaperCode('1MA1/1H')).toBe('1MA1/1H');
    });

    it('extracts university course codes without accepting dates or artwork IDs', () => {
      expect(extractPaperCodeFromText('COMP2011 Final Examination')).toBe('COMP2011');
      expect(extractPaperCodeFromText('ECON1010 Midterm')).toBe('ECON1010');
      expect(extractPaperCodeFromText('CS101 Quiz')).toBe('CS101');
      expect(extractPaperCodeFromText('P73482A')).toBeUndefined();
      expect(extractPaperCodeFromText('S57494A')).toBeUndefined();
      expect(extractPaperCodeFromText('2022')).toBeUndefined();
      expect(extractPaperCodeFromText('Page101')).toBeUndefined();
    });
  });

  describe('5. Half-cataloged markingSchemes/ rescue (WMA14/01A regression)', () => {
    it('falls through to markingSchemes/ when fullExamPapers/ lookup reports missing paper', async () => {
      const mockCatalogedScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WMA14/01A',
          exam_series: 'Summer 2025',
        },
        questions: {
          '1': { marks: [] },
          '2': { marks: [] },
          '3': { marks: [] },
        },
      };

      const rescued = await runFastDbPreCheck({
        individualQuestions: [
          { questionNumber: '1', text: 'Find the binomial expansion.' },
          { questionNumber: '2', text: 'Differentiate implicitly.' },
          { questionNumber: '3', text: 'Integrate by parts.' },
        ],
        classificationResult: { questions: [] },
        geometryResults: [
          {
            is_cover_page: true,
            is_marking_scheme: false,
            exam_board: 'Pearson Edexcel',
            paper_code_hint: 'WMA14/01A',
            exam_series: 'June 2025',
          },
        ],
        paperExistsInDatabaseFn: async () => false,
        getCatalogedSchemeFn: async () => mockCatalogedScheme,
        verifySchemeAlignmentFn: async () => ({
          paperAligned: true,
          mismatchedQuestionNumbers: [],
          summary: 'All matched',
        } as any),
        orchestrateLookupFn: async (_qs, _cls, _hint, suppliedScheme) => ({
          markingSchemesMap: new Map([
            ['1_Pearson Edexcel_WMA14/01A', { isGeneric: !suppliedScheme, questionNumber: '1' }],
            ['2_Pearson Edexcel_WMA14/01A', { isGeneric: !suppliedScheme, questionNumber: '2' }],
            ['3_Pearson Edexcel_WMA14/01A', { isGeneric: !suppliedScheme, questionNumber: '3' }],
          ]),
          detectionStats: {
            totalQuestions: 3,
            detected: suppliedScheme ? 3 : 0,
            notDetected: suppliedScheme ? 0 : 3,
            withMarkingScheme: suppliedScheme ? 3 : 0,
            withoutMarkingScheme: suppliedScheme ? 0 : 3,
            bySimilarityRange: { high: 0, medium: 0, low: 0 },
            questionDetails: [],
          },
          updatedClassificationResult: { questions: [] },
          detectionResults: [],
        }),
      });

      expect(rescued).not.toBeNull();
      expect(rescued?.catalogedSchemeForBackfill).toBe(mockCatalogedScheme);
      expect(rescued?.alignmentVerified).toBe(true);
    });
  });

  describe('6. Worldwide printed total marks extraction & universal generic rubric', () => {
    it('extracts Edexcel, CIE/OCR, total-line, and US point allocations without matching f(2)', () => {
      expect(extractPrintedTotalMarksFromQuestionText('(Total for Question 4 is 9 marks)')).toBe(9);
      expect(extractPrintedTotalMarksFromQuestionText('(Total for Question 4 = 7 marks)')).toBe(7);
      expect(extractPrintedTotalMarksFromQuestionText('State one adaptation. [3]')).toBe(3);
      expect(extractPrintedTotalMarksFromQuestionText('Explain the trend shown. (5)')).toBe(5);
      expect(extractPrintedTotalMarksFromQuestionText('Derive the formula. (5 pts)')).toBe(5);
      expect(extractPrintedTotalMarksFromQuestionText('Describe photosynthesis. [4 points]')).toBe(4);
      expect(extractPrintedTotalMarksFromQuestionText('Find the value of f(2)')).toBe(0);
    });

    it('uses +1 point rubric (not Maths M1/A1/B1) for UNIVERSAL_BYOMS generic fallback', async () => {
      const profile = resolveSubjectProfile({
        detectedSubject: 'UNSUPPORTED_SUBJECT',
        subject: 'Geography',
      });
      const res = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [{ questionNumber: '1', text: 'Assess the causes of urban inequality. [6 marks]' }],
        { questions: [{ questionNumber: '1', text: 'Assess the causes of urban inequality. [6 marks]' }] },
        null,
        undefined,
        true,
        profile,
        null,
        undefined,
        { skipDbDetectionReason: 'Unit test generic universal rubric' }
      );
      const entry = Array.from(res.markingSchemesMap.values())[0];
      const marksArr = entry?.questionMarks?.marks || [];
      expect(marksArr.length).toBeGreaterThan(0);
      expect(marksArr.some((m: any) => m.mark === '+1')).toBe(true);
      expect(marksArr.some((m: any) => /^M\d+$/.test(m.mark))).toBe(false);
      expect(String(entry?.generalMarkingGuidance || '')).toMatch(/Strictly respect the printed \[MAX SCORE\]/i);
    });
  });

  describe('7. MarkingPromptAdapter preserves student LHS=RHS derivation lines', () => {
    it('keeps derivation [PRINTED_INSTRUCTION] lines matching student work verbatim while collapsing pure printed prompts', () => {
      const blocks = [
        {
          id: 'p0_ocr_0',
          text: '[PRINTED_INSTRUCTION [Q1a]] Show that the equation simplifies to x^2 + 3x - 4 = 0 (3 marks)',
        },
        {
          id: 'p0_ocr_1',
          text: '[PRINTED_INSTRUCTION [Q1a]] \\frac{dy}{dx} = 2x + 3 = 0',
        },
      ];
      const corpus = 'Show that the equation simplifies to x^2 + 3x - 4 = 0 (3 marks) dy/dx = 2x + 3 = 0';
      const studentWork = 'dy/dx = 2x + 3 = 0 so x = -3/2';

      const compacted = MarkingPromptAdapter.compactPromptBlocksForWire(blocks, corpus, studentWork);
      expect(compacted[0].text).toMatch(/^\[QT Q1a/);
      expect(compacted[1].text).toContain('\\frac{dy}{dx} = 2x + 3 = 0');
      expect(compacted[1].text).toContain('[QT Q1a]');
    });
  });
});
