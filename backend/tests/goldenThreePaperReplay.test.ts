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
    it('routes UNIVERSAL_BYOMS (Computer Science 2210/12) to MATHPIX_LATEX and keeps standalone Q6/Q9 canonical', async () => {
      const csProfile = resolveSubjectProfile({
        detectedSubject: 'UNIVERSAL_BYOMS',
        subject: 'Computer Science',
        paperCode: '2210/12',
      });
      expect(csProfile.key).toBe('UNIVERSAL_BYOMS');
      expect(csProfile.displayName).toBe('Computer Science');
      expect(csProfile.ocrStrategy).toBe('MATHPIX_LATEX');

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
});
