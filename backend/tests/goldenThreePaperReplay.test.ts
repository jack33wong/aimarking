import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { AnnotationLinker } from '../services/marking/core/AnnotationLinker.js';
import { SVGOverlayService } from '../services/marking/svgOverlayService.js';
import { matchUnnumberedSeparateAnswerToReferencePdf } from '../services/marking/SeparateAnswerMatcher.js';
import { resolveSubjectProfile, computeSubjectGate } from '../config/subjectProfiles.js';
import { buildUnattemptedQuestionResult } from '../services/marking/MarkingExecutor.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { resolveAnnotationSubQuestionLabel } from '../domain/curriculum/index.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import {
  scopeDuplicateMapperPages,
  bindScopedQuestionNumbersOnPage,
  resolveDuplicateMarkSchemeMapping,
} from '../services/marking/DuplicateQuestionScopeService.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import { mergeParsedSchemeChunks, assertNoDuplicateQuestionsInMarkScheme } from '../services/marking/MarkingSchemeParserService.js';
import { MarkingZoneService } from '../services/marking/MarkingZoneService.js';
import { MarkingTaskFactory } from '../services/marking/core/MarkingTaskFactory.js';
import { ZoneUtils } from '../utils/ZoneUtils.js';
import { calculateQuestionFirstPageScores, calculatePerPageScores, getQuestionSortValue } from '../services/marking/MarkingHelpers.js';

const GOLDEN_ROOT = path.resolve(process.cwd(), 'tests/fixtures/golden');
const MATHS_DIGEST_PATH = path.join(GOLDEN_ROOT, 'maths/session-digest-sub-1795390231825-m9nhnf.txt');
const ENG_DIGEST_PATH = path.join(GOLDEN_ROOT, 'eng/session-digest-sub-1796035600119-w7a61h.txt');
const COMPUTER_DIGEST_PATH = path.join(GOLDEN_ROOT, 'computer/session-digest-sub-1796158098705-7dhhfg.txt');

/**
 * Extracts all `[LOG-DEBUG] Raw AI MARKING JSON Response` JSON payloads from a session digest.
 * Strips log timestamp prefixes (`[2026-...] [LOG] `) cleanly before parsing.
 */
function extractRawMarkingJsonBlocks(digestContent: string): any[] {
  const results: any[] = [];
  const marker = '[LOG-DEBUG] Raw AI MARKING JSON Response';
  let cursor = 0;

  while (true) {
    const idx = digestContent.indexOf(marker, cursor);
    if (idx === -1) break;

    const dashLineIdx = digestContent.indexOf('----------------------------------------', idx);
    const endBannerIdx = digestContent.indexOf('========================================', dashLineIdx + 10);
    if (dashLineIdx === -1 || endBannerIdx === -1) break;

    const rawSlice = digestContent.slice(dashLineIdx + '----------------------------------------'.length, endBannerIdx);
    const cleanedJson = rawSlice
      .split(/\r?\n/)
      .map((line) => line.replace(/^\[[^\]]+\]\s*\[(?:LOG|WARN|ERROR)\]\s?/, ''))
      .join('\n')
      .trim();

    if (cleanedJson.startsWith('{')) {
      results.push(JSON.parse(cleanedJson));
    }
    cursor = endBannerIdx + 40;
  }

  return results;
}

/**
 * Parses the `[ANNOTATION SUMMARY]` table rows (`| Q# | Score | ... |`) from a session digest.
 */
function extractSummaryQuestionScores(digestContent: string): Record<string, { awarded: number; total: number }> {
  const scores: Record<string, { awarded: number; total: number }> = {};
  const summaryIdx = digestContent.indexOf('📊 [ANNOTATION SUMMARY]');
  if (summaryIdx === -1) return scores;

  const endIdx = digestContent.indexOf('=== PERFORMANCE SUMMARY ===', summaryIdx);
  const block = digestContent.slice(summaryIdx, endIdx === -1 ? undefined : endIdx);

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.replace(/^\[[^\]]+\]\s*\[LOG\]\s?/, '').trim();
    // Top-level question rows have `X/Y` in column 2 (indented sub-question rows only have `X`)
    const m = line.match(/^\|\s*(\d+[a-zA-Z0-9.]*)\s*\|\s*(\d+)\/(\d+)\s*\|/);
    if (m) {
      scores[m[1]] = { awarded: Number(m[2]), total: Number(m[3]) };
    }
  }
  return scores;
}

