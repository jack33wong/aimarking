/**
 * Adaptive Marking-Unit Chunk Planner & Cross-Page Stimulus Binding (Pillar 1)
 *
 * Splits ONLY large composite questions (e.g. Geography 33m/10p Q1, Economics 34m/8p Q12,
 * or any composite question containing a >= 8m LoR sub-question) into parallel marking chunks
 * (~3-4 pages / ~12-15 marks each, isolating >= 8m LoR sub-questions into their own chunk),
 * attaches referenced Source Booklet / Insert / standalone Figure pages without mutating
 * `task.sourcePages`, and deterministically re-assembles chunk results back into one canonical
 * parent `QuestionResult`.
 *
 * Compact questions (`<= 4` pages AND `<= 15` marks AND no `>= 8m` LoR sub-question),
 * standalone essays with no sub-questions, and Maths questions ALWAYS stay as 1 call ($0 extra cost).
 */

import type { MarkingTask } from '../../types/index.js';
import type { QuestionResult } from '../../types/marking.js';
import type { SubjectProfile } from '../../config/subjectProfiles.js';
import { getQuestionSortValue } from '../../services/marking/MarkingHelpers.js';
import {
  combineQuestionAndPart,
  extractQuestionScopePrefix,
  getBaseQuestionNumber,
  getScopedBaseQuestionNumber,
} from '../../utils/TextNormalizationUtils.js';

export interface ChunkPlannerOptions {
  subjectProfile?: SubjectProfile;
  maxPagesPerChunk?: number;
  maxMarksPerChunk?: number;
  lorIsolationMinMarks?: number;
}

interface SubQuestionSlice {
  key: string;
  normalizedKey: string;
  maxMarks: number;
  pages: number[];
  isHighTariffLoR: boolean;
}

const LOR_COMMAND_VERB_REGEX =
  /\b(?:evaluate|discuss|assess|to\s+what\s+extent|how\s+far|justify|examine|critically\s+analyse|compare\s+and\s+evaluate)\b/i;

const BLANK_FILLER_TEXT_REGEX =
  /^\s*(?:blank\s+page|there\s+are\s+no\s+questions\s+printed\s+on\s+this\s+page|do\s+not\s+write\s+on\s+this\s+page|acknowledgements?)\b/i;

const STIMULUS_REF_REGEX =
  /\b(extract\s+(?:[a-z]\b|\d{1,2}\b)|source\s+(?:[a-z]\b|\d{1,2}\b)|figure\s+\d+(?:\.\d+)?|fig\.?\s*\d+(?:\.\d+)?|table\s+\d+(?:\.\d+)?|graph\s+\d+(?:\.\d+)?|diagram\s+\d+(?:\.\d+)?|map\s+\d+(?:\.\d+)?|source\s+booklet|insert)\b/gi;

const VISUAL_STIMULUS_TOKEN_REGEX = /^(?:figure|table|graph|diagram|map)\s+/i;
const QUESTION_DIRECTIVE_REGEX = /\b(?:before\s+answering|for|with\s+reference\s+to)\s+question\s+(\d+)\b/gi;

const SOURCE_BOOKLET_COVER_REGEX =
  /\b(?:do\s+not\s+return\s+this\s+(?:source\s+)?booklet|source\s+booklet\s+for\s+use\s+with)\b/i;

function hasSubstantiveStimulusToken(tokens: string[]): boolean {
  return tokens.some(
    (t) =>
      t !== 'source booklet' &&
      t !== 'insert' &&
      /^(?:extract|source|figure|table|graph|diagram|map)\s+[a-z0-9]/i.test(t)
  );
}

function normKey(k: string | number | undefined | null): string {
  return String(k || '').replace(/^q/i, '').replace(/[()\s]/g, '').toLowerCase();
}

/**
 * True only when `parentNorm` is a genuine container parent of `childNorm` (e.g. `5a` -> `5ai`,
 * `7b` -> `7bi`), and false for sibling collisions like `1.1` vs `1.10` or `7bi` vs `7bii`/`7biii`.
 */
function isContainerParentOf(parentNorm: string, childNorm: string): boolean {
  if (childNorm === parentNorm || !childNorm.startsWith(parentNorm) || childNorm.length <= parentNorm.length) {
    return false;
  }
  const remainder = childNorm.slice(parentNorm.length);
  const lastParentChar = parentNorm[parentNorm.length - 1];
  const firstChildChar = remainder[0];

  // Numeric sibling guard: "1.1" is NOT a container parent of "1.10"
  if (/\d/.test(lastParentChar) && /\d/.test(firstChildChar)) {
    return false;
  }
  // Roman-numeral sibling guard: "7bi" is NOT a container parent of "7bii"/"7biii" (nor "7ei" of "7eii")
  if (/[ivx]/i.test(lastParentChar) && /^[ivx]+$/i.test(remainder)) {
    return false;
  }
  return true;
}

/**
 * Strict ownership guard preventing paper-wide foreign question keys (e.g. "1".."11", "13", "14"
 * stored on `scheme.subQuestionMaxScores` for Q12) from being misread as sub-questions of `baseQ`.
 */
