/**
 * Digital Paper Structure Service (Pillar 1 — Single Source of Truth)
 *
 * Resolves the complete structure of a born-digital exam PDF ONCE before mapping, marking, and cataloging:
 *   - Path A (DB Hit, $0.00): Reads verified questions/sub-questions/marks from `fullExamPapers`.
 *   - Path B (First-Time Paper, 1 unified pass): Extracts `{ questionNumber, subQuestions: [{ part, text, marks, pageIndices }] }`
 *     from digital PDF text (`images: []`). Checks mathematical checksum (`sum === coverTotalMarks`);
 *     if Lite misses marks, automatically escalates ONCE to `gemini-helium` (`model: 'fast'`).
 *
 * Reused directly by:
 *   1. Page mapping (eliminates duplicate Fast Digital Mapper call on first-time papers),
 *   2. `QuestionBudgetResolver` (eliminates brittle regex mark-scraping on digital PDFs),
 *   3. `MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete` (zero duplicate Auto-Catalog cost).
 */

import { ModelProvider } from '../../utils/ModelProvider.js';
import type UsageTracker from '../../utils/UsageTracker.js';
import { QuestionDetectionService } from './questionDetectionService.js';
import { isStrictSeriesMatch } from './catalog/ExamCatalogRepository.js';
import { normalizeFullPaperCode, normQuestionKey } from '../../domain/curriculum/index.js';
import {
  buildStructureMapsFromQuestions,
  type DigitalPaperQuestion,
  type DigitalPaperStructure,
} from '../../domain/marking/QuestionBudgetResolver.js';
import {
  combineQuestionAndPart,
  compactDigitalPdfPageText,
  getBaseQuestionNumber,
  normalizeSubQuestionPart,
} from '../../utils/TextNormalizationUtils.js';
import { flattenBlankPageQuestionsResponse } from './MarkingSchemeParserService.js';
import { CatalogCompletenessValidator } from './catalog/CatalogCompletenessValidator.js';

function stripJsonCodeFences(raw: string): string {
  return String(raw || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
}

function parseQuestionsAndOptionalGroupsJson(raw: string): {
  questions: any[];
  optionalGroups: Array<{ questions: string[]; choose: number }>;
} {
  const cleaned = stripJsonCodeFences(raw);
  const extract = (parsed: any) => {
    const questions = Array.isArray(parsed?.questions) ? parsed.questions : [];
    const rawGroups = Array.isArray(parsed?.optionalGroups) ? parsed.optionalGroups : [];
    const optionalGroups = rawGroups
      .map((g: any) => ({
        questions: Array.isArray(g?.questions) ? g.questions.map((x: any) => String(x ?? '').trim()).filter(Boolean) : [],
        choose: Number(g?.choose),
      }))
      .filter((g: any) => g.questions.length >= 2 && Number.isInteger(g.choose) && g.choose >= 1 && g.choose < g.questions.length);
    return { questions, optionalGroups };
  };
  try {
    return extract(JSON.parse(cleaned));
  } catch {
    const startObj = cleaned.indexOf('{');
    const endObj = cleaned.lastIndexOf('}');
    if (startObj >= 0 && endObj > startObj) {
      const parsed = JSON.parse(cleaned.slice(startObj, endObj + 1).replace(/,\s*([}\]])/g, '$1'));
      return extract(parsed);
    }
    return { questions: [], optionalGroups: [] };
  }
}

const CHOICE_BOX_BOILERPLATE_REGEX =
  /write\s+the\s+answer\s+to\s+your\s+(?:first|second|third|fourth|chosen)\s+chosen\s+question\s+here|indicate\s+which\s+question\s+you\s+are\s+answering\s+by\s+marking\s+a\s+cross/i;

export class DigitalPaperStructureService {
  /**
   * Guards against reusing poisoned legacy `fullExamPapers` QP-only docs that have
   * empty question stems or choice-box boilerplate ("Write the answer to your SECOND chosen question here").
   */
  static isDbPaperStructureValid(paper: any): boolean {
    const rawQuestions = Array.isArray(paper?.questions) ? paper.questions : [];
    if (rawQuestions.length === 0) return false;
    let validStemCount = 0;
    for (const q of rawQuestions) {
      const text = String(q?.question_text ?? q?.text ?? q?.questionText ?? '').trim();
      const subs = q?.sub_questions || q?.subQuestions || [];
      if (text && CHOICE_BOX_BOILERPLATE_REGEX.test(text)) {
        return false;
      }
      const hasSubText =
        Array.isArray(subs) &&
        subs.some((sq: any) => String(sq?.question_text ?? sq?.text ?? sq?.questionText ?? '').trim().length > 0);
      if (text.length === 0 && !hasSubText) {
        return false;
      }
      validStemCount++;
    }
    return validStemCount > 0;
  }