describe('Golden 3-Paper Offline Replay Regression Suite ($0 External LLM/OCR Cost)', () => {
  let mathsDigest = '';
  let engDigest = '';
  let computerDigest = '';
  let geminiChatSpy: ReturnType<typeof jest.spyOn>;

  beforeAll(() => {
    // Hard cost-safety guard: fail immediately if any test attempts a live LLM API call
    geminiChatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => {
      throw new Error('EXTERNAL_API_BLOCKED: Golden replay regression tests must cost $0.00 and never call live LLMs.');
    });

    mathsDigest = fs.readFileSync(MATHS_DIGEST_PATH, 'utf8');
    engDigest = fs.readFileSync(ENG_DIGEST_PATH, 'utf8');
    computerDigest = fs.readFileSync(COMPUTER_DIGEST_PATH, 'utf8');
  });

  afterAll(() => {
    geminiChatSpy?.mockRestore();
  });

  it('verifies all 3 golden session digest fixtures exist on disk (with optional local PDF/JPG inputs)', () => {
    expect(fs.existsSync(MATHS_DIGEST_PATH)).toBe(true);
    expect(fs.existsSync(ENG_DIGEST_PATH)).toBe(true);
    expect(fs.existsSync(COMPUTER_DIGEST_PATH)).toBe(true);

    expect(mathsDigest.length).toBeGreaterThan(10_000);
    expect(engDigest.length).toBeGreaterThan(10_000);
    expect(computerDigest.length).toBeGreaterThan(10_000);

    // Raw PDFs/JPGs are gitignored (*.pdf / golden media) so fresh CI clones run purely from session digests
    const optionalMediaPaths = [
      path.join(GOLDEN_ROOT, 'maths/pdf-1795390259929-3grie2pud.pdf'),
      path.join(GOLDEN_ROOT, 'maths/pdf-1795390260164-ej8easbea.pdf'),
      path.join(GOLDEN_ROOT, 'eng/original-1795986364587-5fhqb2lz4.jpg'),
      path.join(GOLDEN_ROOT, 'eng/original-1795986364589-vx7iq90b0.jpg'),
      path.join(GOLDEN_ROOT, 'eng/pdf-1796035615088-jha5424a7.pdf'),
      path.join(GOLDEN_ROOT, 'computer/pdf-1796158108531-lihg83g56.pdf'),
      path.join(GOLDEN_ROOT, 'same-page-duplicated/pdf-1795007673019-0guui38gb.pdf'),
      path.join(GOLDEN_ROOT, 'same-page-duplicated/pdf-1795007673261-uzlkkxxbr.pdf'),
      path.join(GOLDEN_ROOT, 'section-duplicated/pdf-1796479452838-fgrhwvpr5.pdf'),
    ];
    for (const mediaPath of optionalMediaPaths) {
      if (fs.existsSync(mediaPath)) {
        expect(fs.statSync(mediaPath).size).toBeGreaterThan(0);
      }
    }
  });

  describe('Golden Paper 1: Pearson Edexcel A-Level Pure Mathematics 9MA0/02 (June 2026)', () => {
    it('replays all 15 question marking payloads and reconciles exact 98/100 total score', () => {
      const profile = resolveSubjectProfile({ paperCode: '9MA0/02', subject: 'Pure Mathematics' });
      expect(profile.key).toBe('MATHS');
      expect(profile.ocrStrategy).toBe('MATHPIX_LATEX');

      const summaryScores = extractSummaryQuestionScores(mathsDigest);
      const qKeys = Object.keys(summaryScores);
      expect(qKeys).toHaveLength(15);

      const totalAwarded = Object.values(summaryScores).reduce((sum, s) => sum + s.awarded, 0);
      const totalMax = Object.values(summaryScores).reduce((sum, s) => sum + s.total, 0);
      expect(totalAwarded).toBe(98);
      expect(totalMax).toBe(100);

      const rawResponses = extractRawMarkingJsonBlocks(mathsDigest);
      expect(rawResponses).toHaveLength(15);

      let replayedAwardedSum = 0;
      for (const payload of rawResponses) {
        const firstAnno = payload.annotations?.[0] || {};
        const qNum = String(
          payload.questionNumber ||
            payload.meta?.questionNumber ||
            String(firstAnno.line_id || '').match(/_q(\d+)_/i)?.[1] ||
            String(firstAnno.subQuestion || '').match(/^(\d+)/)?.[1] ||
            ''
        );
        const expected = summaryScores[qNum];
        expect(expected).toBeDefined();

        const audited = ScoreAuditor.reconcilePointBasedScore({
          enrichedAnnotations: payload.annotations || [],
          scheme: {
            questionNumber: qNum,
            totalMarks: expected.total,
          },
          studentScore: payload.studentScore || { awardedMarks: expected.awarded, totalMarks: expected.total },
        });

        expect(audited.totalMarks).toBe(expected.total);
        replayedAwardedSum += audited.awardedMarks;
      }

      expect(replayedAwardedSum).toBe(98);

      // Verify standalone questions Q1, Q6, Q7 stay canonical ("1", "6", "7") instead of corrupting to "1.1", "6.6", "7.7"
      expect(resolveAnnotationSubQuestionLabel('1', '1', { subQuestionMaxScores: {} })).toBe('1');
      expect(resolveAnnotationSubQuestionLabel('6', '6', { subQuestionMaxScores: {} })).toBe('6');
      expect(resolveAnnotationSubQuestionLabel('7', '7', { subQuestionMaxScores: {} })).toBe('7');
      expect(geminiChatSpy).not.toHaveBeenCalled();
    });
  });

  describe('Golden Paper 2: Pearson Edexcel IGCSE English Language 4EA1/01 (May 2025, Q7 Transactional Guide)', () => {
    it('routes English Language strictly to VISION_VERBATIM (0 Mathpix calls) for exact word-level circling', () => {
      const profile = resolveSubjectProfile({ paperCode: '4EA1/01', subject: 'English Language' });
      expect(profile.key).toBe('ENGLISH_LANGUAGE');
      expect(profile.paradigm).toBe('LEVEL_OF_RESPONSE');
      expect(profile.ocrStrategy).toBe('VISION_VERBATIM');

      // Blank lined pages in the 28-page Reference PDF must NOT dilute SubjectGate confidence below 80%
      const gate = computeSubjectGate({
        geometryResults: [
          ...Array.from({ length: 18 }, () => ({
            detected_subject: 'ENGLISH_LANGUAGE',
            has_printed_questions: true,
            has_handwriting: false,
          })),
          ...Array.from({ length: 13 }, () => ({
            detected_subject: 'MATHS',
            has_printed_questions: false,
            has_handwriting: false,
          })),
        ],
        resolvedProfileKey: 'ENGLISH_LANGUAGE',
        paperCodeHint: '4EA1/01',
      });
      expect(gate.confident).toBe(true);
      expect(gate.key).toBe('ENGLISH_LANGUAGE');
    });

    it('matches unnumbered separate-sheet Transactional Writing guide to Question 7 and reconciles Dual-AO 30/45 (18/27 + 12/18)', () => {
      const match = matchUnnumberedSeparateAnswerToReferencePdf({
        candidates: [
          {
            baseQNum: '6',
            text: 'Write a speech for your peers persuading them to volunteer in their local community.',
            subQuestionsMap: new Map(),
          },
          {
            baseQNum: '7',
            text: 'Write a guide for teachers and school staff with the title How to make school a positive and productive place for students.',
            subQuestionsMap: new Map(),
          },
        ],
        studentLines: [
          'Transactional Writing: Guide',
          'How to make school a productive place: guide for teachers to deal with rowdy toddlers to grumpy teenagers.',
          'Be an open and thoughtful listener.',
        ],
      });
      expect(match.status).toBe('matched');
      expect(match.matchedBaseQNum).toBe('7');

      const rawResponses = extractRawMarkingJsonBlocks(engDigest);
      expect(rawResponses).toHaveLength(1);
      const q7Payload = rawResponses[0];

      // Word-level spelling circle on p0_ocr_34 ("immesurable")
      const spellingCircle = q7Payload.annotations.find(
        (a: any) => a.action === 'circle' && a.linked_ocr_id === 'p0_ocr_34'
      );
      expect(spellingCircle).toBeDefined();
      expect(spellingCircle.student_text).toBe('immesurable');

      const audited = ScoreAuditor.reconcileLevelOfResponseScore(
        q7Payload.rubricEvaluation,
        q7Payload.studentScore,
        {
          questionNumber: '7',
          totalMarks: 45,
          paradigm: 'LEVEL_OF_RESPONSE',
        },
        q7Payload.annotations,
        '7'
      );

      expect(audited.awardedMarks).toBe(30);
      expect(audited.totalMarks).toBe(45);
      expect(audited.scoreText).toBe('30/45');

      // Local SVG overlay rendering check on full-width lined paper (page 0)
      const page0Annotations = q7Payload.annotations
        .filter((a: any) => a.pageIndex === 0)
        .map((a: any) => ({
          ...a,
          bbox: [
            Math.round((a.visual_position[0] / 100) * 1650),
            Math.round((a.visual_position[1] / 100) * 2339),
            Math.round((a.visual_position[2] / 100) * 1650),
            Math.round((a.visual_position[3] / 100) * 2339),
          ],
        }));

      const fullWidthProseRects = Array.from({ length: 24 }, (_, idx) => ({
        x: 65,
        y: 220 + idx * 78,
        w: 1460,
        h: 48,
      }));

      const svg = (SVGOverlayService as any).createSVGOverlay(
        page0Annotations,
        1650,
        2339,
        { width: 1650, height: 2339 },
        [{ scoreText: '30/45' }],
        '30/45',
        false,
        [],
        false,
        undefined,
        undefined,
        undefined,
        fullWidthProseRects
      ) as string;

      expect(svg).toContain('stroke="#f59e0b"'); // Yellow/amber word circle preserved
      expect(svg).toContain('AO6 Spell'); // Compact right-margin SPaG pill preserved
      expect(svg).toContain('AO5 L3'); // Compact right-margin AO5 pill preserved
      expect(svg).not.toContain('fill="rgba(255, 255, 255, 0.75)"'); // Zero white callout boxes over full-width student prose!
      expect(geminiChatSpy).not.toHaveBeenCalled();
    });
  });

  describe('Golden Paper 3: CIE O Level Computer Science 2210/12 (Oct/Nov 2023)', () => {
    it('routes UNIVERSAL_BYOMS (Computer Science 2210/12) to VISION_VERBATIM and keeps standalone Q6/Q9 canonical', async () => {
      const csProfile = resolveSubjectProfile({
        detectedSubject: 'UNIVERSAL_BYOMS',
        subject: 'Computer Science',
        paperCode: '2210/12',
      });
      expect(csProfile.key).toBe('UNIVERSAL_BYOMS');
      expect(csProfile.displayName).toBe('Computer Science');
      expect(csProfile.ocrStrategy).toBe('VISION_VERBATIM');

      expect(resolveAnnotationSubQuestionLabel('6', '6', { subQuestionMaxScores: {} })).toBe('6');
      expect(resolveAnnotationSubQuestionLabel('9', '9', { subQuestionMaxScores: {} })).toBe('9');
    });

    it('injects subQuestionTexts into Q8 prompt instead of leaking student work into ## QUESTION TEXT', async () => {
      let capturedUserPrompt = '';
      const localSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementationOnce(async (_sys, usr) => {
        capturedUserPrompt = String(usr || '');
        return {
          content: JSON.stringify({
            questionNumber: '8',
            annotations: [],
            studentScore: { awardedMarks: 2, totalMarks: 6, scoreText: '2/6' },
          }),
          usageTokens: 100,
          inputTokens: 80,
          outputTokens: 20,
          finishReason: 'STOP',
        } as any;
      });

      try {
        await MarkingInstructionService.generateFromOCR(
          'fast' as any,
          'So basically eavesdrop during data transmission',
          {
            questionNumber: '8',
            marks: [],
            totalMarks: 6,
            subQuestionNumbers: ['8a', '8b'],
            subQuestionMaxScores: { '8a': 4, '8b': 2 },
            subQuestionMarks: {
              '8a': [{ mark: 'B1', answer: 'Data sent from one device to another' }],
              '8b': [{ mark: 'B1', answer: 'Encryption' }],
            },
            subQuestionTexts: {
              '8a': 'Draw and annotate a diagram that demonstrates the cyber security threat of data interception.',
              '8b': 'Describe how encryption helps protect data during transmission.',
            },
          } as any,
          { subject: 'Computer Science', paperCode: '2210/12' },
          '', // Q8 has no parent intro stem — starts directly at 8(a)!
          [{ id: 'p0_ocr_1', text: 'So basically eavesdrop', pageIndex: 0 }],
          '[SUB-QUESTION 8a]\nSo basically eavesdrop during data transmission',
          '8',
          undefined,
          undefined,
          'data:image/jpeg;base64,AAAA',
          ['data:image/jpeg;base64,AAAA'],
          undefined,
          [0],
          { '8a': [0], '8b': [0] }
        );

        const qTextSection = capturedUserPrompt.split('## MARKING SCHEME')[0] || '';
        expect(qTextSection).toContain('Draw and annotate a diagram that demonstrates the cyber security threat');
        expect(qTextSection).toContain('Describe how encryption helps protect data');
        expect(qTextSection).not.toContain('So basically eavesdrop');
      } finally {
        localSpy.mockRestore();
      }
    });

    it('replays all 12 attempted questions + blank Q13 (13ai, 13aii, 13b) to exact 36/75 total score', () => {
      const summaryScores = extractSummaryQuestionScores(computerDigest);
      expect(Object.keys(summaryScores)).toHaveLength(13);

      const totalAwarded = Object.values(summaryScores).reduce((sum, s) => sum + s.awarded, 0);
      const totalMax = Object.values(summaryScores).reduce((sum, s) => sum + s.total, 0);
      expect(totalAwarded).toBe(36);
      expect(totalMax).toBe(75);

      const rawResponses = extractRawMarkingJsonBlocks(computerDigest);
      expect(rawResponses).toHaveLength(12); // Q1..Q12 attempted, Q13 short-circuited as unattempted

      // Verify Q13 unattempted short-circuit generates distinct non-overlapping pills for 13ai, 13aii, 13b (0/7)
      const q13Unattempted = buildUnattemptedQuestionResult(
        {
          questionNumber: '13',
          sourcePages: [11],
          subQuestionPageMap: { '13ai': [11], '13aii': [11], '13b': [11] },
          pageDimensions: new Map([[11, { width: 1650, height: 2339 }]]),
          markingScheme: {
            totalMarks: 7,
            subQuestionMaxScores: { '13ai': 1, '13aii': 2, '13b': 4 },
          },
        } as any,
        {},
        7
      );
      expect(q13Unattempted.score.awardedMarks).toBe(0);
      expect(q13Unattempted.score.totalMarks).toBe(7);
      expect(q13Unattempted.annotations).toHaveLength(3);

      // Verify AnnotationLinker links matched coordinates accurately without live API calls
      const q6Payload = rawResponses.find((p) => String(p.questionNumber) === '6');
      expect(q6Payload).toBeDefined();
      const linked = AnnotationLinker.postProcess(
        q6Payload.annotations,
        [
          { line_id: 'p0_q6_line_1', pageIndex: 5, text: 'parallel simplex', bbox: [15, 20, 20, 3], unit: 'percentage', isHandwritten: true },
        ],
        { questionNumber: '6', sourcePages: [5] } as any,
        {}
      );
      expect(linked.length).toBeGreaterThan(0);
      expect(geminiChatSpy).not.toHaveBeenCalled();
    });
  });

  describe('Golden Paper 4 (same-page-duplicated): GradeMax Edexcel IGCSE Chemistry 4CH1 Topic Pack (QP + MS)', () => {
    it('scopes repeated printed Question 2/3/4 blocks (P1-1..P6-2), resolves multi-chunk 4CH1 Mark Scheme at $0 cost, and keeps Stage-3 physical zones isolated', async () => {
      // Mirrors GradeMax 4CH1 Topic Pack attempted pages: Q1 (p1-2), Q2..Q6 all printed as "2" (p3-11)
      const mapperPages = [
        { pageIndex: 0, category: 'frontPage' as const, questions: [] },
        { pageIndex: 1, category: 'questionAnswer' as const, questions: [{ questionNumber: '1', subQuestions: ['a', 'b', 'c'], packQuestionNumber: '1', sourcePaperId: '4CH1 | 2023 | Oct/Nov | Paper 2' }] },
        { pageIndex: 3, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['ai', 'aii', 'aiii', 'b'], packQuestionNumber: '2', sourcePaperId: '4CH1 | 2025 | Oct/Nov | Paper 1' }] },
        { pageIndex: 4, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['ci', 'cii'], sourcePaperId: '4CH1 | 2025 | Oct/Nov | Paper 1' }] },
        { pageIndex: 5, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['ai', 'aii', 'aiii', 'aiv', 'b'], packQuestionNumber: '3', sourcePaperId: '4CH1 | 2021 | Jan | Paper 2' }] },
        { pageIndex: 6, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['a', 'b', 'ci', 'cii', 'd'], packQuestionNumber: '4', sourcePaperId: '4CH1 | 2025 | May/Jun | Paper 1' }] },
        { pageIndex: 8, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['ai', 'aii', 'b', 'c'], packQuestionNumber: '5', sourcePaperId: '4CH1 | 2023 | Oct/Nov | Paper 2C' }] },
        { pageIndex: 10, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['a', 'b', 'c'], packQuestionNumber: '6', sourcePaperId: '4CH1 | 2022 | Jan | Paper 2' }] },
      ];

      const scoped = scopeDuplicateMapperPages(mapperPages as any);
      expect(scoped.didScope).toBe(true);
      expect(scoped.pageMaps.filter((p) => p.questions.length > 0).map((p) => p.questions[0].questionNumber)).toEqual([
        'P1-1',
        'P2-2',
        'P2-2', // continuation page 4 inherits P2-2 via sourcePaperId!
        'P3-2',
        'P4-2',
        'P5-2',
        'P6-2',
      ]);

      // Multi-chunk MS merge across GradeMax 39-page mark scheme
      const msChunks = [
        {
          examDetails: { board: 'Edexcel', qualification: 'IGCSE', subject: 'Chemistry', paperCode: '4CH1' },
          subQuestionMaxScores: { 'P1-1a': 2, 'P2-2ai': 1, 'P2-2ci': 2, 'P3-2ai': 1 },
          questions: {
            'P1-1a': { answer: 'simple distillation / fractional distillation', packQuestionNumber: '1', sourcePaperId: '2023-octnov-p2' },
            'P2-2ai': { answer: 'nitrogen (78%)', packQuestionNumber: '2', sourcePaperId: '2025-octnov-p1' },
            'P2-2ci': { answer: '93 - 77 = 16; 16/93 * 100 = 17.2%', packQuestionNumber: '2', sourcePaperId: '2025-octnov-p1' },
            'P3-2ai': { answer: 'nitrogen', packQuestionNumber: '3', sourcePaperId: '2021-jan-p2' },
          },
        },
        {
          examDetails: { board: 'Edexcel', qualification: 'IGCSE', subject: 'Chemistry', paperCode: '4CH1' },
          subQuestionMaxScores: { 'P4-2a': 2, 'P4-2ci': 3, 'P5-2ai': 1, 'P6-2a': 2 },
          questions: {
            'P4-2a': { answer: 'effervescence / fizzing / lithium floats and moves', packQuestionNumber: '4', sourcePaperId: '2025-mayjun-p1' },
            'P4-2ci': { answer: 'blue / purple, alkaline, pH 11-14', packQuestionNumber: '4', sourcePaperId: '2025-mayjun-p1' },
            'P5-2ai': { answer: 'bright white flame / white powder', packQuestionNumber: '5', sourcePaperId: '2023-octnov-p2c' },
            'P6-2a': { answer: 'shared pair of electrons between nuclei', packQuestionNumber: '6', sourcePaperId: '2022-jan-p2' },
          },
        },
      ];

      const mergedMs = mergeParsedSchemeChunks(msChunks);
      expect(mergedMs.examDetails.isUnofficialOrPractice).toBe(true); // Never pollutes official single-paper Auto-Catalog DB
      expect(() => assertNoDuplicateQuestionsInMarkScheme(mergedMs, 'pdf-1795007673019-0guui38gb.pdf')).not.toThrow();

      const studentQuestions = [
        { questionNumber: 'P2-2ai', text: 'State the most abundant gas in clean dry air.', studentWork: 'Nitrogen', marks: 1, packQuestionNumber: '2', sourcePaperId: '2025-octnov-p1', sourceImageIndex: 3 },
        { questionNumber: 'P2-2ci', text: 'Calculate the percentage of oxygen in the air using 93 mm and 77 mm.', studentWork: '17.2%', marks: 2, packQuestionNumber: '2', sourcePaperId: '2025-octnov-p1', sourceImageIndex: 4 },
        { questionNumber: 'P4-2a', text: 'Give two observations when a piece of lithium is added to water.', studentWork: 'Floats and fizzes', marks: 2, packQuestionNumber: '4', sourcePaperId: '2025-mayjun-p1', sourceImageIndex: 6 },
      ];

      const resolved = await resolveDuplicateMarkSchemeMapping(studentQuestions, mergedMs, { disableLlmTieBreaker: true });
      expect(resolved.didResolve).toBe(true);
      expect(resolved.mapping['P2-2']).toBe('P2-2');
      expect(resolved.mapping['P4-2']).toBe('P4-2');

      // Stage 3 Zone Segmentation: printed blocks on pages 3, 4, 6 only say "2 ..." (NOT "P2-2" or "P4-2")!
      const dims = new Map<number, { width: number; height: number }>([
        [3, { width: 2000, height: 2800 }],
        [4, { width: 2000, height: 2800 }],
        [6, { width: 2000, height: 2800 }],
      ]);
      const ocrBlocks = [
        { id: 'b_p3_hdr', pageIndex: 3, text: '2 The table gives percentages of gases in clean dry air. (a)(i) State the most abundant gas.', coordinates: [140, 260, 1500, 90] },
        { id: 'b_p4_hdr', pageIndex: 4, text: '(c)(i) Calculate the percentage of oxygen in the air using 93 mm and 77 mm.', coordinates: [140, 240, 1500, 90] },
        { id: 'b_p6_hdr', pageIndex: 6, text: '2 (a) Give two observations when a piece of lithium is added to water.', coordinates: [140, 280, 1500, 90] },
      ];

      const zones = MarkingZoneService.detectSemanticZones(ocrBlocks, dims, [
        { label: 'P2-2ai', text: 'State the most abundant gas in clean dry air.', targetPages: [3] },
        { label: 'P2-2ci', text: 'Calculate the percentage of oxygen in the air using 93 mm and 77 mm.', targetPages: [4] },
        { label: 'P4-2a', text: 'Give two observations when a piece of lithium is added to water.', targetPages: [6] },
      ]);

      // Zones MUST be keyed under "P2-2" and "P4-2" (never collapsed into "" or "2"!)
      expect(zones['']).toBeUndefined();
      expect(zones['P2-2']?.map((z) => z.pageIndex)).toEqual(expect.arrayContaining([3, 4]));
      expect(zones['P4-2']?.map((z) => z.pageIndex)).toEqual([6]);
      expect(ZoneUtils.findMatchingZone('P4-2a', zones as any, 'P4-2')?.pageIndex).toBe(6);
      expect(ZoneUtils.findMatchingZone('P2-2ai', zones as any, 'P2-2')?.pageIndex).toBe(3);

      // Per-question first-page & per-page score badges must keep P2-2 and P4-2 independent
      const mockResults: any[] = [
        { questionNumber: 'P2-2', score: { awardedMarks: 3, totalMarks: 3, scoreText: '3/3' }, pageIndex: 3, annotations: [{ pageIndex: 3 }, { pageIndex: 4 }] },
        { questionNumber: 'P4-2', score: { awardedMarks: 2, totalMarks: 2, scoreText: '2/2' }, pageIndex: 6, annotations: [{ pageIndex: 6 }] },
      ];
      const mockClassification = { questions: studentQuestions };
      const firstPageScores = calculateQuestionFirstPageScores(mockResults, mockClassification);
      expect(firstPageScores.get(3)?.[0]?.awarded).toBe(3);
      expect(firstPageScores.get(6)?.[0]?.awarded).toBe(2);

      const perPageScores = calculatePerPageScores(mockResults, mockClassification);
      expect(perPageScores[6]?.total).toBe(2);
      expect(geminiChatSpy).not.toHaveBeenCalled();
    });
  });

  describe('Golden Paper 5 (section-duplicated): AS Cambridge 9700 Biology 14-Page Quiz (Section 1 Structured Q1-Q6 + Section 2 Same-Page MCQs Q1-Q9)', () => {
    it('scopes Section 2 MCQs (S2-1..S2-9), builds non-overlapping same-page zones on pages 11-14, and prevents cross-section/same-page annotation bleed', () => {
      // Exact 14-page structure of section-duplicated/pdf-1796479452838-fgrhwvpr5.pdf
      const mapperPages = [
        { pageIndex: 0, category: 'frontPage' as const, questions: [] },
        { pageIndex: 1, category: 'questionAnswer' as const, questions: [{ questionNumber: '1', subQuestions: ['a'] }] },
        { pageIndex: 2, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['a', 'b'] }] },
        { pageIndex: 3, category: 'questionAnswer' as const, questions: [{ questionNumber: '2', subQuestions: ['c', 'd'] }] },
        { pageIndex: 4, category: 'questionAnswer' as const, questions: [{ questionNumber: '3', subQuestions: ['bi', 'biii'] }] },
        { pageIndex: 5, category: 'questionAnswer' as const, questions: [{ questionNumber: '4', subQuestions: ['ai', 'aii', 'aiii'] }] },
        { pageIndex: 6, category: 'questionAnswer' as const, questions: [{ questionNumber: '5', subQuestions: ['b'] }] },
        { pageIndex: 7, category: 'questionAnswer' as const, questions: [{ questionNumber: '5', subQuestions: ['c'] }] },
        { pageIndex: 8, category: 'questionAnswer' as const, questions: [{ questionNumber: '6', subQuestions: ['ai', 'aii', 'aiii'] }] },
        { pageIndex: 9, category: 'questionAnswer' as const, questions: [{ questionNumber: '6', subQuestions: ['bi', 'bii', 'biii'] }] },
        // Pages 11-14 (0-indexed 10..13): Section 2 Multiple Choice Questions 1..9 (2-3 MCQs per page!)
        { pageIndex: 10, category: 'questionAnswer' as const, questions: [{ questionNumber: '1' }, { questionNumber: '2' }] },
        { pageIndex: 11, category: 'questionAnswer' as const, questions: [{ questionNumber: '3' }, { questionNumber: '4' }] },
        { pageIndex: 12, category: 'questionAnswer' as const, questions: [{ questionNumber: '5' }, { questionNumber: '6' }, { questionNumber: '7' }] },
        { pageIndex: 13, category: 'questionAnswer' as const, questions: [{ questionNumber: '8' }, { questionNumber: '9' }] },
      ];

      const { pageMaps, didScope } = scopeDuplicateMapperPages(mapperPages as any);
      expect(didScope).toBe(true);
      expect(pageMaps[1].questions[0].questionNumber).toBe('1');
      expect(pageMaps[9].questions[0].questionNumber).toBe('6');
      expect(pageMaps[10].questions.map((q) => q.questionNumber)).toEqual(['S2-1', 'S2-2']);
      expect(pageMaps[11].questions.map((q) => q.questionNumber)).toEqual(['S2-3', 'S2-4']);
      expect(pageMaps[12].questions.map((q) => q.questionNumber)).toEqual(['S2-5', 'S2-6', 'S2-7']);
      expect(pageMaps[13].questions.map((q) => q.questionNumber)).toEqual(['S2-8', 'S2-9']);

      // Bind Pass-2 classification outputs on Page 11 (pageIndex 10) where printed numbers are "1" and "2"
      const page10Pass2 = [
        { questionNumber: '1', text: 'The diagram shows the sizes of Mimivirus and Pandoravirus compared with bacteria.', studentWork: 'B' },
        { questionNumber: '2', text: 'Using a stage micrometer scale and eyepiece graticule, calculate the actual width of the chloroplast.', studentWork: 'C' },
      ];
      bindScopedQuestionNumbersOnPage(page10Pass2, pageMaps[10]);
      expect(page10Pass2.map((q) => q.questionNumber)).toEqual(['S2-1', 'S2-2']);

      // Single-paper guard must accept the scoped 14-page quiz PDF
      const classificationForGuard = [
        { pageIndex: 1, result: { questions: [{ questionNumber: '1', text: 'Complete Table 1.1 to compare organelles in a mammalian liver cell.' }] } },
        { pageIndex: 2, result: { questions: [{ questionNumber: '2', text: 'Fig. 2.1 is a transmission electron micrograph of epithelial microvilli.' }] } },
        { pageIndex: 10, result: { questions: page10Pass2 } },
      ];
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(classificationForGuard as any, { isPdf: true, pageCount: 14 })
      ).not.toThrow();

      // Sort order must place all Section 1 questions (1..6) BEFORE Section 2 questions (S2-1..S2-9)
      const labels = ['S2-2', '1', 'S2-9', '6', 'S2-1', '2'];
      labels.sort((a, b) => getQuestionSortValue(a) - getQuestionSortValue(b));
      expect(labels).toEqual(['1', '2', '6', 'S2-1', 'S2-2', 'S2-9']);

      // Stage 3 Semantic Zones: Page 2 has Structured Q1; Page 11 (pageIndex 10) has BOTH S2-1 (top) and S2-2 (bottom)!
      const dims = new Map<number, { width: number; height: number }>([
        [1, { width: 2000, height: 2800 }],
        [10, { width: 2000, height: 2800 }],
      ]);
      const ocrBlocks = [
        { id: 'p1_q1', pageIndex: 1, text: '1 (a) Complete Table 1.1 to compare organelles in a mammalian liver cell.', coordinates: [120, 220, 1600, 90] },
        { id: 'p10_q1', pageIndex: 10, text: '1 The diagram shows the sizes of Mimivirus and Pandoravirus compared with bacteria.', coordinates: [120, 260, 1600, 90] },
        { id: 'p10_q2', pageIndex: 10, text: '2 Using a stage micrometer scale and eyepiece graticule, calculate the actual width.', coordinates: [120, 1520, 1600, 90] },
      ];

      const zones = MarkingZoneService.detectSemanticZones(ocrBlocks, dims, [
        { label: '1', text: 'Complete Table 1.1 to compare organelles in a mammalian liver cell.', targetPages: [1] },
        { label: 'S2-1', text: 'The diagram shows the sizes of Mimivirus and Pandoravirus compared with bacteria.', targetPages: [10] },
        { label: 'S2-2', text: 'Using a stage micrometer scale and eyepiece graticule, calculate the actual width.', targetPages: [10] },
      ]);

      expect(zones['']).toBeUndefined();
      expect(zones['1']?.[0]?.pageIndex).toBe(1);
      expect(zones['S2-1']?.[0]?.pageIndex).toBe(10);
      expect(zones['S2-2']?.[0]?.pageIndex).toBe(10);
      // Same-page separation on Page 11 (pageIndex 10): S2-1 ends where S2-2 starts (Y = 1520)!
      expect(zones['S2-1'][0].endY).toBeLessThanOrEqual(1520);
      expect(zones['S2-2'][0].startY).toBeGreaterThanOrEqual(1520);

      // Scope isolation in ZoneUtils: looking up unscoped "1" MUST return Page 2 (pageIndex 1), NEVER S2-1 on Page 11!
      expect(ZoneUtils.findMatchingZone('1', zones as any, '1')?.pageIndex).toBe(1);
      expect(ZoneUtils.findMatchingZone('S2-1', zones as any, 'S2-1')?.pageIndex).toBe(10);
      expect(ZoneUtils.findMatchingZone('S2-2', zones as any, 'S2-2')?.pageIndex).toBe(10);

      // Stage 3 Task Factory: generates independent tasks for "1", "S2-1", and "S2-2" in exact section order
      const tasks = MarkingTaskFactory.createTasksFromClassification(
        {
          questions: [
            {
              questionNumber: '1',
              text: 'Complete Table 1.1 to compare organelles in a mammalian liver cell.',
              sourceImageIndex: 1,
              studentWorkLines: [{ text: 'Ribosome: present', position: { x: 15, y: 30, width: 30, height: 4 } }],
            },
            {
              questionNumber: 'S2-1',
              text: 'The diagram shows the sizes of Mimivirus and Pandoravirus compared with bacteria.',
              sourceImageIndex: 10,
              studentWorkLines: [{ text: 'B', position: { x: 20, y: 35, width: 5, height: 4 } }],
            },
            {
              questionNumber: 'S2-2',
              text: 'Using a stage micrometer scale and eyepiece graticule, calculate the actual width.',
              sourceImageIndex: 10,
              studentWorkLines: [{ text: 'C', position: { x: 20, y: 72, width: 5, height: 4 } }],
            },
          ],
        },
        [
          { pageIndex: 1, blocks: [ocrBlocks[0]] },
          { pageIndex: 10, blocks: [ocrBlocks[1], ocrBlocks[2]] },
        ] as any,
        new Map<string, any>([
          ['1', { totalMarks: 6, isGeneric: true }],
          ['S2-1', { totalMarks: 1, isGeneric: true }],
          ['S2-2', { totalMarks: 1, isGeneric: true }],
        ]),
        dims,
        [
          { pageIndex: 1, imageData: 'data:image/jpeg;base64,AAAA' },
          { pageIndex: 10, imageData: 'data:image/jpeg;base64,BBBB' },
        ]
      );

      expect(tasks.map((t) => String(t.questionNumber))).toEqual(['1', 'S2-1', 'S2-2']);
      expect(geminiChatSpy).not.toHaveBeenCalled();
    });
  });
});