function belongsToBaseQuestion(
  baseQ: string,
  rawKey: string,
  explicitRelativeNumericParts?: Set<string>
): boolean {
  const cleanedRaw = String(rawKey || '').trim().replace(/^q/i, '').trim();
  if (!cleanedRaw) return false;

  const baseScope = extractQuestionScopePrefix(baseQ);
  const baseDigits = getBaseQuestionNumber(baseQ);
  const keyScope = extractQuestionScopePrefix(cleanedRaw);
  if (keyScope && keyScope !== baseScope) {
    return false;
  }

  const unscoped = cleanedRaw.replace(/^(?:[SP]\d+-)/i, '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '');
  if (!unscoped) return false;

  if (/^[a-z(]/i.test(unscoped)) {
    return true;
  }

  const digitMatch = unscoped.match(/^(\d+)(.*)$/);
  if (digitMatch) {
    const leadingDigits = digitMatch[1];
    const rest = digitMatch[2];
    if (leadingDigits === baseDigits) {
      return rest.trim().length > 0;
    }
    return Boolean(explicitRelativeNumericParts && explicitRelativeNumericParts.has(unscoped));
  }

  return false;
}

function buildExplicitRelativeNumericParts(task: MarkingTask, baseQ: string, subMarks: Record<string, any>, subTexts: Record<string, any>): Set<string> {
  const baseDigits = getBaseQuestionNumber(baseQ);
  const prefixedCheck = (k: string) => {
    const unscoped = String(k || '').trim().replace(/^(?:[SP]\d+-)/i, '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '');
    const m = unscoped.match(/^(\d+)(.*)$/);
    return Boolean(m && m[1] === baseDigits && m[2].trim().length > 0);
  };
  const hasPrefixedSchemeKeys =
    Object.keys(subMarks).some(prefixedCheck) || Object.keys(subTexts).some(prefixedCheck);

  const relativeNumeric = new Set<string>();
  if (!hasPrefixedSchemeKeys && Array.isArray(task.subQuestionMetadata?.subQuestions)) {
    for (const sq of task.subQuestionMetadata!.subQuestions as any[]) {
      const part = String(sq?.part || '').trim().replace(/^0+(?=\d)/, '');
      if (/^\d+$/.test(part) && part !== baseDigits) {
        relativeNumeric.add(part);
      }
    }
  }
  return relativeNumeric;
}

function canonicalSubKey(baseQ: string, rawKey: string): string {
  const cleanRaw = String(rawKey || '').trim().replace(/^0+(?=\d)/, '');
  if (!cleanRaw) return '';
  if (cleanRaw === baseQ) return baseQ;
  const nk = normKey(cleanRaw);
  const bnk = normKey(baseQ);
  if (bnk && nk.startsWith(bnk)) return cleanRaw;
  return combineQuestionAndPart(baseQ, cleanRaw);
}

function collectCanonicalSubQuestions(task: MarkingTask): {
  slices: SubQuestionSlice[];
  explicitRelativeNumericParts: Set<string>;
} {
  const baseQ = getScopedBaseQuestionNumber(String(task.questionNumber || '')) || String(task.questionNumber || '').trim();
  const scheme: any = task.markingScheme || {};
  const qm: any = scheme.questionMarks && typeof scheme.questionMarks === 'object' ? scheme.questionMarks : {};
  const subMaxScores: Record<string, number> = {
    ...(qm.subQuestionMaxScores || {}),
    ...(scheme.subQuestionMaxScores || {}),
  };
  const subTexts: Record<string, string> = {
    ...(qm.subQuestionTexts || {}),
    ...(scheme.subQuestionTexts || {}),
  };
  const subMeta: Record<string, any> = {
    ...(qm.subQuestionMetadata || {}),
    ...(scheme.subQuestionMetadata || {}),
  };
  const subMarks: Record<string, any> = {
    ...(scheme.subQuestionMarks || {}),
    ...(qm.subQuestionMarks || {}),
  };

  const explicitRelativeNumericParts = buildExplicitRelativeNumericParts(task, baseQ, subMarks, subTexts);

  const keySet = new Set<string>();
  const addKey = (raw: string) => {
    if (!belongsToBaseQuestion(baseQ, raw, explicitRelativeNumericParts)) return;
    const ck = canonicalSubKey(baseQ, raw);
    if (!ck || normKey(ck) === normKey(baseQ)) return;
    keySet.add(ck);
  };

  Object.keys(subMaxScores).forEach(addKey);
  Object.keys(subMarks).forEach(addKey);
  Object.keys(subTexts).forEach(addKey);
  Object.keys(subMeta).forEach(addKey);
  if (Array.isArray(qm.subQuestionNumbers)) {
    qm.subQuestionNumbers.forEach((k: string) => addKey(String(k)));
  }
  if (Array.isArray(scheme.subQuestionNumbers)) {
    scheme.subQuestionNumbers.forEach((k: string) => addKey(String(k)));
  }
  if (Array.isArray(task.subQuestionMetadata?.subQuestions)) {
    task.subQuestionMetadata!.subQuestions.forEach((sq: any) => {
      if (sq?.part) addKey(String(sq.part));
    });
  }

  // Deduplicate keys that normalize to the same token (prefer fuller canonical format like "1.2" over "12" or "2")
  const byNorm = new Map<string, string>();
  for (const k of Array.from(keySet)) {
    const nk = normKey(k);
    const prev = byNorm.get(nk);
    if (!prev || (k.includes('.') && !prev.includes('.'))) {
      byNorm.set(nk, k);
    }
  }

  const allNormalized = Array.from(byNorm.keys());
  // Keep only leaf sub-questions (exclude container parents like "5a" when "5ai"/"5aii" exist)
  const leafNorms = allNormalized.filter(
    (nk) => !allNormalized.some((other) => isContainerParentOf(nk, other))
  );

  const pageMap = task.subQuestionPageMap || {};
  const fallbackPages = Array.isArray(task.sourcePages) ? task.sourcePages : [];

  const slices: SubQuestionSlice[] = leafNorms.map((nk) => {
    const key = byNorm.get(nk)!;
    const suffix = key.replace(new RegExp(`^${baseQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'), '');
    const dotStripped = suffix.replace(/^\./, '');

    const lookupVal = (map: Record<string, any>) =>
      map[key] ?? map[nk] ?? map[suffix] ?? map[dotStripped] ?? map[`${baseQ}.${dotStripped}`];

    const meta = lookupVal(subMeta) || {};
    const text = String(
      lookupVal(subTexts) ||
        task.subQuestionMetadata?.subQuestions?.find(
          (sq: any) => normKey(canonicalSubKey(baseQ, String(sq?.part || ''))) === nk
        )?.text ||
        ''
    );

    const spagMax = Number(meta?.spagMaxMarks ?? meta?.spag?.maxMarks ?? 0) || 0;
    const baseMax = Number(lookupVal(subMaxScores) ?? meta?.maxScore ?? meta?.totalMarks ?? 0) || 0;
    const maxMarks = baseMax + (spagMax > 0 && baseMax > 0 && !meta?.includesSpag ? spagMax : 0);

    const pagesSet = new Set<number>();
    const mapPages = pageMap[key] ?? pageMap[suffix] ?? pageMap[dotStripped];
    if (Array.isArray(mapPages)) {
      mapPages.forEach((p) => {
        if (typeof p === 'number' && Number.isFinite(p)) pagesSet.add(p);
      });
    }
    if (Array.isArray(task.aiSegmentationResults)) {
      for (const seg of task.aiSegmentationResults as any[]) {
        const segLabel = seg?.subQuestionLabel || seg?.part || '';
        if (
          segLabel &&
          belongsToBaseQuestion(baseQ, String(segLabel), explicitRelativeNumericParts) &&
          normKey(canonicalSubKey(baseQ, String(segLabel))) === nk
        ) {
          const pIdx = Number(seg?.pageIndex);
          if (Number.isFinite(pIdx)) pagesSet.add(pIdx);
        }
      }
    }
    if (Array.isArray(task.classificationBlocks)) {
      for (const cb of task.classificationBlocks as any[]) {
        if (
          cb?.part &&
          cb.part !== 'main' &&
          belongsToBaseQuestion(baseQ, String(cb.part), explicitRelativeNumericParts) &&
          normKey(canonicalSubKey(baseQ, String(cb.part))) === nk
        ) {
          const pIdx = Number(cb?.pageIndex);
          if (Number.isFinite(pIdx)) pagesSet.add(pIdx);
        }
      }
    }

    const isExplicitLoR =
      String(meta?.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
      (Array.isArray(meta?.levels) && meta.levels.length > 0);
    const hasLoRCommandVerb = LOR_COMMAND_VERB_REGEX.test(text);
    const isHighTariffLoR = maxMarks >= 8 && (isExplicitLoR || hasLoRCommandVerb);

    return {
      key,
      normalizedKey: nk,
      maxMarks,
      pages: pagesSet.size > 0 ? Array.from(pagesSet).sort((a, b) => a - b) : [...fallbackPages],
      isHighTariffLoR,
    };
  });

  return {
    slices: slices.sort((a, b) => getQuestionSortValue(a.key) - getQuestionSortValue(b.key)),
    explicitRelativeNumericParts,
  };
}

function filterRecordByChunkKeys<T>(
  record: Record<string, T> | undefined,
  baseQ: string,
  allowedNorms: Set<string>,
  explicitRelativeNumericParts?: Set<string>
): Record<string, T> | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!belongsToBaseQuestion(baseQ, k, explicitRelativeNumericParts)) continue;
    const ck = canonicalSubKey(baseQ, k);
    const nk = normKey(ck);
    if (allowedNorms.has(nk) || Array.from(allowedNorms).some((an) => isContainerParentOf(nk, an) && nk !== normKey(baseQ))) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function filterStudentWorkForChunk(
  work: string | undefined,
  baseQ: string,
  allowedNorms: Set<string>,
  allowedPages: Set<number>,
  pageAllowedPredicate?: (pIdx: number) => boolean
): string {
  const raw = String(work || '').trim();
  if (!raw) return '';
  const isPageAllowed = (pIdx: number): boolean =>
    pageAllowedPredicate ? pageAllowedPredicate(pIdx) : allowedPages.has(pIdx);

  const lines = raw.split(/\r?\n/);
  const hasSubHeaders = lines.some((l) => /\[SUB-QUESTION\s+([^\]]+)\]/i.test(l));
  if (!hasSubHeaders) {
    const hasAnyLinePageId = lines.some((l) => /\[ID:\s*p(\d+)_/i.test(l));
    if (!hasAnyLinePageId) return raw;
    const filtered = lines.filter((l) => {
      const m = l.match(/\[ID:\s*p(\d+)_/i);
      return m ? isPageAllowed(parseInt(m[1], 10)) : false;
    });
    return filtered.join('\n').trim();
  }

  const out: string[] = [];
  let inSubSection = false;
  let keepCurrentSection = false;
  for (const line of lines) {
    const hdr = line.match(/\[SUB-QUESTION\s+([^\]]+)\]/i);
    if (hdr) {
      inSubSection = true;
      const rawLbl = hdr[1].trim();
      const nk = normKey(canonicalSubKey(baseQ, rawLbl));
      keepCurrentSection = allowedNorms.has(nk) || nk === normKey(baseQ);
      if (keepCurrentSection) {
        out.push(line);
      }
      continue;
    }

    if (!inSubSection) {
      const trimmed = line.trim();
      if (!trimmed || /^Student's Work:\s*$/i.test(trimmed)) continue;
      const idMatch = line.match(/\[ID:\s*p(\d+)_/i);
      if (idMatch) {
        if (isPageAllowed(parseInt(idMatch[1], 10))) {
          out.push(line);
        }
      } else if (allowedPages.size === 0) {
        out.push(line);
      }
      continue;
    }

    if (keepCurrentSection) {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}

/**
 * Plans adaptive marking chunks for a single `MarkingTask`.
 * Returns `[task]` unchanged for Maths, standalone essays, and compact questions.
 */
export function planMarkingChunksForTask(task: MarkingTask, opts?: ChunkPlannerOptions): MarkingTask[] {
  const maxPages = opts?.maxPagesPerChunk ?? 4;
  const maxMarks = opts?.maxMarksPerChunk ?? 15;
  const lorIsolationMin = opts?.lorIsolationMinMarks ?? 8;

  if (!task || opts?.subjectProfile?.key === 'MATHS') {
    return [task];
  }
  if ((task as any)?._chunkCount && Number((task as any)._chunkCount) > 1) {
    return [task];
  }
  if (!task.subQuestionMetadata?.hasSubQuestions) {
    return [task];
  }

  // Skip chunking completely blank questions so MarkingExecutor's $0 short-circuit preserves full totalMarks.
  const hasClsWork = (task.classificationBlocks || []).some(
    (b: any) => b?.isHandwritten || (typeof b?.text === 'string' && b.text.trim().length > 0 && !b?.isPrinted)
  );
  const hasCleanedWork = (task.classificationStudentWork || '')
    .replace(/^Student's Work:\s*/i, '')
    .replace(/\[SUB-QUESTION[^\]]*\]/gi, '')
    .trim().length > 0;
  const hasHandwrittenOcr = (task.mathBlocks || []).some((b: any) => b?.isHandwritten === true);
  if (
    !hasClsWork &&
    !hasCleanedWork &&
    !hasHandwrittenOcr &&
    (task.classificationBlocks !== undefined || task.mathBlocks !== undefined)
  ) {
    return [task];
  }

  const { slices, explicitRelativeNumericParts } = collectCanonicalSubQuestions(task);
  if (slices.length < 3) {
    return [task];
  }

  const uniqueParentPages = Array.from(new Set(task.sourcePages || [])).sort((a, b) => a - b);
  const schemeTotal = Number(task.markingScheme?.totalMarks || task.markingScheme?.parentQuestionMarks || 0);
  const slicesSum = slices.reduce((s, sl) => s + sl.maxMarks, 0);
  const effectiveTotal = Math.max(schemeTotal, slicesSum);
  const hasHighTariffLoR = slices.some((sl) => sl.isHighTariffLoR && sl.maxMarks >= lorIsolationMin);

  if (uniqueParentPages.length <= maxPages && effectiveTotal <= maxMarks && !hasHighTariffLoR) {
    return [task];
  }

  // Partition into contiguous groups, isolating each >= lorIsolationMin LoR sub-question
  const groups: SubQuestionSlice[][] = [];
  let current: SubQuestionSlice[] = [];
  let currentPages = new Set<number>();
  let currentMarks = 0;

  const flush = () => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
      currentPages = new Set<number>();
      currentMarks = 0;
    }
  };

  for (const sl of slices) {
    if (sl.isHighTariffLoR && sl.maxMarks >= lorIsolationMin) {
      flush();
      groups.push([sl]);
      continue;
    }
    const nextPages = new Set<number>(currentPages);
    sl.pages.forEach((p) => nextPages.add(p));
    const nextMarks = currentMarks + sl.maxMarks;

    if (current.length > 0 && (nextPages.size > maxPages || nextMarks > maxMarks)) {
      flush();
    }
    current.push(sl);
    sl.pages.forEach((p) => currentPages.add(p));
    currentMarks += sl.maxMarks;
  }
  flush();

  if (groups.length < 2) {
    return [task];
  }

  const baseQ = getScopedBaseQuestionNumber(String(task.questionNumber || '')) || String(task.questionNumber || '').trim();
  const parentSourcePages = Array.isArray(task.sourcePages) ? task.sourcePages : [];
  const parentSourcePageSet = new Set<number>(parentSourcePages);
  const parentImages = Array.isArray(task.images) ? task.images : [];
  const scheme: any = task.markingScheme || {};
  const qm: any = scheme.questionMarks && typeof scheme.questionMarks === 'object' ? scheme.questionMarks : undefined;

  // Merge source maps across top-level scheme and nested questionMarks (matching normalizeMarkingScheme precedence)
  const srcSubMarks = { ...(scheme.subQuestionMarks || {}), ...(qm?.subQuestionMarks || {}) };
  const srcSubMaxScores = { ...(qm?.subQuestionMaxScores || {}), ...(scheme.subQuestionMaxScores || {}) };
  const srcSubTexts = { ...(qm?.subQuestionTexts || {}), ...(scheme.subQuestionTexts || {}) };
  const srcSubMeta = { ...(qm?.subQuestionMetadata || {}), ...(scheme.subQuestionMetadata || {}) };
  const srcSubGuidance = { ...(qm?.subQuestionGuidanceMap || {}), ...(scheme.subQuestionGuidanceMap || {}) };
  const srcSubAnswers = { ...(qm?.subQuestionAnswersMap || {}), ...(scheme.subQuestionAnswersMap || {}) };

  const parentHasOwnedSubScores = Object.keys(srcSubMaxScores).some((k) =>
    belongsToBaseQuestion(baseQ, k, explicitRelativeNumericParts)
  );

  const groupPagesList: Array<Set<number>> = groups.map((group) => {
    const pages = new Set<number>();
    group.forEach((s) => s.pages.forEach((p) => pages.add(p)));
    return pages;
  });
  const allAssignedPages = new Set<number>();
  for (const s of groupPagesList) {
    for (const p of s) allAssignedPages.add(p);
  }
  const groupMinPages: number[] = groupPagesList.map((s) =>
    s.size > 0 ? Math.min(...Array.from(s)) : Number.POSITIVE_INFINITY
  );
  const ownsOrphanPage = (chunkIdx: number, pIdx: number): boolean => {
    if (groupPagesList[chunkIdx].has(pIdx)) return true;
    if (allAssignedPages.has(pIdx)) return false;
    // Orphan parent page (e.g. Page 16 table between 11a p15 and 11b p17):
    // assign exclusively to the single chunk with the largest minPage <= pIdx (fallback: chunk 0).
    let ownerIdx = 0;
    let bestMin = -1;
    for (let i = 0; i < groupMinPages.length; i++) {
      const m = groupMinPages[i];
      if (Number.isFinite(m) && m <= pIdx && m >= bestMin) {
        bestMin = m;
        ownerIdx = i;
      }
    }
    return chunkIdx === ownerIdx;
  };

  const parentRefImages: string[] = Array.isArray((task as any).referenceStimulusImages)
    ? (task as any).referenceStimulusImages.filter((img: any) => typeof img === 'string' && img.trim().length > 0)
    : [];
  const parentStimulusEntries: Array<{ imageData: string; tokens: string[] }> = Array.isArray(
    (task as any)._stimulusImageEntries
  )
    ? (task as any)._stimulusImageEntries
    : [];
  const parentHasVisualRef = extractStimulusRefsFromText(
    [String(task.questionText || ''), ...Object.values(srcSubTexts || {}).map((v) => String(v || ''))].join('\n')
  ).some((t) => VISUAL_STIMULUS_TOKEN_REGEX.test(t));

  const plannedChunks = groups.map((group, idx) => {
    const allowedNorms = new Set(group.map((s) => s.normalizedKey));
    const allowedKeys = group.map((s) => s.key);
    const chunkPagesSet = new Set<number>(groupPagesList[idx]);

    // Filter student work first, then ensure every physical p{N}_ line ID referenced by this chunk
    // is included in chunkPages so MarkingPromptAdapter never falls back to relative page 0.
    const chunkStudentWork = filterStudentWorkForChunk(
      task.classificationStudentWork,
      baseQ,
      allowedNorms,
      chunkPagesSet,
      (pIdx) => ownsOrphanPage(idx, pIdx)
    );
    const workOnlyPages = new Set<number>();
    const linePageRegex = /\[ID:\s*p(\d+)_/gi;
    let linePageMatch: RegExpExecArray | null;
    while ((linePageMatch = linePageRegex.exec(chunkStudentWork)) !== null) {
      const pIdx = parseInt(linePageMatch[1], 10);
      if (Number.isFinite(pIdx) && parentSourcePageSet.has(pIdx)) {
        chunkPagesSet.add(pIdx);
        workOnlyPages.add(pIdx);
      }
    }
    if (
      chunkPagesSet.size >= parentSourcePages.length &&
      parentSourcePages.length >= 5 &&
      workOnlyPages.size > 0 &&
      workOnlyPages.size < parentSourcePages.length
    ) {
      chunkPagesSet.clear();
      for (const wp of workOnlyPages) chunkPagesSet.add(wp);
    }

    const chunkPages = chunkPagesSet.size > 0
      ? Array.from(chunkPagesSet).sort((a, b) => a - b)
      : [...parentSourcePages];

    // Map images matching chunkPages while preserving order
    const chunkImages: string[] = [];
    for (const pIdx of chunkPages) {
      const pos = parentSourcePages.indexOf(pIdx);
      if (pos >= 0 && parentImages[pos]) {
        chunkImages.push(parentImages[pos]);
      }
    }
    const effectiveImages = chunkImages.length > 0 ? chunkImages : parentImages.slice(0, maxPages);

    const chunkMarks = group.reduce((s, sl) => s + sl.maxMarks, 0);
    const filteredSubMarks =
      filterRecordByChunkKeys(srcSubMarks, baseQ, allowedNorms, explicitRelativeNumericParts) || {};
    const filteredSubMaxScores: Record<string, number> = {
      ...(filterRecordByChunkKeys(srcSubMaxScores, baseQ, allowedNorms, explicitRelativeNumericParts) || {}),
    };
    const filteredSubTexts =
      filterRecordByChunkKeys(srcSubTexts, baseQ, allowedNorms, explicitRelativeNumericParts) || {};
    const filteredSubMeta = filterRecordByChunkKeys(srcSubMeta, baseQ, allowedNorms, explicitRelativeNumericParts);
    const filteredSubGuidance = filterRecordByChunkKeys(
      srcSubGuidance,
      baseQ,
      allowedNorms,
      explicitRelativeNumericParts
    );
    const filteredSubAnswers = filterRecordByChunkKeys(
      srcSubAnswers,
      baseQ,
      allowedNorms,
      explicitRelativeNumericParts
    );

    // Guarantee every chunk slice with a known max score is present in filteredSubMaxScores
    // so normalizeMarkingScheme never encounters an empty subQuestionMaxScores or falls back to totalMarks.
    for (const sl of group) {
      if (sl.maxMarks > 0) {
        const alreadyHas = Object.keys(filteredSubMaxScores).some(
          (k) => normKey(canonicalSubKey(baseQ, k)) === sl.normalizedKey
        );
        if (!alreadyHas) {
          filteredSubMaxScores[sl.key] = sl.maxMarks;
        }
      }
    }

    const scopedScheme: any = {
      ...scheme,
      subQuestionNumbers: allowedKeys,
      subQuestionMarks: filteredSubMarks,
      subQuestionMaxScores: filteredSubMaxScores,
      subQuestionTexts: filteredSubTexts,
      subQuestionMetadata: filteredSubMeta,
      subQuestionGuidanceMap: filteredSubGuidance,
      subQuestionAnswersMap: filteredSubAnswers,
      totalMarks: chunkMarks > 0 ? chunkMarks : scheme.totalMarks,
      parentQuestionMarks: chunkMarks > 0 ? chunkMarks : scheme.parentQuestionMarks,
      ...(qm
        ? {
            questionMarks: {
              ...qm,
              subQuestionNumbers: allowedKeys,
              subQuestionMarks: filteredSubMarks,
              subQuestionMaxScores: filteredSubMaxScores,
              subQuestionTexts: filteredSubTexts,
              subQuestionMetadata: filteredSubMeta,
              subQuestionGuidanceMap: filteredSubGuidance,
              subQuestionAnswersMap: filteredSubAnswers,
              totalMarks: chunkMarks > 0 ? chunkMarks : qm.totalMarks,
            },
          }
        : {}),
    };

    const chunkMathBlocks = Array.isArray(task.mathBlocks)
      ? task.mathBlocks.filter((b: any) => b?.pageIndex === undefined || chunkPagesSet.has(Number(b.pageIndex)))
      : [];
    const chunkSegResults = Array.isArray(task.aiSegmentationResults)
      ? task.aiSegmentationResults.filter((seg: any) => {
          const lbl = seg?.subQuestionLabel || seg?.part || '';
          if (lbl && belongsToBaseQuestion(baseQ, String(lbl), explicitRelativeNumericParts)) {
            const nk = normKey(canonicalSubKey(baseQ, String(lbl)));
            if (nk !== normKey(baseQ)) return allowedNorms.has(nk);
          }
          return seg?.pageIndex === undefined || chunkPagesSet.has(Number(seg.pageIndex));
        })
      : [];
    const chunkClsBlocks = Array.isArray(task.classificationBlocks)
      ? task.classificationBlocks.filter((cb: any) => {
          if (cb?.part && cb.part !== 'main' && belongsToBaseQuestion(baseQ, String(cb.part), explicitRelativeNumericParts)) {
            const nk = normKey(canonicalSubKey(baseQ, String(cb.part)));
            return allowedNorms.has(nk);
          }
          return cb?.pageIndex === undefined || chunkPagesSet.has(Number(cb.pageIndex));
        })
      : [];
    const chunkSubMeta = (task.subQuestionMetadata?.subQuestions || []).filter((sq: any) => {
      if (!sq?.part || !belongsToBaseQuestion(baseQ, String(sq.part), explicitRelativeNumericParts)) return false;
      const nk = normKey(canonicalSubKey(baseQ, String(sq.part)));
      return allowedNorms.has(nk);
    });
    const chunkSubPageMap =
      filterRecordByChunkKeys(task.subQuestionPageMap as any, baseQ, allowedNorms, explicitRelativeNumericParts) || {};

    // Filter redundant visual stimulus images on pure-text chunks (e.g. 6c/6d) while keeping full sourceExtracts text
    let chunkRefImages: string[] | undefined;
    if (parentRefImages.length > 0) {
      const chunkTextCorpus = [
        ...Object.values(filteredSubTexts).map((v) => String(v || '')),
        ...chunkSubMeta.map((sq: any) => String(sq?.text || '')),
      ].join('\n');
      const chunkVisualRefs = extractStimulusRefsFromText(chunkTextCorpus).filter((t) =>
        VISUAL_STIMULUS_TOKEN_REGEX.test(t)
      );
      if (parentHasVisualRef && chunkVisualRefs.length === 0) {
        chunkRefImages = [];
      } else if (chunkVisualRefs.length > 0 && parentStimulusEntries.length > 0) {
        const narrowed = parentStimulusEntries
          .filter((entry) => entry.tokens.some((tok) => chunkVisualRefs.includes(tok)))
          .map((entry) => entry.imageData)
          .slice(0, 2);
        chunkRefImages = narrowed.length > 0 ? narrowed : parentRefImages;
      } else {
        chunkRefImages = parentRefImages;
      }
    }

    return {
      ...task,
      sourcePages: chunkPages,
      images: effectiveImages,
      imageData: effectiveImages[0] || task.imageData,
      ...(chunkRefImages !== undefined ? { referenceStimulusImages: chunkRefImages } : {}),
      mathBlocks: chunkMathBlocks,
      aiSegmentationResults: chunkSegResults,
      classificationBlocks: chunkClsBlocks,
      classificationStudentWork: chunkStudentWork,
      subQuestionMetadata: {
        hasSubQuestions: chunkSubMeta.length > 0 || allowedKeys.length > 0,
        subQuestions: chunkSubMeta,
      },
      subQuestionPageMap: chunkSubPageMap,
      markingScheme: scopedScheme,
      _parentQuestionNumber: String(task.questionNumber),
      _chunkIndex: idx,
      _chunkCount: groups.length,
      _chunkSubQuestions: allowedKeys,
      _chunkKey: `${task.questionNumber}__chunk_${idx}`,
    } as any;
  });

  // Hard safety invariant: abort chunking rather than ever emitting phantom/inflated/empty chunks
  const chunkTotalSum = plannedChunks.reduce((s, c) => s + Number(c.markingScheme?.totalMarks || 0), 0);
  const hasEmptyChunkMaxScores =
    parentHasOwnedSubScores &&
    plannedChunks.some((c) => Object.keys(c.markingScheme?.subQuestionMaxScores || {}).length === 0);
  if (
    plannedChunks.length > slices.length ||
    hasEmptyChunkMaxScores ||
    (effectiveTotal > 0 && chunkTotalSum > effectiveTotal) ||
    (parentHasOwnedSubScores && effectiveTotal > 0 && chunkTotalSum < effectiveTotal)
  ) {
    console.warn(
      `⚠️ [CHUNK-PLANNER] Safety guard aborted chunking for Q${task.questionNumber}: chunks=${plannedChunks.length}, slices=${slices.length}, sum=${chunkTotalSum}, effectiveTotal=${effectiveTotal}, emptyMaxScores=${hasEmptyChunkMaxScores}`
    );
    return [task];
  }

  return plannedChunks;
}

function normalizeStimulusToken(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/\bfig\.?\s*/g, 'figure ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractStimulusRefsFromText(text: string): string[] {
  const refs = new Set<string>();
  STIMULUS_REF_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STIMULUS_REF_REGEX.exec(text || '')) !== null) {
    const token = normalizeStimulusToken(m[1]);
    if (token) refs.add(token);
  }
  return Array.from(refs);
}

/**
 * Attaches referenced Source Booklet / Insert pages and standalone in-booklet stimulus pages
 * (e.g. Chemistry Figure 4 p.12, Economics Extracts A/B/C & Figure 1 p.30-31) to matching tasks
 * as read-only text (`markingScheme.sourceExtracts`) and separate read-only visual images
 * (`task.referenceStimulusImages`, max 2) WITHOUT modifying `task.sourcePages`.
 */
export function attachStimulusAndReferencePages(params: {
  tasks: MarkingTask[];
  standardizedPages: any[];
  allPagesOcrData?: any[];
  geometryResults?: any[];
  pageTextByPageIndex?: Map<number, string>;
  pageSortMap?: any[];
  oldToNewIndex?: Map<number, number>;
  extraStimulusPages?: Array<{ pageIndex: number; text: string; imageData?: string; isInsert?: boolean }>;
}): void {
  const {
    tasks,
    standardizedPages = [],
    allPagesOcrData = [],
    geometryResults = [],
    pageTextByPageIndex,
    pageSortMap = [],
    oldToNewIndex,
    extraStimulusPages = [],
  } = params;
  if (!Array.isArray(tasks) || tasks.length === 0 || (standardizedPages.length === 0 && extraStimulusPages.length === 0)) return;

  const metaPageSet = new Set<number>();
  for (const p of pageSortMap) {
    if (p?.isMeta || p?.isReferenceInsert) {
      const mapped = oldToNewIndex?.get(p.originalIdx);
      if (mapped !== undefined) metaPageSet.add(mapped);
    }
  }

  interface CandidateStimulusPage {
    pageIndex: number;
    text: string;
    tokens: string[];
    imageData?: string;
    isInsert: boolean;
    isFromEjectedRef?: boolean;
  }

  const candidatePages: CandidateStimulusPage[] = [];
  for (let i = 0; i < standardizedPages.length; i++) {
    const page = standardizedPages[i];
    const pIdx = Number(page?.pageIndex ?? i);
    const geo = geometryResults[i] || geometryResults[pIdx];
    const sortEntry = pageSortMap.find((s) => (oldToNewIndex?.get(s.originalIdx) ?? s.originalIdx) === pIdx);
    const isInsert = Boolean(geo?.is_reference_insert || sortEntry?.isReferenceInsert);
    const isMeta = isInsert || metaPageSet.has(pIdx) || Boolean(sortEntry?.isMeta);
    const isCover = Boolean(geo?.is_cover_page && !isInsert);
    if (isCover) continue;

    const ocrEntry = allPagesOcrData.find((o) => o?.pageIndex === pIdx);
    const ocrText = Array.isArray(ocrEntry?.ocrData?.mathBlocks)
      ? ocrEntry.ocrData.mathBlocks
          .map((b: any) => b?.googleVisionText || b?.mathpixLatex || b?.text || '')
          .join(' ')
      : '';
    const digitalText = pageTextByPageIndex?.get(pIdx) || '';
    const text = (digitalText.trim().length >= 30 ? digitalText : ocrText).trim();
    if (!text || BLANK_FILLER_TEXT_REGEX.test(text)) continue;

    const tokens = extractStimulusRefsFromText(text);
    const hasStandaloneHeading = hasSubstantiveStimulusToken(tokens);
    if (isInsert && (!hasStandaloneHeading || SOURCE_BOOKLET_COVER_REGEX.test(text))) continue;
    if (!isInsert && !(isMeta && hasStandaloneHeading)) continue;

    candidatePages.push({
      pageIndex: pIdx,
      text: text.length > 3500 ? `${text.slice(0, 3497).trimEnd()}...` : text,
      tokens,
      imageData: page?.imageData,
      isInsert,
      isFromEjectedRef: false,
    });
  }

  for (const extra of extraStimulusPages) {
    const text = String(extra?.text || '').trim();
    if (!text || BLANK_FILLER_TEXT_REGEX.test(text)) continue;
    const tokens = extractStimulusRefsFromText(text);
    const hasStandaloneHeading = hasSubstantiveStimulusToken(tokens);
    const isInsert = Boolean(extra?.isInsert);
    if (!hasStandaloneHeading) continue;
    if (isInsert && SOURCE_BOOKLET_COVER_REGEX.test(text)) continue;
    candidatePages.push({
      pageIndex: Number(extra.pageIndex),
      text: text.length > 3500 ? `${text.slice(0, 3497).trimEnd()}...` : text,
      tokens,
      imageData: extra.imageData,
      isInsert,
      isFromEjectedRef: true,
    });
  }

  if (candidatePages.length === 0) return;

  for (const task of tasks) {
    const scheme: any = task.markingScheme;
    if (!scheme) continue;

    const taskBaseQ = getBaseQuestionNumber(String(task.questionNumber || ''));
    const taskTextParts = [
      String(task.questionText || ''),
      ...Object.values(scheme.subQuestionTexts || {}).map((v) => String(v || '')),
    ];
    const refs = extractStimulusRefsFromText(taskTextParts.join('\n'));

    const taskPages = new Set<number>(task.sourcePages || []);
    const wantsFullInsert = refs.includes('source booklet') || refs.includes('insert');

    const matchesQuestionDirective = (cpText: string): boolean => {
      if (!taskBaseQ) return false;
      QUESTION_DIRECTIVE_REGEX.lastIndex = 0;
      let dm: RegExpExecArray | null;
      while ((dm = QUESTION_DIRECTIVE_REGEX.exec(cpText || '')) !== null) {
        if (dm[1] === taskBaseQ) return true;
      }
      return false;
    };

    const matched = candidatePages.filter((cp) => {
      // Never apply compacted student taskPages collision filter to ejected Reference QP pages
      if (!cp.isFromEjectedRef && taskPages.has(cp.pageIndex)) return false;
      if (wantsFullInsert && cp.isInsert && hasSubstantiveStimulusToken(cp.tokens)) return true;
      if (refs.some((r) => r !== 'source booklet' && r !== 'insert' && cp.tokens.includes(r))) return true;
      if (matchesQuestionDirective(cp.text)) return true;
      return false;
    });
    if (matched.length === 0) continue;

    // Companion extract inclusion: if a matched page has Extract A / Source A or mentions "extracts (A and B)",
    // also include adjacent sibling Extract B / Source B pages (+1..+2) from the same origin.
    const matchedSet = new Set<CandidateStimulusPage>(matched);
    for (const m of [...matched]) {
      const hasCompanionSignal =
        m.tokens.some((t) => /^(?:extract|source)\s+a$/i.test(t)) ||
        /\b(?:extracts?|sources?)\s*\(\s*a\s+and\s+b\s*\)/i.test(m.text);
      if (!hasCompanionSignal) continue;
      for (const cp of candidatePages) {
        if (matchedSet.has(cp)) continue;
        if (Boolean(cp.isFromEjectedRef) !== Boolean(m.isFromEjectedRef)) continue;
        if (!cp.isFromEjectedRef && taskPages.has(cp.pageIndex)) continue;
        if (cp.pageIndex > m.pageIndex && cp.pageIndex <= m.pageIndex + 2) {
          if (cp.tokens.some((t) => /^(?:extract|source)\s+b$/i.test(t))) {
            matched.push(cp);
            matchedSet.add(cp);
          }
        }
      }
    }

    // Deduplicate and append read-only text extracts
    const existingExtracts: Array<{ id: string; title: string; fullText: string }> = Array.isArray(scheme.sourceExtracts)
      ? [...scheme.sourceExtracts]
      : typeof scheme.sourceExtracts === 'string' && scheme.sourceExtracts.trim()
        ? [{ id: 'Existing', title: 'Reference Material', fullText: scheme.sourceExtracts.trim() }]
        : [];
    const seenIds = new Set(existingExtracts.map((e) => e.id));

    const refImages: string[] = Array.isArray((task as any).referenceStimulusImages)
      ? [...(task as any).referenceStimulusImages]
      : [];
    const seenImg = new Set(refImages);
    const stimulusImageEntries: Array<{ imageData: string; tokens: string[] }> = Array.isArray(
      (task as any)._stimulusImageEntries
    )
      ? [...(task as any)._stimulusImageEntries]
      : [];

    for (const cp of matched) {
      const id = `RefPage_${cp.pageIndex + 1}`;
      if (!seenIds.has(id)) {
        seenIds.add(id);
        existingExtracts.push({
          id,
          title: `[REFERENCE STIMULUS — READ-ONLY, DO NOT ANNOTATE] (PDF Page ${cp.pageIndex + 1})`,
          fullText: cp.text,
        });
      }
      const needsVisual = cp.tokens.some((t) => VISUAL_STIMULUS_TOKEN_REGEX.test(t));
      if (needsVisual && cp.imageData && !seenImg.has(cp.imageData) && refImages.length < 2) {
        seenImg.add(cp.imageData);
        refImages.push(cp.imageData);
        stimulusImageEntries.push({ imageData: cp.imageData, tokens: cp.tokens });
      }
    }

    scheme.sourceExtracts = existingExtracts;
    if (refImages.length > 0) {
      (task as any).referenceStimulusImages = refImages;
      (task as any)._stimulusImageEntries = stimulusImageEntries;
    }
  }
}

/**
 * Deterministically re-assembles chunked `QuestionResult` entries back into a single
 * canonical parent `QuestionResult`. Unchunked results pass through untouched.
 */
export function reassembleChunkedQuestionResults(
  results: QuestionResult[],
  parentTasksByNumber: Map<string, MarkingTask>
): QuestionResult[] {
  if (!Array.isArray(results) || results.length === 0 || parentTasksByNumber.size === 0) {
    return results;
  }

  const unchunked: QuestionResult[] = [];
  const grouped = new Map<string, Array<{ res: QuestionResult; chunkIdx: number; chunkSubQuestions: string[] }>>();

  for (const res of results) {
    const parentNum = (res as any)?._parentQuestionNumber;
    if (!parentNum || !parentTasksByNumber.has(String(parentNum))) {
      unchunked.push(res);
      continue;
    }
    const key = String(parentNum);
    const list = grouped.get(key) || [];
    list.push({
      res,
      chunkIdx: Number((res as any)._chunkIndex ?? 0),
      chunkSubQuestions: Array.isArray((res as any)._chunkSubQuestions) ? (res as any)._chunkSubQuestions : [],
    });
    grouped.set(key, list);
  }

  const merged: QuestionResult[] = [...unchunked];

  for (const [parentNum, chunks] of grouped.entries()) {
    chunks.sort((a, b) => a.chunkIdx - b.chunkIdx);
    const parentTask = parentTasksByNumber.get(parentNum)!;
    const baseQ = getScopedBaseQuestionNumber(parentNum) || parentNum;
    const parentNorm = normKey(baseQ);

    const seenCrossChunkAnnoKeys = new Set<string>();
    const allAnnotations = chunks
      .flatMap((c) => {
        const chunkAllowedNorms = new Set(
          c.chunkSubQuestions.map((k) => normKey(canonicalSubKey(baseQ, k))).filter(Boolean)
        );
        const list = Array.isArray(c.res.annotations) ? c.res.annotations : [];
        const thisChunkKeys: string[] = [];
        const singleChunkSubLabel = c.chunkSubQuestions.length === 1 ? String(c.chunkSubQuestions[0] || '').trim() : '';
        const kept = list
          .filter((a: any) => {
            if (chunkAllowedNorms.size > 0 && a?.subQuestion) {
              const aNorm = normKey(canonicalSubKey(baseQ, String(a.subQuestion)));
              if (aNorm && aNorm !== parentNorm && !chunkAllowedNorms.has(aNorm)) {
                return false;
              }
            }
            const anchorId = a?.line_id || a?.linked_ocr_id;
            if (anchorId) {
              const dedupKey = `${normKey(a?.subQuestion)}|${a?.pageIndex ?? ''}|${a?.line_id || ''}|${a?.linked_ocr_id || ''}|${String(a?.text || '').trim()}|${a?.marks ?? ''}|${String(a?.reasoning || '').trim().toLowerCase()}`;
              if (seenCrossChunkAnnoKeys.has(dedupKey)) return false;
              thisChunkKeys.push(dedupKey);
            }
            return true;
          })
          .map((a: any) => {
            if (singleChunkSubLabel && !String(a?.subQuestion || '').trim()) {
              return { ...a, subQuestion: singleChunkSubLabel };
            }
            return a;
          });
        // Commit keys only AFTER finishing this chunk so distinct annotations inside the same
        // chunk (e.g. 4 diagram ticks sharing line_id="p3_visual_drawing_12_32") are never dropped.
        for (const k of thisChunkKeys) {
          seenCrossChunkAnnoKeys.add(k);
        }
        return kept;
      })
      .sort((a: any, b: any) => {
        const subDiff = getQuestionSortValue(a?.subQuestion) - getQuestionSortValue(b?.subQuestion);
        if (subDiff !== 0) return subDiff;
        const pageDiff = Number(a?.pageIndex ?? 0) - Number(b?.pageIndex ?? 0);
        if (pageDiff !== 0) return pageDiff;
        return Number(a?.bbox?.[1] ?? 0) - Number(b?.bbox?.[1] ?? 0);
      });

    const subQuestionRubrics: Record<string, any> = {};
    for (const c of chunks) {
      const sr = (c.res as any).subQuestionRubrics;
      if (sr && typeof sr === 'object') {
        Object.assign(subQuestionRubrics, sr);
      } else if (
        (c.res as any).rubricEvaluation &&
        (c.res as any).rubricEvaluation.scoringType !== 'POINT_BASED' &&
        c.chunkSubQuestions.length === 1
      ) {
        subQuestionRubrics[c.chunkSubQuestions[0]] = (c.res as any).rubricEvaluation;
      }
    }

    const rawAwardedMarks = chunks.reduce((s, c) => s + Number(c.res.score?.awardedMarks ?? (c.res as any).awardedMarks ?? 0), 0);
    const rawTotalMarks = chunks.reduce((s, c) => s + Number(c.res.score?.totalMarks ?? (c.res as any).totalMarks ?? 0), 0);
    const parentSchemeTotal = Number(
      parentTask.markingScheme?.totalMarks || parentTask.markingScheme?.parentQuestionMarks || 0
    );
    const totalMarks = parentSchemeTotal > 0 && rawTotalMarks > parentSchemeTotal ? parentSchemeTotal : rawTotalMarks;
    const awardedMarks = totalMarks > 0 ? Math.min(rawAwardedMarks, totalMarks) : rawAwardedMarks;
    const usageTokens = chunks.reduce((s, c) => s + Number(c.res.usageTokens ?? 0), 0);
    const inputTokens = chunks.reduce((s, c) => s + Number((c.res as any).inputTokens ?? 0), 0);
    const outputTokens = chunks.reduce((s, c) => s + Number((c.res as any).outputTokens ?? 0), 0);

    const excludedMap = new Map<string, any>();
    for (const c of chunks) {
      const exList = (c.res as any).excludedSubQuestions;
      if (Array.isArray(exList)) {
        for (const ex of exList) {
          const k = String(ex?.subQuestion || '');
          if (k && !excludedMap.has(k)) excludedMap.set(k, ex);
        }
      }
    }

    const feedbackParts = chunks
      .map((c) => String((c.res as any).overallPerformanceSummary || (c.res as any).feedback || '').trim())
      .filter(Boolean);

    const base: any = {
      ...chunks[0].res,
      questionNumber: parentNum,
      score: {
        ...(chunks[0].res.score || {}),
        awardedMarks,
        totalMarks,
        scoreText: `${awardedMarks}/${totalMarks}`,
      },
      awardedMarks,
      totalMarks,
      marks: totalMarks,
      annotations: allAnnotations,
      pageIndex: parentTask.sourcePages?.[0] ?? 0,
      sourceImageIndices: parentTask.sourcePages || [],
      usageTokens,
      inputTokens,
      outputTokens,
      studentWork: parentTask.classificationStudentWork || chunks[0].res.studentWork || '',
      questionText: parentTask.questionText || chunks[0].res.questionText || '',
      databaseQuestionText: parentTask.databaseQuestionText || chunks[0].res.databaseQuestionText || '',
      markingScheme: parentTask.markingScheme || chunks[0].res.markingScheme,
      _scoreReconciledByAuditor: true,
      _secondPassAdjusted: chunks.some((c) => Boolean((c.res as any)._secondPassAdjusted)),
      overallPerformanceSummary: feedbackParts.join(' '),
      ...(Object.keys(subQuestionRubrics).length > 0 ? { subQuestionRubrics } : {}),
      ...(excludedMap.size > 0 ? { excludedSubQuestions: Array.from(excludedMap.values()) } : {}),
    };
    delete base._parentQuestionNumber;
    delete base._chunkIndex;
    delete base._chunkCount;
    delete base._chunkSubQuestions;
    delete base._chunkKey;

    merged.push(base as QuestionResult);
  }

  return merged;
}