  /**
   * Builds a `DigitalPaperStructure` from an existing `fullExamPapers` document,
   * mirroring `questionDetectionService.ts`'s recursive sub-question extractor.
   */
  private static buildStructureFromDbPaper(
    paper: any,
    coverTotalMarks?: number | null
  ): DigitalPaperStructure | null {
    if (!this.isDbPaperStructureValid(paper)) return null;
    const rawQuestions = Array.isArray(paper?.questions) ? paper.questions : [];
    if (rawQuestions.length === 0) return null;

    const flatQuestions: DigitalPaperQuestion[] = [];
    const subQuestionMaxScoresByBase: Record<string, Record<string, number>> = {};
    const questionTotalsByBase: Record<string, number> = {};

    const extractSubsRecursive = (baseQ: string, subs: any[], parentPart: string = '') => {
      if (!Array.isArray(subs)) return;
      for (const sq of subs) {
        if (!sq || typeof sq !== 'object') continue;
        const rawPart = sq.question_part ?? sq.part ?? sq.label ?? sq.sub_question_number ?? sq.question_number ?? sq.number ?? '';
        if (!rawPart) continue;
        const cleanPart = normalizeSubQuestionPart(String(rawPart));
        if (!cleanPart) continue;
        const fullPart = parentPart ? `${parentPart}${cleanPart}` : cleanPart;
        const fullKey = combineQuestionAndPart(baseQ, fullPart);
        const sqText = String(sq.question_text ?? sq.text ?? sq.questionText ?? '').trim();
        const sqMarksNum = Number(sq.marks ?? sq.question_marks ?? sq.max_marks ?? sq.max_question_marks ?? sq.total_marks);
        const nestedSubs = sq.sub_questions || sq.subQuestions || sq.parts || [];

        if (Array.isArray(nestedSubs) && nestedSubs.length > 0) {
          if (sqText) {
            flatQuestions.push({
              questionNumber: fullKey,
              text: sqText,
              ...(Number.isFinite(sqMarksNum) && sqMarksNum > 0 ? { marks: sqMarksNum } : {}),
            });
          }
          extractSubsRecursive(baseQ, nestedSubs, fullPart);
        } else {
          if (Number.isFinite(sqMarksNum) && sqMarksNum > 0) {
            if (!subQuestionMaxScoresByBase[baseQ]) subQuestionMaxScoresByBase[baseQ] = {};
            subQuestionMaxScoresByBase[baseQ][fullKey] = sqMarksNum;
          }
          flatQuestions.push({
            questionNumber: fullKey,
            text: sqText,
            ...(Number.isFinite(sqMarksNum) && sqMarksNum > 0 ? { marks: sqMarksNum } : {}),
          });
        }
      }
    };

    for (const q of rawQuestions) {
      const rawNum = String(q?.question_number ?? q?.questionNumber ?? q?.number ?? '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
      const baseQ = getBaseQuestionNumber(rawNum) || rawNum;
      if (!baseQ) continue;
      const qText = String(q?.question_text ?? q?.text ?? q?.questionText ?? '').trim();
      const qMarksNum = Number(q?.marks ?? q?.question_marks ?? q?.max_marks ?? q?.max_question_marks ?? q?.total_marks);
      const subs = q?.sub_questions || q?.subQuestions || [];

      if (qText || (Number.isFinite(qMarksNum) && qMarksNum > 0)) {
        flatQuestions.push({
          questionNumber: baseQ,
          text: qText,
          ...(Number.isFinite(qMarksNum) && qMarksNum > 0 ? { marks: qMarksNum } : {}),
        });
      }
      if (Array.isArray(subs) && subs.length > 0) {
        extractSubsRecursive(baseQ, subs);
      }

      const subMap = subQuestionMaxScoresByBase[baseQ];
      const subSum = subMap ? Object.values(subMap).reduce((a, b) => a + b, 0) : 0;
      const resolvedTotal = subSum > 0 ? subSum : (Number.isFinite(qMarksNum) && qMarksNum > 0 ? qMarksNum : 0);
      if (resolvedTotal > 0) {
        questionTotalsByBase[baseQ] = resolvedTotal;
      }
    }

    const extractedTotalMarks = Object.values(questionTotalsByBase).reduce((a, b) => a + b, 0);
    if (extractedTotalMarks <= 0) return null;

    const expectedTotalMarks =
      coverTotalMarks && coverTotalMarks > 0
        ? coverTotalMarks
        : (Number(paper?.metadata?.total_marks) > 0 ? Number(paper.metadata.total_marks) : null);

    return {
      source: 'db_qp',
      questions: flatQuestions,
      subQuestionMaxScoresByBase,
      questionTotalsByBase,
      extractedTotalMarks,
      expectedTotalMarks,
      checksumMatched: expectedTotalMarks ? extractedTotalMarks === expectedTotalMarks : true,
      pageQuestionLists: undefined,
    };
  }

  /**
   * Builds per-page question label arrays (`[P0]..[Pn-1]`) from extracted questions carrying `pageIndices`.
   * Returns `undefined` if fewer than 50% of printed-question pages received a label, so Fast Digital Mapper runs safely.
   */
  private static buildPageQuestionLists(
    questions: DigitalPaperQuestion[],
    pageCount: number,
    geometryResults: Array<{ is_cover_page?: boolean; is_reference_insert?: boolean; has_printed_questions?: boolean } | null | undefined>
  ): string[][] | undefined {
    if (pageCount <= 0 || !Array.isArray(questions) || questions.length === 0) return undefined;
    const lists: string[][] = Array.from({ length: pageCount }, () => []);
    let anyPageIndex = false;

    for (const q of questions) {
      if (!Array.isArray(q.pageIndices) || q.pageIndices.length === 0) continue;
      const lbl = String(q.questionNumber || '').trim();
      if (!lbl) continue;
      for (const idx of q.pageIndices) {
        if (Number.isInteger(idx) && idx >= 0 && idx < pageCount) {
          anyPageIndex = true;
          if (!lists[idx].includes(lbl)) {
            lists[idx].push(lbl);
          }
        }
      }
    }

    if (!anyPageIndex) return undefined;

    const printedQuestionPages = geometryResults.filter(
      (g) => g && !g.is_cover_page && !g.is_reference_insert && g.has_printed_questions === true
    ).length;
    if (printedQuestionPages > 0) {
      const coveredPrinted = geometryResults.filter(
        (g, idx) =>
          g &&
          !g.is_cover_page &&
          !g.is_reference_insert &&
          g.has_printed_questions === true &&
          lists[idx]?.length > 0
      ).length;
      if (coveredPrinted / printedQuestionPages < 0.5) {
        return undefined;
      }
    }

    return lists;
  }

  /**
   * Single-pass chunked text-only extraction (`images: []`) returning questions, marks, AND 0-based `pageIndices`.
   */
  static async extractStructuredDigitalPaper(params: {
    pageTexts: Array<{ pageIndex: number; text: string }>;
    label: string;
    model: 'lite' | 'fast';
    tracker?: UsageTracker;
  }): Promise<DigitalPaperQuestion[]> {
    const { questions } = await this.extractStructuredDigitalPaperWithGroups(params);
    return questions;
  }

  static async extractStructuredDigitalPaperWithGroups(params: {
    pageTexts: Array<{ pageIndex: number; text: string }>;
    label: string;
    model: 'lite' | 'fast';
    tracker?: UsageTracker;
  }): Promise<{
    questions: DigitalPaperQuestion[];
    optionalGroups: Array<{ questions: string[]; choose: number }>;
  }> {
    const { pageTexts, label, model, tracker } = params;
    const BOILERPLATE_BLANK_REGEX = /^(?:there are no questions printed on this page|blank page|do not write on this page)/i;
    const substantivePages = pageTexts
      .map((p, idx) => ({ localIdx: idx, text: String(p.text || '').trim() }))
      .filter(({ text }) => {
        const compact = text.replace(/\s+/g, '');
        if (compact.length < 25) return false;
        if (BOILERPLATE_BLANK_REGEX.test(text) && compact.length < 180) return false;
        return true;
      })
      .map(({ localIdx, text }) => ({
        localIdx,
        text: compactDigitalPdfPageText(text),
      }))
      .filter(({ text }) => text.replace(/\s+/g, '').length >= 10);

    if (substantivePages.length === 0) return { questions: [], optionalGroups: [] };

    const MAX_PAGES_PER_CHUNK = 12;
    const MAX_CHARS_PER_CHUNK = 20_000;
    const chunks: Array<typeof substantivePages> = [];
    let current: typeof substantivePages = [];
    let currentChars = 0;
    for (const p of substantivePages) {
      const pLen = p.text.length + 24;
      if (current.length > 0 && (current.length >= MAX_PAGES_PER_CHUNK || currentChars + pLen > MAX_CHARS_PER_CHUNK)) {
        chunks.push(current);
        current = [];
        currentChars = 0;
      }
      current.push(p);
      currentChars += pLen;
    }
    if (current.length > 0) chunks.push(current);

    const systemPrompt = `Role: You are an Exam Data Extraction AI.
Extract EVERY printed exam question and sub-question with its EXACT integer mark allocation AND 0-based page index(es) ([P0], [P1], ...) from the provided digital PDF text.

Return ONLY valid JSON:
{
  "questions": [
    {
      "questionNumber": "1",
      "text": "Verbatim introductory stem ONLY (or \\"\\" if none)",
      "marks": null,
      "pageIndices": [1],
      "subQuestions": [
        { "part": "1", "text": "Verbatim text for 01.1 / 1.1", "marks": 1, "pageIndices": [1] },
        { "part": "2", "text": "Verbatim text for 01.2 / 1.2", "marks": 2, "pageIndices": [1] }
      ]
    }
  ],
  "optionalGroups": [
    { "questions": ["8", "9", "10"], "choose": 2 }
  ]
}

Rules:
- Use the EXACT 0-based integer from the header [P<idx>] for "pageIndices" (e.g. [P1] -> [1], spanning [P2]..[P3] -> [2, 3]).
- Normalize leading zeros: "01.1" -> questionNumber "1", subQuestions part "1".
- Nested letter/roman parts: Question 7 (a)(i) -> questionNumber "7", part "ai".
- Single-part questions: set "subQuestions": [] and put integer "marks" at root. NEVER split MCQ option letters A/B/C/D into sub-questions.
- Multi-part questions: set root "marks": null and put exact integer "marks" on EVERY sub-question (read "[1 mark]", "[2 marks]", "(4)", etc.).
- When a section instructs candidates to answer a subset of questions in ANY language (e.g. "Answer TWO questions from this section: 8, 9, 10"), include "optionalGroups" with the EXACT integer "choose". Omit "optionalGroups" if all questions are compulsory.
- If a question/sub-question explicitly prints separate SPaG marks (e.g. "[9 marks] [+3 SPaG marks]"), set "marks" to the combined total (e.g. 12) or include "spagMarks": 3 alongside content "marks": 9.
- Ignore cover pages, candidate instructions, blank pages, copyright notices, barcodes, choice-box boilerplate ("Write the answer to your SECOND chosen question here"), and "DO NOT WRITE IN THIS AREA".
- Include EVERY question present in this chunk verbatim.`;

    const runChunk = async (chunk: typeof substantivePages) => {
      const body = chunk.map((p) => `[P${p.localIdx}]\n${p.text}`).join('\n\n');
      const response = await ModelProvider.callGeminiChat(
        systemPrompt,
        `Paper: ${label}\n\n${body}`,
        [],
        model,
        true,
        tracker,
        'blankPageCatalog'
      );
      const { questions: rawQuestions, optionalGroups } = parseQuestionsAndOptionalGroupsJson(response.content);
      return {
        questions: flattenBlankPageQuestionsResponse(rawQuestions),
        optionalGroups,
      };
    };

    const results: DigitalPaperQuestion[] = [];
    const mergedGroupsMap = new Map<string, { questions: string[]; choose: number }>();
    const MAX_CONCURRENCY = 2;
    for (let i = 0; i < chunks.length; i += MAX_CONCURRENCY) {
      const wave = chunks.slice(i, i + MAX_CONCURRENCY);
      const waveOut = await Promise.all(wave.map((c) => runChunk(c)));
      for (const out of waveOut) {
        results.push(...out.questions);
        for (const g of out.optionalGroups) {
          const key = `${[...g.questions].sort().join(',')}::${g.choose}`;
          if (!mergedGroupsMap.has(key)) mergedGroupsMap.set(key, g);
        }
      }
    }

    // Deduplicate by normalized question key (merge pageIndices, keep richest text & positive marks)
    const deduped = new Map<string, DigitalPaperQuestion>();
    for (const item of results) {
      const nk = normQuestionKey(String(item.questionNumber || ''));
      if (!nk) continue;
      const existing = deduped.get(nk);
      if (!existing) {
        deduped.set(nk, { ...item });
      } else {
        const mergedText = (item.text || '').length > (existing.text || '').length ? item.text : existing.text;
        const mergedParent = (item.parentText || '').length > (existing.parentText || '').length ? item.parentText : existing.parentText;
        const mergedPages = Array.from(new Set([...(existing.pageIndices || []), ...(item.pageIndices || [])])).sort((a, b) => a - b);
        deduped.set(nk, {
          ...existing,
          text: mergedText,
          ...(mergedParent ? { parentText: mergedParent } : {}),
          marks: existing.marks && existing.marks > 0 ? existing.marks : item.marks,
          ...(mergedPages.length > 0 ? { pageIndices: mergedPages } : {}),
        });
      }
    }
    return {
      questions: Array.from(deduped.values()),
      optionalGroups: Array.from(mergedGroupsMap.values()),
    };
  }

  /**
   * Resolves a canonical `DigitalPaperStructure` for a born-digital exam PDF.
   * Returns `null` when not applicable (e.g. loose 1-page worksheet without paper metadata) so callers fall back cleanly.
   */
  static async resolveDigitalPaperStructure(params: {
    pageTexts: Array<{ pageIndex: number; text: string }>;
    geometryResults: Array<{ is_cover_page?: boolean; is_reference_insert?: boolean; has_printed_questions?: boolean } | null | undefined>;
    board?: string;
    paperCode?: string;
    examSeries?: string;
    coverTotalMarks?: number | null;
    tracker?: UsageTracker;
  }): Promise<DigitalPaperStructure | null> {
    const { pageTexts, geometryResults, board, paperCode, examSeries, coverTotalMarks = null, tracker } = params;
    const normCode = normalizeFullPaperCode(paperCode);

    // Path A: Warm DB `fullExamPapers` lookup ($0.00 LLM)
    if (normCode) {
      try {
        const papers = await QuestionDetectionService.getInstance().getExamPapersList();
        const match = (papers || []).find((p: any) => {
          const pCode = normalizeFullPaperCode(p?.metadata?.exam_code || p?.examDetails?.paperCode || p?.metadata?.paperCode || '');
          if (!pCode || pCode !== normCode) return false;
          if (examSeries) {
            const pSeries = String(p?.metadata?.exam_series || p?.examDetails?.exam_series || p?.metadata?.date || '');
            const pBoard = String(p?.metadata?.exam_board || p?.examDetails?.board || board || '');
            return isStrictSeriesMatch(examSeries, pSeries, pBoard);
          }
          return true;
        });
        if (match) {
          const fromDb = this.buildStructureFromDbPaper(match, coverTotalMarks);
          if (fromDb) {
            console.log(
              `⚡ [DIGITAL-STRUCTURE] Loaded verified structure from DB fullExamPapers for ${normCode}${examSeries ? ` ${examSeries}` : ''} (${fromDb.extractedTotalMarks}/${fromDb.expectedTotalMarks ?? '?'}m, $0.00 LLM).`
            );
            return fromDb;
          }
        }
      } catch (dbErr) {
        console.warn('⚠️ [DIGITAL-STRUCTURE] DB lookup failed, falling back to text extraction:', dbErr instanceof Error ? dbErr.message : String(dbErr));
      }
    }

    // Path B: Unified single-pass digital PDF extraction (only when paper metadata or cover total is known)
    const hasPaperIdentity = Boolean(coverTotalMarks && coverTotalMarks > 0) || Boolean(board && normCode && examSeries);
    if (!hasPaperIdentity || !Array.isArray(pageTexts) || pageTexts.length < 2) {
      return null;
    }

    const label = [board, normCode || paperCode, examSeries].filter(Boolean).join(' ').trim() || 'Digital Exam Paper';
    try {
      const liteExtracted = await this.extractStructuredDigitalPaperWithGroups({
        pageTexts,
        label,
        model: 'lite',
        tracker,
      });
      const liteQuestions = liteExtracted.questions;
      if (liteQuestions.length === 0) return null;

      let chosenSource: DigitalPaperStructure['source'] = 'llm_lite';
      let chosenQuestions = liteQuestions;
      let chosenOptionalGroups = liteExtracted.optionalGroups;
      let chosenMaps = buildStructureMapsFromQuestions(liteQuestions);

      // Mathematical Checksum + Exact Optional-Group Verification + Automatic Lite -> Helium Escalation
      let multiOptionVerified = false;
      if (coverTotalMarks && coverTotalMarks > 0 && chosenMaps.extractedTotalMarks !== coverTotalMarks) {
        if (chosenMaps.extractedTotalMarks > coverTotalMarks && chosenOptionalGroups.length > 0) {
          const coverEvidenceText = pageTexts
            .slice(0, 2)
            .map((p) => String(p.text || ''))
            .join('\n');
          const validation = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
            extractedQuestions: chosenQuestions,
            paperStatedTotal: coverTotalMarks,
            subject: label,
            paperCode: normCode || paperCode,
            coverEvidenceText,
            optionalGroups: chosenOptionalGroups,
          });
          if (validation.isComplete) {
            multiOptionVerified = true;
            console.log(
              `⚡ [DIGITAL-STRUCTURE] Multi-option paper verified via exact optionalGroups (${chosenMaps.extractedTotalMarks} raw extracted > ${coverTotalMarks} candidate total) for ${label} — skipping Helium escalation.`
            );
          }
        }
      }

      if (
        !multiOptionVerified &&
        coverTotalMarks &&
        coverTotalMarks > 0 &&
        chosenMaps.extractedTotalMarks !== coverTotalMarks
      ) {
        console.warn(
          `⚠️ [DIGITAL-STRUCTURE] Lite checksum mismatch (${chosenMaps.extractedTotalMarks}/${coverTotalMarks}) for ${label} — escalating once to gemini-helium (0 Vision tokens)...`
        );
        try {
          const heliumExtracted = await this.extractStructuredDigitalPaperWithGroups({
            pageTexts,
            label,
            model: 'fast',
            tracker,
          });
          if (heliumExtracted.questions.length > 0) {
            const heliumMaps = buildStructureMapsFromQuestions(heliumExtracted.questions);
            const liteDiff = Math.abs(chosenMaps.extractedTotalMarks - coverTotalMarks);
            const heliumDiff = Math.abs(heliumMaps.extractedTotalMarks - coverTotalMarks);
            if (
              heliumMaps.extractedTotalMarks === coverTotalMarks ||
              heliumDiff < liteDiff ||
              (heliumExtracted.optionalGroups.length > 0 && chosenOptionalGroups.length === 0)
            ) {
              chosenSource = 'llm_helium';
              chosenQuestions = heliumExtracted.questions;
              chosenOptionalGroups = heliumExtracted.optionalGroups;
              chosenMaps = heliumMaps;
            }
          }
        } catch (escErr) {
          console.warn(
            `⚠️ [DIGITAL-STRUCTURE] Helium escalation failed for ${label}; keeping Lite extraction:`,
            escErr instanceof Error ? escErr.message : String(escErr)
          );
        }
      }

      if (
        !multiOptionVerified &&
        coverTotalMarks &&
        coverTotalMarks > 0 &&
        chosenMaps.extractedTotalMarks > coverTotalMarks &&
        chosenOptionalGroups.length > 0
      ) {
        const validation = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
          extractedQuestions: chosenQuestions,
          paperStatedTotal: coverTotalMarks,
          subject: label,
          paperCode: normCode || paperCode,
          optionalGroups: chosenOptionalGroups,
        });
        if (validation.isComplete) {
          multiOptionVerified = true;
        }
      }

      const pageQuestionLists = this.buildPageQuestionLists(chosenQuestions, pageTexts.length, geometryResults);
      const checksumMatched = Boolean(
        multiOptionVerified || !coverTotalMarks || coverTotalMarks <= 0 || chosenMaps.extractedTotalMarks === coverTotalMarks
      );

      console.log(
        `⚡ [DIGITAL-STRUCTURE] Extracted unified structure via ${chosenSource} for ${label} (${chosenMaps.extractedTotalMarks}/${coverTotalMarks ?? '?'}m, checksum=${checksumMatched ? 'OK' : 'MISMATCH'}, pageMap=${pageQuestionLists ? 'READY' : 'FALLBACK'}).`
      );

      return {
        source: chosenSource,
        questions: chosenQuestions,
        subQuestionMaxScoresByBase: chosenMaps.subQuestionMaxScoresByBase,
        questionTotalsByBase: chosenMaps.questionTotalsByBase,
        extractedTotalMarks: chosenMaps.extractedTotalMarks,
        expectedTotalMarks: coverTotalMarks,
        checksumMatched,
        pageQuestionLists,
        ...(chosenOptionalGroups.length > 0 ? { optionalGroups: chosenOptionalGroups } : {}),
      };
    } catch (err) {
      console.warn(
        `⚠️ [DIGITAL-STRUCTURE] Unified extraction failed for ${label}; falling back to Fast Digital Mapper:`,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    }
  }
}
