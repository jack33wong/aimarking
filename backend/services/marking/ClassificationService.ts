import type { ModelType } from '../../types/index.js';
import crypto from 'crypto';
import { ModelProvider } from '../../utils/ModelProvider.js';
import { getPrompt } from '../../config/prompts.js';
import * as path from 'path';
import { getModelConfig, validateModel } from '../../config/aiModels.js';
import { ErrorHandler } from '../../utils/errorHandler.js';
import { getBaseQuestionNumber, getScopedBaseQuestionNumber, extractQuestionScopePrefix, combineQuestionAndPart, mergeSubPartLabels } from '../../utils/TextNormalizationUtils.js';
import { scopeDuplicateMapperPages, bindScopedQuestionNumbersOnPage, reconcileBlankReferenceQpPageMaps } from './DuplicateQuestionScopeService.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { getFirestore } from '../../config/firebase.js';
import { type MarkingScope, isPageInScope, isQuestionInScope } from './MarkingScopeUtils.js';
import { isEvalColdCache, namespaceMemoryKey, resolveCacheCollection } from '../../utils/EvalEnvironment.js';
import { recordPassiveFirestoreCacheHit } from '../../utils/ProductionCassetteRecorder.js';
import {
  resolveSingleDbPaperCandidate,
  verifyCanaryChunkAndLateAnchor,
  backfillSkippedPrintedTextFromDb,
  SKIP_PRINTED_TEXT_SYSTEM_RULE,
  SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE,
  SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE,
  ANTI_RECITATION_RETRY_SYSTEM_RULE,
  type DbSkipContext,
  type LockedDbPaperCandidate
} from './ClassificationDbSkipGuard.js';

export function isRecitationBlockError(error: any): boolean {
  const msg = String(error?.message || error || '').toLowerCase();
  return msg.includes('recitation') || msg.includes('promptfeedback') || msg.includes('blockreason');
}

/**
 * Returns true ONLY when a born-digital Reference Question Paper page consists purely of
 * dotted/lined answer-space filler, headers/footers, and continuation labels (no actual question prompt).
 */
export function isBlankLinedReferenceQpPage(digitalPageText: string | undefined): boolean {
  if (!digitalPageText || typeof digitalPageText !== 'string') return false;
  if (digitalPageText.trim().length === 0) return false;

  const hasPromptSignal =
    /\(\d{1,2}\)|\[\d{1,2}\s*marks?\]|\b(?:explain|discuss|assess|evaluate|calculate|draw|state|define|identify|outline|compare|examine|refer\s+to|with\s+reference\s+to|which\s+one\s+of\s+the\s+following)\b/i.test(
      digitalPageText
    );
  if (hasPromptSignal) return false;

  const stripped = digitalPageText
    .replace(/\bPMT\b/gi, ' ')
    .replace(/\*[A-Z]\d+[A-Z]\d+\*/gi, ' ')
    .replace(/Turn\s+over/gi, ' ')
    .replace(/BLANK\s+PAGE/gi, ' ')
    .replace(/DO\s+NOT\s+WRITE\s+IN\s+THIS\s+AREA/gi, ' ')
    .replace(/Continuation\s+space\s+for\s+Question\s+\d+[a-z()0-9.\s]*/gi, ' ')
    .replace(/Question\s+\d+[a-z()0-9.\s]*continued/gi, ' ')
    .replace(/\(?\s*Total\s+for\s+Question\s+\d+\s*=\s*\d+\s*marks?\s*\)?/gi, ' ')
    .replace(/\(?\s*Total\s+for\s+Section\s+[A-Z0-9]+\s*=\s*\d+\s*marks?\s*\)?/gi, ' ')
    .replace(/\(?\s*Total\s+for\s+Paper\s*=\s*\d+\s*marks?\s*\)?/gi, ' ')
    .replace(/(?:\.\s*){2,}/g, ' ')
    .replace(/_{2,}/g, ' ')
    .replace(/\b\d{1,3}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return stripped.length < 40;
}

/**
 * Returns true ONLY for born-digital Reference QP answer-space pages that repeat a single
 * sub-question prompt already covered by a non-dotted prompt sheet (e.g. P11 repeating 6a from P10)
 * padded heavily with dots (> 50%). Never call on student scripts or single-PDF exams.
 */
export function isDuplicateDottedSubQuestionRefPage(params: {
  digitalPageText: string | undefined;
  mappedLabels: string[];
  coveredLabelsByNonDottedPages: Set<string>;
}): boolean {
  const { digitalPageText, mappedLabels, coveredLabelsByNonDottedPages } = params;
  if (!digitalPageText || typeof digitalPageText !== 'string') return false;
  if (!Array.isArray(mappedLabels) || mappedLabels.length === 0) return false;
  if (!coveredLabelsByNonDottedPages || coveredLabelsByNonDottedPages.size === 0) return false;

  const len = digitalPageText.length;
  if (len < 400) return false;
  const dotCount = (digitalPageText.match(/\./g) || []).length;
  if (dotCount / len <= 0.50) return false;

  const stripped = digitalPageText
    .replace(/(?:\.\s*){2,}/g, ' ')
    .replace(/_{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length >= 350) return false;

  const normalizeLbl = (s: string) => String(s || '').toLowerCase().replace(/[()\s]/g, '');
  const coveredNorm = new Set<string>(Array.from(coveredLabelsByNonDottedPages).map(normalizeLbl));
  return mappedLabels.every((lbl) => {
    const n = normalizeLbl(lbl);
    return n.length > 0 && coveredNorm.has(n);
  });
}

/**
 * Repairs malformed Gemini coordinate tuples inside compact `"w"` arrays:
 * - `["text","21,42,65,3]` -> `["text",21,42,65,3]`
 * - `["text","35",24,49,3]` -> `["text",35,24,49,3]`
 */
export function repairMalformedCoordinateTuples(jsonStr: string): string {
  if (!jsonStr || typeof jsonStr !== 'string') return jsonStr;
  return jsonStr
    .replace(/,"(\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3})\s*\]/g, ',$1]')
    .replace(/,"(\d{1,3})"\s*,\s*(\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3})\s*\]/g, ',$1,$2]');
}

export function shouldUseDirectSmallBatchClassification(params: {
  imageCount: number;
  isMapperMocked: boolean;
  isVerbatimProse: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = params.env || process.env;
  if (params.isMapperMocked) return false;
  if (!(params.imageCount > 0 && params.imageCount <= 5)) return false;
  if (params.isVerbatimProse) return false;
  if (env.DISABLE_SMALL_UPLOAD_MAPPER_SKIP === 'true') return false;
  if (env.NODE_ENV === 'test' && env.FORCE_SMALL_UPLOAD_DIRECT_BATCH !== 'true') return false;
  return true;
}

export interface OptionalQuestionGroup {
  questions: string[]; // Base question numbers in this mutually-exclusive group (e.g. ["6", "7"])
  choose: number;      // How many questions a student must answer from this group (e.g. 1)
}

export function normalizeOptionalGroups(raw: any): OptionalQuestionGroup[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const groups: OptionalQuestionGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawQs = Array.isArray(item.questions) ? item.questions : (Array.isArray(item.qs) ? item.qs : []);
    const rawChoose = Number(item.choose ?? item.ch);
    const normalizedQs: string[] = [];
    const seen = new Set<string>();
    for (const q of rawQs) {
      const s = String(q ?? '').trim().replace(/^(?:question|q)\s*/i, '');
      const base = getScopedBaseQuestionNumber(s) || getBaseQuestionNumber(s) || s;
      if (base && !seen.has(base)) {
        seen.add(base);
        normalizedQs.push(base);
      }
    }
    if (
      normalizedQs.length >= 2 &&
      Number.isInteger(rawChoose) &&
      rawChoose >= 1 &&
      rawChoose < normalizedQs.length
    ) {
      groups.push({ questions: normalizedQs, choose: rawChoose });
    }
  }
  return groups.length > 0 ? groups : undefined;
}

export interface ClassificationResult {
  category: "questionOnly" | "questionAnswer" | "metadata" | "frontPage" | "markScheme";
  reasoning: string;
  apiUsed: string;
  questions?: Array<{
    questionNumber?: string | null; // Main question number (e.g., "1", "2", "3") or null
    text: string | null; // Main question text, or null if no main text (only sub-questions)
    studentWorkLines?: Array<{ text: string; position: { x: number; y: number; width: number; height: number } }>; // Line-by-line student work with positions
    hasStudentDrawing?: boolean; // Indicator if main question has student drawing work
    studentDrawingPosition?: { x: number; y: number; width: number; height: number };
    subQuestions?: Array<{
      part: string; // Sub-question part (e.g., "a", "b", "i", "ii")
      text: string; // Complete sub-question text
      studentWorkLines?: Array<{ text: string; position: { x: number; y: number; width: number; height: number } }>; // Line-by-line student work with positions
      hasStudentDrawing?: boolean; // Indicator if sub-question has student drawing work
      studentDrawingPosition?: { x: number; y: number; width: number; height: number };
      confidence?: number;
      pageIndex?: number; // Page index where this sub-question was found
    }>;
    confidence: number;
  }>;
  usageTokens?: number;
  llmInputTokens?: number;
  llmOutputTokens?: number;
  rotation?: number; // Detected rotation in degrees
  text?: string; // Fallback text
  extractedQuestionText?: string; // Enhanced question text extracted by classification
  mapperHints?: string[]; // Questions detected by Mapper (Pass 1) to be used as fallback
  optionalGroups?: OptionalQuestionGroup[]; // Optional-question choice rules detected on this page (e.g. Answer ONE of Q6/Q7)
  classificationFailed?: boolean;
  classificationError?: string;
}

export class ClassificationService {
  private static classificationMemoryCache = new Map<
    string,
    { timestamp: number; data: Array<{ pageIndex: number; mapperCategory?: string; result: ClassificationResult }> }
  >();
  private static readonly MEMORY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (same-session retries only)
  private static readonly MEMORY_CACHE_MAX_ENTRIES = 15;
  private static readonly FIRESTORE_CACHE_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours (cross-instance retries & blank past papers)
  private static readonly FIRESTORE_CACHE_COLLECTION = 'classificationCache';
  private static readonly FIRESTORE_MAX_PAYLOAD_BYTES = 900_000; // Stay safely under Firestore's 1 MiB doc limit

  /**
   * Builds a targeted visual-transcription exclusion note when the student explicitly asks
   * to ignore colored ink, teacher annotations, or self-marking corrections (e.g.
   * "Ignore the red and green markings."). Returns empty string for unrelated instructions
   * so the classification cache key stays stable for normal submissions.
   */
  public static buildInkExclusionNote(customText?: string): string {
    const trimmed = (customText || '').trim();
    if (!trimmed) return '';
    const hasIgnoreIntent =
      /\b(ignore|exclude|skip|disregard|omit|don'?t\s+(?:mark|read|count|include|transcribe|grade)|do\s+not\s+(?:mark|read|count|include|transcribe|grade))\b/i.test(trimmed) &&
      /\b(red|green|blue|purple|pink|orange|colou?r|ink|pen|marking|markings|marks|annotation|annotations|correction|corrections|tick|ticks|cross|crosses|teacher|comment|comments|feedback)\b/i.test(trimmed);
    if (!hasIgnoreIntent) return '';

    const safeInstruction = trimmed.replace(/\s+/g, ' ').slice(0, 300);
    return (
      `\n\n**CRITICAL USER INK-EXCLUSION INSTRUCTION (MANDATORY):**\n` +
      `The student explicitly requested: "${safeInstruction}"\n` +
      `- Inspect the ink color and writing style directly on the page image before transcribing.\n` +
      `- DO NOT transcribe, include, or merge any handwritten text, self-corrections, mark-scheme additions, ticks, crosses, scores, or margin comments written in the excluded ink color(s) or teacher-marking style into \`studentWorkLines\`.\n` +
      `- ONLY transcribe the student's own original attempt.`
    );
  }

  private static computeImagesCacheKey(
    images: Array<{ imageData: string; pageIndex?: number }>,
    modelKey: string,
    isVerbatimProse: boolean,
    pageMaps?: Array<{ pageIndex: number; questions?: any[]; category?: string }>,
    scopeLabel: string = '',
    allowDuplicateQuestionScoping: boolean = false,
    inkExclusionKey: string = ''
  ): string {
    const pageMapsSig =
      Array.isArray(pageMaps) && pageMaps.length > 0
        ? crypto
            .createHash('sha256')
            .update(
              pageMaps
                .map((p) => {
                  const qs = (Array.isArray(p.questions) ? p.questions : [])
                    .map((q: any) =>
                      typeof q === 'string'
                        ? q
                        : `${q?.questionNumber || ''}(${Array.isArray(q?.subQuestions) ? q.subQuestions.join(',') : ''})`
                    )
                    .join(';');
                  return `${p.pageIndex}:${p.category || ''}:${qs}`;
                })
                .join(',')
            )
            .digest('hex')
            .slice(0, 16)
        : 'none';
    const hash = crypto.createHash('sha256');
    hash.update(`cls_v5:${modelKey}:${images.length}:verbatim=${isVerbatimProse}:maps=${pageMapsSig}:scope=${scopeLabel}:dupScope=${allowDuplicateQuestionScoping}${inkExclusionKey ? `:inkExcl=${inkExclusionKey}` : ''}:`);
    for (let i = 0; i < images.length; i++) {
      const img = images[i]?.imageData || '';
      hash.update(`${i}:${img.length}:`);
      hash.update(img);
      hash.update('|');
    }
    return hash.digest('hex');
  }

  /**
   * Rejects cached classification entries that contain unhydrated DB-skip sub-questions
   * (empty printed text AND zero student work), which would otherwise silently drop
   * questions in Question Mode.
   */
  public static isCachedClassificationHealthy(
    entries: Array<{ pageIndex: number; mapperCategory?: string; result: ClassificationResult }>
  ): boolean {
    if (!Array.isArray(entries)) return false;
    for (const entry of entries) {
      const cat = entry?.result?.category;
      if (cat !== 'questionOnly' && cat !== 'questionAnswer') continue;
      const qs = entry?.result?.questions;
      if (!Array.isArray(qs)) continue;
      for (const q of qs) {
        const subs = q?.subQuestions;
        if (!Array.isArray(subs)) continue;
        for (const sq of subs) {
          if (!sq || typeof sq !== 'object') continue;
          const hasText = Boolean(String(sq.text || '').trim());
          const sqAny = sq as any;
          const hasWork = Boolean(
            sqAny.hasStudentDrawing ||
            (Array.isArray(sqAny.studentWorkLines) && sqAny.studentWorkLines.length > 0) ||
            (sqAny.studentWork && String(sqAny.studentWork).trim().length > 0 && sqAny.studentWork !== 'null')
          );
          if (!hasText && !hasWork) {
            // Allow bare parent container stubs (e.g. "4b" when sibling "4bi" exists on the same question)
            const normPart = String(sq.part || '').trim().toLowerCase().replace(/[().\s]+/g, '');
            const hasSiblingChild = Boolean(
              normPart &&
              subs.some((other) => {
                if (!other || other === sq) return false;
                const otherNorm = String(other.part || '').trim().toLowerCase().replace(/[().\s]+/g, '');
                return otherNorm !== normPart && otherNorm.startsWith(normPart);
              })
            );
            if (!hasSiblingChild) return false;
          }
        }
      }
    }
    return true;
  }

  private static readonly SAFETY_SETTINGS = [
    {
      category: "HARM_CATEGORY_HARASSMENT",
      threshold: "BLOCK_NONE"
    },
    {
      category: "HARM_CATEGORY_HATE_SPEECH",
      threshold: "BLOCK_NONE"
    },
    {
      category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
      threshold: "BLOCK_NONE"
    },
    {
      category: "HARM_CATEGORY_DANGEROUS_CONTENT",
      threshold: "BLOCK_NONE"
    }
  ];
  /**
   * Classify multiple images at once (for better cross-page context)
   * @param images Array of objects with imageData and optional fileName/pageIndex
   * @param model Model to use
   * @param debug Debug mode
   * @returns Array of classification results, one per image
   */
  static async classifyMultipleImages(
    images: Array<{ imageData: string; fileName?: string; pageIndex?: number }>,
    model: ModelType = 'fast',
    debug: boolean = false,
    tracker?: UsageTracker,  // UsageTracker (optional)
    pageMapsOrVerbatim?: Array<{ pageIndex: number; questions: string[]; category?: "frontPage" | "questionAnswer" | "questionOnly" | "metadata" | "markScheme" }> | boolean,
    isVerbatimProseArg?: boolean,
    markingScope?: MarkingScope | null,
    allowDuplicateQuestionScoping: boolean = false,
    customText?: string,
    dbSkipContext?: DbSkipContext
  ): Promise<Array<{ pageIndex: number; mapperCategory?: string; result: ClassificationResult }>> {
    if (images.length === 0) return [];

    const pageMaps = Array.isArray(pageMapsOrVerbatim) ? pageMapsOrVerbatim : undefined;
    const isVerbatimProse = typeof pageMapsOrVerbatim === 'boolean' ? pageMapsOrVerbatim : Boolean(isVerbatimProseArg);
    const inkExclusionNote = this.buildInkExclusionNote(customText);
    const inkExclusionKey = inkExclusionNote
      ? crypto.createHash('sha256').update(inkExclusionNote).digest('hex').slice(0, 12)
      : '';
    if (inkExclusionNote) {
      console.log(`🎨 [CLASSIFICATION] Active user ink-exclusion instruction applied to transcription prompt.`);
    }

    // 1. Check fast in-memory retry cache, then 2. Firestore persistent SHA-256 cache (72h TTL)
    const validatedModelForCache = validateModel(model);
    const cacheKey = this.computeImagesCacheKey(images, String(validatedModelForCache), isVerbatimProse, pageMaps, markingScope?.label || '', allowDuplicateQuestionScoping, inkExclusionKey);
    const memCacheKey = namespaceMemoryKey(cacheKey);
    const firestoreCollection = resolveCacheCollection(this.FIRESTORE_CACHE_COLLECTION);

    if (!isEvalColdCache()) {
      const isCassetteReplayCache = process.env.GOLDEN_CASSETTE_REPLAY_CACHE === 'true';
      if (!isCassetteReplayCache) {
        const memEntry = this.classificationMemoryCache.get(memCacheKey);
        if (memEntry) {
          if (
            Date.now() - memEntry.timestamp <= this.MEMORY_CACHE_TTL_MS &&
            memEntry.data.length === images.length &&
            this.isCachedClassificationHealthy(memEntry.data)
          ) {
            console.log(`⚡ [CLASSIFICATION] In-memory retry cache HIT (${cacheKey.slice(0, 12)}) for ${images.length} page(s).`);
            recordPassiveFirestoreCacheHit(firestoreCollection, cacheKey, {
              resultsJson: JSON.stringify(memEntry.data),
              expiresAtMs: Date.now() + this.FIRESTORE_CACHE_TTL_MS,
            });
            return JSON.parse(JSON.stringify(memEntry.data));
          }
          this.classificationMemoryCache.delete(memCacheKey);
        }
      }

      if (process.env.NODE_ENV !== 'test' || isCassetteReplayCache) {
        try {
          const db = getFirestore();
        if (db) {
          const docSnap = await db.collection(firestoreCollection).doc(cacheKey).get();
          if (docSnap.exists) {
            const cached = docSnap.data();
            const expiresAtMs = cached?.expiresAtMs ? Number(cached.expiresAtMs) : 0;
            const isFresh = isCassetteReplayCache || expiresAtMs > Date.now();
            if (isFresh && typeof cached?.resultsJson === 'string') {
              const parsedResults = JSON.parse(cached.resultsJson);
              if (
                Array.isArray(parsedResults) &&
                parsedResults.length === images.length &&
                this.isCachedClassificationHealthy(parsedResults)
              ) {
                console.log(`⚡ [CLASSIFICATION] Firestore SHA-256 cache HIT (${cacheKey.slice(0, 12)}, col=${firestoreCollection}) for ${images.length} page(s) — skipped LLM classification!`);
                recordPassiveFirestoreCacheHit(firestoreCollection, cacheKey, cached);
                if (this.classificationMemoryCache.size >= this.MEMORY_CACHE_MAX_ENTRIES) {
                  const oldestKey = this.classificationMemoryCache.keys().next().value;
                  if (oldestKey) this.classificationMemoryCache.delete(oldestKey);
                }
                this.classificationMemoryCache.set(memCacheKey, {
                  timestamp: Date.now(),
                  data: JSON.parse(JSON.stringify(parsedResults))
                });
                return parsedResults;
              }
              if (Array.isArray(parsedResults) && parsedResults.length === images.length && !this.isCachedClassificationHealthy(parsedResults)) {
                console.warn(`⚠️ [CLASSIFICATION] Ignoring unhealthy Firestore cache entry (${cacheKey.slice(0, 12)}) containing unhydrated empty sub-question(s).`);
              }
            }
          }
        }
        } catch {
          // Non-fatal: fall through to live LLM classification
        }
      }
    }

    // Use heavy classification by default (positions required for marking)
    const systemPrompt = getPrompt('classification.heavy.system') + inkExclusionNote;
    const userPrompt = getPrompt('classification.heavy.user');

    // Enhanced prompt for multi-image context (100% static for Gemini implicit prefix caching)
    const multiImageSystemPrompt = systemPrompt + `\n\nMULTI-PAGE: Return "pages" in exact input order. For continuation pages with sub-parts (e.g. "b", "c") and no visible question number, scan back up to 10 pages for the preceding part and inherit its "questionNumber" (never null/undefined).`;

    const multiImageUserPrompt = `Please classify all ${images.length} pages/images together and extract ALL question text from each page. Use context from previous pages to identify question numbers on continuation pages.

${images.map((_img, index) => `--- Page ${index + 1} ---`).join('\n')}`;

    try {
      const validatedModel = validateModel(model);
      const { ModelProvider } = await import('../../utils/ModelProvider.js');

      // =================================================================================
      // TWO-PASS HYBRID STRATEGY
      // Pass 1: Map Questions (Flash) -> Pass 2: Mark Questions (User Model)
      // =================================================================================

      let resolvedPageMaps: any[] = [];
      let isDirectSmallBatchMode = false;

      if (pageMaps) {
        // Use provided pageMaps (from pipeline bucket allocation)
        console.log('[CLASSIFICATION] Using pre-computed pageMaps from pipeline');
        resolvedPageMaps = pageMaps;
      } else {
        // Fallback: Call mapper internally (backward compatibility)
        const {
          ClassificationMapper,
          partitionImagesByDocumentBoundary,
          detectReversedDocumentSegment,
        } = await import('./ClassificationMapper.js');
        const mapperFn = ClassificationMapper.mapQuestionsToPages as any;
        const isMapperMocked = Boolean(mapperFn?._isMockFunction || mapperFn?.mock);
        const shouldSkipSmallUploadMapper = shouldUseDirectSmallBatchClassification({
          imageCount: images.length,
          isMapperMocked,
          isVerbatimProse,
        });

        if (shouldSkipSmallUploadMapper) {
          isDirectSmallBatchMode = true;
          resolvedPageMaps = [];
          console.log(`⚡ [CLASSIFICATION] Skipping Pass-1 Mapper for small upload (${images.length} page(s) <= 5) — classifying directly in 1 Helium batch.`);
        } else {
          // --- PASS 1: MAP PASS (Helium by default) ---
          // Get a map of which questions are on which pages
          // Cast images to required type (pageIndex is effectively required here)
          resolvedPageMaps = await ClassificationMapper.mapQuestionsToPages(
            images as Array<{ imageData: string; fileName?: string; pageIndex: number }>,
            tracker,  // Pass tracker for auto-recording
            model,     // Pass user-selected model
            debug,
            markingScope?.type === 'questions' ? markingScope.label : undefined
          );

          // --- EARLY REVERSE-SCAN RECOVERY (pre-scoping & pre-classification) ---
          if (Array.isArray(resolvedPageMaps) && resolvedPageMaps.length >= 4) {
            const segments = partitionImagesByDocumentBoundary(images as any);
            for (const seg of segments) {
              if (!seg.isMultiPagePdf || seg.images.length < 4) continue;
              const segPageIdxSet = new Set(seg.images.map((im: any) => im.pageIndex));
              const segMaps = seg.images
                .map((im: any) => resolvedPageMaps.find((pm: any) => pm?.pageIndex === im.pageIndex))
                .filter(Boolean);
              if (segMaps.length < 4) continue;

              const isBornDigital = seg.images.some(
                (im: any) => dbSkipContext?.isBornDigitalByPageIndex?.get(im.pageIndex) === true
              );
              const segGeos = Array.isArray(dbSkipContext?.geometryResults)
                ? seg.images.map((im: any) => dbSkipContext!.geometryResults![im.pageIndex]).filter(Boolean)
                : [];
              const segPrintedPages = segGeos.filter(
                (g: any) => g?.has_printed_questions === true && !g?.is_cover_page && !g?.is_marking_scheme && !g?.is_reference_insert
              ).length;
              const segHwPages = segGeos.filter(
                (g: any) => g?.has_handwriting === true && !g?.is_cover_page && !g?.is_marking_scheme
              ).length;
              if (segPrintedPages >= 3 && segHwPages === 0) continue;

              const revDet = detectReversedDocumentSegment(segMaps as any, { isBornDigital });
              if (!revDet.isReversed) continue;

              console.log(
                `🔄 [EARLY-REVERSE-FIX] Detected reverse-scanned PDF segment "${seg.segmentKey}" (pages ${seg.startPos}..${seg.endPos}, desc=${revDet.descendingTransitions}, asc=${revDet.ascendingTransitions}). Reversing into forward reading order and re-mapping...`
              );
              if (dbSkipContext?.onReversePageSegment) {
                dbSkipContext.onReversePageSegment(seg.startPos, seg.endPos);
              } else {
                const slice = images.slice(seg.startPos, seg.endPos + 1).reverse();
                for (let k = 0; k < slice.length; k++) {
                  const globalPos = seg.startPos + k;
                  images[globalPos] = { ...slice[k], pageIndex: globalPos };
                }
              }

              const remappedSlice = await ClassificationMapper.mapQuestionsToPages(
                images.slice(seg.startPos, seg.endPos + 1) as Array<{ imageData: string; fileName?: string; pageIndex: number }>,
                tracker,
                model,
                debug,
                markingScope?.type === 'questions' ? markingScope.label : undefined
              );
              if (Array.isArray(remappedSlice) && remappedSlice.length > 0) {
                const keptOther = resolvedPageMaps.filter((pm: any) => !segPageIdxSet.has(pm?.pageIndex));
                resolvedPageMaps = [...keptOther, ...remappedSlice].sort(
                  (a: any, b: any) => a.pageIndex - b.pageIndex
                );
              }
            }
          }
        }
      }

      const confirmedBlankRefPageIndices = new Set<number>();
      if (allowDuplicateQuestionScoping && Array.isArray(resolvedPageMaps) && resolvedPageMaps.length > 0) {
        // Reconcile 1-2 noisy questionAnswer pages on a blank Reference QP PDF before duplicate scoping
        const { partitionImagesByDocumentBoundary } = await import('./ClassificationMapper.js');
        const segsForMeta = partitionImagesByDocumentBoundary(images as any);
        const docKeyByPageIdx = new Map<number, string>();
        for (const seg of segsForMeta) {
          for (const im of seg.images as any[]) {
            if (typeof im?.pageIndex === 'number') {
              docKeyByPageIdx.set(im.pageIndex, seg.segmentKey);
            }
          }
        }
        const pageMeta = (images as any[]).map((im, idx) => {
          const pIdx = typeof im?.pageIndex === 'number' ? im.pageIndex : idx;
          const geo = dbSkipContext?.geometryResults?.[pIdx];
          return {
            pageIndex: pIdx,
            sourceDocumentKey: docKeyByPageIdx.get(pIdx),
            isBornDigital: dbSkipContext?.isBornDigitalByPageIndex?.get(pIdx) === true,
            hasHandwriting: geo?.has_handwriting === true,
            hasPrintedQuestions: geo?.has_printed_questions === true,
          };
        });
        const reconcileRes = reconcileBlankReferenceQpPageMaps(resolvedPageMaps as any, pageMeta);
        const confirmedBlankRefDocKeys = new Set(reconcileRes.confirmedBlankReferenceDocKeys || []);
        if (confirmedBlankRefDocKeys.size > 0) {
          for (const pm of resolvedPageMaps as any[]) {
            const docKey = pm?.sourceDocumentKey || docKeyByPageIdx.get(pm?.pageIndex);
            if (
              docKey &&
              confirmedBlankRefDocKeys.has(docKey) &&
              (pm.pageRole === 'blank_qp' || pm.category === 'questionOnly')
            ) {
              confirmedBlankRefPageIndices.add(pm.pageIndex);
            }
          }
        }

        const scopedResult = scopeDuplicateMapperPages(resolvedPageMaps as any);
        if (scopedResult.didScope) {
          resolvedPageMaps = scopedResult.pageMaps as any;
          console.log(`🏷️  [CLASSIFICATION] Scoped ${scopedResult.scopedCount} duplicate/multi-section question entry(s) across ${resolvedPageMaps.length} page(s).`);
        }
      }

      // --- NEW: CONNECTED COMPONENTS GROUPING (WITH DENSE NOTEBOOK GUARD) ---
      // We group questions that share pages into a single "Classification Task"
      // to avoid redundant token usage and coordinate collisions.
      // 🛡️ DENSE SHEET GUARD: If a lined notebook page contains >= 3 distinct base questions,
      // it must NOT act as a BFS bridge that chains 20+ printed booklet pages into one mega-task.

      const baseQToPages = new Map<string, Set<number>>();
      const pageToBaseQs = new Map<number, Set<string>>();

      // Track which sub-question is on which page for display & prompt hinting
      // Map<BaseQuestionNumber, Map<PageIndex, Set<QuestionPart>>>
      const subQuestionPageMap = new Map<string, Map<number, Set<string>>>();

      // Detect if we have a Separate Answer / Hybrid upload (some pages are questionAnswer, some are questionOnly)
      const answeredBaseQsInMapper = new Set<string>();
      const hasAnyQuestionAnswerPage = resolvedPageMaps.some(m => m.category === 'questionAnswer');
      const pageCategoryMap = new Map<number, string>();
      const markingTasks: Array<{ questionNumber: string; pageIndices: number[]; baseQNumbers: string[]; isMultiPageBatch?: boolean; isDirectSmallBatch?: boolean }> = [];

      if (isDirectSmallBatchMode) {
        const directPageIndices = images
          .map((img, idx) => (img?.pageIndex !== undefined ? img.pageIndex : idx))
          .filter(idx => !markingScope || markingScope.type !== 'pages' || isPageInScope(idx + 1, markingScope));
        if (directPageIndices.length > 0) {
          markingTasks.push({
            questionNumber: directPageIndices.length === 1
              ? `Page ${directPageIndices[0] + 1}`
              : `Pages ${directPageIndices.map(i => i + 1).join(', ')}`,
            pageIndices: directPageIndices,
            baseQNumbers: [],
            isMultiPageBatch: true,
            isDirectSmallBatch: true
          });
        }
      } else {

      resolvedPageMaps.forEach(map => {
        if (map.category === 'questionAnswer' && Array.isArray(map.questions)) {
          map.questions.forEach(qObj => {
            const qNum = typeof qObj === 'string' ? qObj : qObj.questionNumber;
            const baseQ = getScopedBaseQuestionNumber(qNum) || String(qNum || '').replace(/[a-z]+$/i, '').trim();
            if (baseQ) answeredBaseQsInMapper.add(baseQ);
          });
        }
      });

      resolvedPageMaps.forEach(map => {
        const pageIdx = map.pageIndex;

        // 🛡️ UNATTEMPTED QUESTION-ONLY PRUNING (Multi-Page Exam Guard):
        // Keep `map.questions` intact so `mapperHints` preserves Q15/Q16/Q17 for the Straightener!
        // Only prune unattempted questionOnly pages when the student's questionAnswer pages actually have
        // mapped question numbers (`answeredBaseQsInMapper.size > 0`). When the student's loose answer
        // sheets are unnumbered (`answeredBaseQsInMapper.size === 0`), keep the Reference PDF's
        // `questionOnly` pages so Stage-2 extracts their stems for SeparateAnswerMatcher.
        if (
          hasAnyQuestionAnswerPage &&
          answeredBaseQsInMapper.size > 0 &&
          images.length > 3 &&
          map.category === 'questionOnly' &&
          Array.isArray(map.questions) &&
          map.questions.length > 0
        ) {
          const hasAnsweredQOnThisPage = map.questions.some(qObj => {
            const qNum = typeof qObj === 'string' ? qObj : qObj.questionNumber;
            const baseQ = getScopedBaseQuestionNumber(qNum) || String(qNum || '').replace(/[a-z]+$/i, '').trim();
            return baseQ && answeredBaseQsInMapper.has(baseQ);
          });

          if (!hasAnsweredQOnThisPage) {
            map.category = 'metadata' as any;
            return; // Keep map.questions intact so Straightener sorts Q15/Q16/Q17 at the END!
          }
        }

        if (map.questions && Array.isArray(map.questions)) {
          map.questions.forEach(qObj => {
            const qNum = typeof qObj === 'string' ? qObj : qObj.questionNumber;
            const baseQ = getScopedBaseQuestionNumber(qNum) || String(qNum || '').replace(/[a-z]+$/i, '').trim();
            if (!baseQ) return;

            if (!baseQToPages.has(baseQ)) baseQToPages.set(baseQ, new Set());
            baseQToPages.get(baseQ)!.add(pageIdx);

            if (!pageToBaseQs.has(pageIdx)) pageToBaseQs.set(pageIdx, new Set());
            pageToBaseQs.get(pageIdx)!.add(baseQ);

            // Track sub-question to page mapping (original hint logic)
            if (!subQuestionPageMap.has(baseQ)) {
              subQuestionPageMap.set(baseQ, new Map());
            }
            const pageToParts = subQuestionPageMap.get(baseQ)!;
            if (!pageToParts.has(pageIdx)) {
              pageToParts.set(pageIdx, new Set());
            }
            const labels = typeof qObj === 'string'
              ? [qObj]
              : [qObj.questionNumber, ...(qObj.subQuestions?.map((s: string) => combineQuestionAndPart(String(qObj.questionNumber), String(s))) || [])];
            labels.forEach(l => pageToParts.get(pageIdx)!.add(l));
          });
        }
      });

      // Identify dense multi-question pages (>= 3 distinct base questions on a single page, e.g. lined notebook sheet)
      // AND separate category domains ('questionOnly' vs 'questionAnswer') so a notebook page never BFS-bridges
      // all printed PDF pages into a single 26-page component.
      resolvedPageMaps.forEach(m => pageCategoryMap.set(m.pageIndex, m.category || 'questionAnswer'));

      const isDensePage = (pIdx: number) => (pageToBaseQs.get(pIdx)?.size || 0) >= 3;

      // Group pages by category domain ('questionOnly' vs 'questionAnswer') first,
      // and cap each task at MAX_QUESTIONS_PER_COMPONENT to prevent MAX_TOKENS_EXCEEDED on notebook pages.
      const MAX_QUESTIONS_PER_COMPONENT = 4;

      const buildTasksForDomain = (domainFilter: (cat: string) => boolean) => {
        const domainVisitedQs = new Set<string>();

        // Build domain-specific adjacency maps
        const domainQToPages = new Map<string, Set<number>>();
        const domainPageToQs = new Map<number, Set<string>>();

        baseQToPages.forEach((pages, q) => {
          const filteredPages = Array.from(pages).filter(p => domainFilter(pageCategoryMap.get(p) || 'questionAnswer'));
          if (filteredPages.length > 0) {
            domainQToPages.set(q, new Set(filteredPages));
            filteredPages.forEach(p => {
              if (!domainPageToQs.has(p)) domainPageToQs.set(p, new Set());
              domainPageToQs.get(p)!.add(q);
            });
          }
        });

        domainQToPages.forEach((_, startQ) => {
          if (domainVisitedQs.has(startQ)) return;

          const componentQs = new Set<string>();
          const componentPages = new Set<number>();
          const qQueue = [startQ];

          while (qQueue.length > 0) {
            const q = qQueue.shift()!;
            if (domainVisitedQs.has(q)) continue;
            domainVisitedQs.add(q);
            componentQs.add(q);

            const pages = domainQToPages.get(q) || new Set();
            pages.forEach(p => {
              componentPages.add(p);
              // Do not traverse across different pages through a dense notebook sheet (>3 questions)
              // if doing so would blow past MAX_QUESTIONS_PER_COMPONENT
              const otherQs = domainPageToQs.get(p) || new Set();
              if (!isDensePage(p) || componentPages.size <= 1) {
                otherQs.forEach(oq => {
                  if (!domainVisitedQs.has(oq)) qQueue.push(oq);
                });
              }
            });
          }

          const sortedQs = Array.from(componentQs).sort((a, b) => (parseInt(a) || 0) - (parseInt(b) || 0));

          // Split into batches of MAX_QUESTIONS_PER_COMPONENT if a dense notebook page has many questions
          for (let i = 0; i < sortedQs.length; i += MAX_QUESTIONS_PER_COMPONENT) {
            const batchQs = sortedQs.slice(i, i + MAX_QUESTIONS_PER_COMPONENT);
            const batchPagesSet = new Set<number>();
            batchQs.forEach(bq => {
              (domainQToPages.get(bq) || new Set()).forEach(p => batchPagesSet.add(p));
            });
            const batchPages = Array.from(batchPagesSet).sort((a, b) => a - b);

            markingTasks.push({
              questionNumber: batchQs.join(', '),
              baseQNumbers: batchQs,
              pageIndices: batchPages
            });
          }
        });
      };

      // 1. Build tasks for 'questionAnswer' pages (Student work pages never merge with 'questionOnly' PDF pages)
      buildTasksForDomain(cat => cat !== 'questionOnly');

      // ⚡ Skip Vision Classification on blank lined continuation pages and duplicate dotted repeat prompt pages
      // inside a confirmed born-digital Reference QP ($0.00)
      if (confirmedBlankRefPageIndices.size > 0 && dbSkipContext?.pageTextByPageIndex && dbSkipContext.pageTextByPageIndex.size > 0) {
        const extractMapLabels = (map: any): string[] => {
          const labels: string[] = [];
          const qs = Array.isArray(map?.questions) ? map.questions : [];
          for (const qObj of qs) {
            if (typeof qObj === 'string') {
              if (qObj.trim()) labels.push(qObj.trim());
            } else if (qObj && qObj.questionNumber) {
              const qn = String(qObj.questionNumber).trim();
              if (Array.isArray(qObj.subQuestions) && qObj.subQuestions.length > 0) {
                for (const s of qObj.subQuestions) {
                  labels.push(combineQuestionAndPart(qn, String(s)));
                }
              } else {
                labels.push(qn);
              }
            }
          }
          return labels;
        };
        const isDottedRefText = (txt: string | undefined): boolean => {
          if (!txt || txt.length < 400) return false;
          const dots = (txt.match(/\./g) || []).length;
          return dots / txt.length > 0.50;
        };
        const coveredLabelsByNonDottedPages = new Set<string>();
        for (const map of resolvedPageMaps as any[]) {
          if (!confirmedBlankRefPageIndices.has(map.pageIndex)) continue;
          if (map.category !== 'questionOnly') continue;
          const digitalTxt = dbSkipContext.pageTextByPageIndex.get(map.pageIndex);
          if (isDottedRefText(digitalTxt)) continue;
          for (const lbl of extractMapLabels(map)) {
            coveredLabelsByNonDottedPages.add(lbl);
          }
        }

        const skippedBlankIndices: number[] = [];
        const skippedDottedRepeatIndices: number[] = [];
        for (const map of resolvedPageMaps as any[]) {
          if (!confirmedBlankRefPageIndices.has(map.pageIndex)) continue;
          if (map.category !== 'questionOnly') continue;
          const digitalTxt = dbSkipContext.pageTextByPageIndex.get(map.pageIndex);
          if (isBlankLinedReferenceQpPage(digitalTxt)) {
            map.category = 'metadata';
            pageCategoryMap.set(map.pageIndex, 'metadata');
            skippedBlankIndices.push(map.pageIndex);
          } else if (
            isDuplicateDottedSubQuestionRefPage({
              digitalPageText: digitalTxt,
              mappedLabels: extractMapLabels(map),
              coveredLabelsByNonDottedPages,
            })
          ) {
            map.category = 'metadata';
            pageCategoryMap.set(map.pageIndex, 'metadata');
            skippedDottedRepeatIndices.push(map.pageIndex);
          }
        }
        if (skippedBlankIndices.length > 0) {
          console.log(
            `⚡ [BLANK-QP-SKIP] Skipped ${skippedBlankIndices.length} blank lined continuation page(s) in born-digital Reference QP: [${skippedBlankIndices.join(', ')}]`
          );
        }
        if (skippedDottedRepeatIndices.length > 0) {
          console.log(
            `⚡ [DOTTED-QP-SKIP] Skipped ${skippedDottedRepeatIndices.length} duplicate dotted repeat prompt page(s) in born-digital Reference QP: [${skippedDottedRepeatIndices.join(', ')}]`
          );
        }
      }

      // 2. Build tasks for remaining 'questionOnly' pages (Donor stem pages or pure Question Mode)
      buildTasksForDomain(cat => cat === 'questionOnly');

      // Handle pages that are categorized as question content but have no specific question number
      const mappedPageIndices = new Set<number>();
      markingTasks.forEach(task => task.pageIndices.forEach(i => mappedPageIndices.add(i)));

      const unmappedContentPages = resolvedPageMaps.filter(
        map => !mappedPageIndices.has(map.pageIndex) && (map.category === 'questionOnly' || map.category === 'questionAnswer')
      );

      if (isVerbatimProse) {
        const sortedUnmapped = [...unmappedContentPages].sort((a, b) => a.pageIndex - b.pageIndex);
        const processedIndices = new Set<number>();

        for (let idx = 0; idx < sortedUnmapped.length; idx++) {
          const map = sortedUnmapped[idx];
          if (processedIndices.has(map.pageIndex)) continue;

          if (map.category === 'questionAnswer') {
            const consecutiveRun: number[] = [map.pageIndex];
            processedIndices.add(map.pageIndex);

            for (let nextIdx = idx + 1; nextIdx < sortedUnmapped.length; nextIdx++) {
              const nextMap = sortedUnmapped[nextIdx];
              const prevPage = consecutiveRun[consecutiveRun.length - 1];
              if (nextMap.pageIndex === prevPage + 1 && nextMap.category === 'questionAnswer') {
                consecutiveRun.push(nextMap.pageIndex);
                processedIndices.add(nextMap.pageIndex);
              } else {
                break;
              }
            }

            const firstPageNum = consecutiveRun[0] + 1;
            markingTasks.push({
              questionNumber: `Page ${firstPageNum}`,
              pageIndices: consecutiveRun,
              baseQNumbers: [`${firstPageNum}`],
              isFullPage: true
            } as any);
          } else {
            processedIndices.add(map.pageIndex);
            markingTasks.push({
              questionNumber: `Page ${map.pageIndex + 1}`,
              pageIndices: [map.pageIndex],
              baseQNumbers: [`${map.pageIndex + 1}`],
              isFullPage: true
            } as any);
          }
        }
      } else {
        const sortedUnmapped = [...unmappedContentPages].sort((a, b) => a.pageIndex - b.pageIndex);
        let pendingContigPages: number[] = [];
        const findAdjacentQaTask = (targetPageIdx: number, direction: 'prev' | 'next') => {
          const candidates = markingTasks.filter(
            t =>
              !(t as any).isFullPage &&
              Array.isArray(t.pageIndices) &&
              t.pageIndices.length > 0 &&
              t.pageIndices.every(p => (pageCategoryMap.get(p) || 'questionAnswer') !== 'questionOnly')
          );
          if (direction === 'prev') {
            return candidates
              .sort((a, b) => b.pageIndices[b.pageIndices.length - 1] - a.pageIndices[a.pageIndices.length - 1])
              .find(t => t.pageIndices[t.pageIndices.length - 1] === targetPageIdx - 1);
          }
          return candidates
            .sort((a, b) => a.pageIndices[0] - b.pageIndices[0])
            .find(t => t.pageIndices[0] === targetPageIdx + 1);
        };
        const flushContig = () => {
          if (pendingContigPages.length === 0) return;
          const lastPage = pendingContigPages[pendingContigPages.length - 1];
          const nextTask = findAdjacentQaTask(lastPage, 'next');
          if (nextTask && nextTask.pageIndices.length + pendingContigPages.length <= 6) {
            nextTask.pageIndices = Array.from(new Set([...pendingContigPages, ...nextTask.pageIndices])).sort((a, b) => a - b);
            pendingContigPages = [];
            return;
          }
          const firstPageNum = pendingContigPages[0] + 1;
          markingTasks.push({
            questionNumber: `Page ${firstPageNum}`,
            pageIndices: [...pendingContigPages],
            isFullPage: true
          } as any);
          pendingContigPages = [];
        };

        for (const map of sortedUnmapped) {
          if (map.category === 'questionAnswer') {
            // Try attaching to an immediately preceding questionAnswer task (if <= 6 pages total)
            const prevTask = findAdjacentQaTask(map.pageIndex, 'prev');
            if (prevTask && prevTask.pageIndices.length < 6) {
              flushContig();
              prevTask.pageIndices.push(map.pageIndex);
              prevTask.pageIndices.sort((a, b) => a - b);
              continue;
            }
            // Also try attaching forward to an immediately following questionAnswer task (e.g. orphan p0/p1 -> p2 Q7e)
            const nextTask = findAdjacentQaTask(map.pageIndex, 'next');
            if (nextTask && pendingContigPages.length === 0 && nextTask.pageIndices.length < 6) {
              nextTask.pageIndices.push(map.pageIndex);
              nextTask.pageIndices.sort((a, b) => a - b);
              continue;
            }
            if (pendingContigPages.length > 0 && map.pageIndex === pendingContigPages[pendingContigPages.length - 1] + 1 && pendingContigPages.length < 6) {
              pendingContigPages.push(map.pageIndex);
            } else {
              flushContig();
              pendingContigPages = [map.pageIndex];
            }
          } else {
            flushContig();
            markingTasks.push({
              questionNumber: `Page ${map.pageIndex + 1}`,
              pageIndices: [map.pageIndex],
              isFullPage: true
            } as any);
          }
        }
        flushContig();
      }

      // ✂️ [CLASSIFICATION-SCOPE]: Skip Stage-2 per-page classification LLM calls for tasks outside explicit user scope.
      // Out-of-scope pages fall through to the unmapped loop below as lightweight stubs ($0 LLM cost) and are then
      // excluded as metadata by applyScopeAndBlankPageHandling().
      if (markingScope && markingTasks.length > 0) {
        const beforeCount = markingTasks.length;
        const scopedTasks: typeof markingTasks = [];
        for (const task of markingTasks) {
          if (markingScope.type === 'pages') {
            const inScopePages = task.pageIndices.filter(idx => isPageInScope(idx + 1, markingScope));
            if (inScopePages.length > 0) {
              scopedTasks.push({ ...task, pageIndices: inScopePages });
            }
          } else if (markingScope.type === 'questions') {
            const isFullPage = Boolean((task as any).isFullPage);
            const hasInScopeQuestion = Array.isArray(task.baseQNumbers) &&
              task.baseQNumbers.some(q => isQuestionInScope(q, markingScope));
            if (isFullPage || hasInScopeQuestion) {
              scopedTasks.push(task);
            }
          } else if (markingScope.type === 'attempted_only') {
            const allPagesBlank =
              Array.isArray(task.pageIndices) &&
              task.pageIndices.length > 0 &&
              Array.isArray(resolvedPageMaps) &&
              resolvedPageMaps.length > 0 &&
              task.pageIndices.every((pIdx: number) => {
                const mapEntry = resolvedPageMaps.find((m: any) => m?.pageIndex === pIdx);
                return mapEntry?.category === 'questionOnly';
              });
            if (!allPagesBlank) {
              scopedTasks.push(task);
            }
          } else {
            scopedTasks.push(task);
          }
        }
        markingTasks.length = 0;
        markingTasks.push(...scopedTasks);
        if (markingTasks.length < beforeCount) {
          console.log(`✂️ [CLASSIFICATION-SCOPE] Pruned ${beforeCount - markingTasks.length}/${beforeCount} Stage-2 classification task(s) outside scope (${markingScope.label}).`);
        }
      }



      // 📦 [MULTI-PAGE TASK PACKING]: Pack independent mapped tasks (up to 4 pages / 5 base questions per call)
      // within the same category domain ('questionAnswer' vs 'questionOnly') so a 22-page exam executes in ~5-6
      // Hydrogen calls instead of 20 separate 1-page calls (eliminating ~15x repeated 4,300-token system prompts!).
      const enableMultiPagePacking =
        process.env.ENABLE_CLASSIFICATION_MULTI_PAGE_PACKING !== 'false' &&
        !isVerbatimProse &&
        (process.env.NODE_ENV !== 'test' || process.env.FORCE_CLASSIFICATION_PACKING === 'true');
      if (enableMultiPagePacking && markingTasks.length > 1) {
        const MAX_PACKED_PAGES = Math.max(2, parseInt(process.env.CLASSIFICATION_PACK_MAX_PAGES || '5', 10));
        const MAX_PACKED_QS = Math.max(2, parseInt(process.env.CLASSIFICATION_PACK_MAX_QS || '6', 10));
        const packedTasks: typeof markingTasks = [];
        let pendingBatch: {
          questionNumbers: string[];
          pageIndices: number[];
          baseQNumbers: string[];
          domain: 'questionOnly' | 'questionAnswer';
        } | null = null;

        const flushPending = () => {
          if (!pendingBatch) return;
          const uniquePages = Array.from(new Set(pendingBatch.pageIndices)).sort((a, b) => a - b);
          const uniqueQs = Array.from(new Set(pendingBatch.baseQNumbers));
          packedTasks.push({
            questionNumber: uniqueQs.join(', ') || pendingBatch.questionNumbers.join(', '),
            pageIndices: uniquePages,
            baseQNumbers: uniqueQs,
            ...(uniquePages.length > 2 || uniqueQs.length > 1 ? { isMultiPageBatch: true } : {})
          } as any);
          pendingBatch = null;
        };

        for (const t of markingTasks) {
          const isFullPage = Boolean((t as any).isFullPage);
          const tPages = Array.isArray(t.pageIndices) ? t.pageIndices : [];
          const tQs = Array.isArray(t.baseQNumbers) ? t.baseQNumbers : [];
          const domain: 'questionOnly' | 'questionAnswer' =
            tPages.length > 0 && tPages.every(idx => (pageCategoryMap.get(idx) || 'questionAnswer') === 'questionOnly')
              ? 'questionOnly'
              : 'questionAnswer';

          if (isFullPage || tPages.length === 0 || tPages.length > MAX_PACKED_PAGES || tQs.length > MAX_PACKED_QS) {
            flushPending();
            packedTasks.push(t);
            continue;
          }

          if (
            pendingBatch &&
            pendingBatch.domain === domain &&
            new Set([...pendingBatch.pageIndices, ...tPages]).size <= MAX_PACKED_PAGES &&
            new Set([...pendingBatch.baseQNumbers, ...tQs]).size <= MAX_PACKED_QS
          ) {
            pendingBatch.questionNumbers.push(t.questionNumber);
            pendingBatch.pageIndices.push(...tPages);
            pendingBatch.baseQNumbers.push(...tQs);
          } else {
            flushPending();
            pendingBatch = {
              questionNumbers: [t.questionNumber],
              pageIndices: [...tPages],
              baseQNumbers: [...tQs],
              domain
            };
          }
        }
        flushPending();

        if (packedTasks.length < markingTasks.length) {
          console.log(`📦 [CLASSIFICATION-PACK] Packed ${markingTasks.length} mapped task(s) into ${packedTasks.length} batched call(s) (max ${MAX_PACKED_PAGES} pages / ${MAX_PACKED_QS} Qs per call).`);
          markingTasks.length = 0;
          markingTasks.push(...packedTasks);
        }
      }
      } // end if (!isDirectSmallBatchMode)

      // --- PASS 2: MARKING PASS (User Model, Parallel) ---
      const { PROCESSING_CONSTANTS } = await import('../../config/constants.js');
      const CONCURRENCY_LIMIT = PROCESSING_CONSTANTS.CONCURRENCY_LIMIT;
      const results: Array<{ pageIndex: number; mapperCategory?: string; result: ClassificationResult }> = [];
      let completedTasks = 0;

      // Helper to process a single question task (which may contain multiple connected questions)
      const processQuestionTask = async (
        task: { questionNumber: string; pageIndices: number[]; baseQNumbers?: string[] },
        skipOptions?: {
          skipPrintedText?: boolean;
          lockedPaper?: LockedDbPaperCandidate;
          slimNonDbText?: boolean;
          slimScannedUploadedMs?: boolean;
        }
      ): Promise<number[]> => {
        const { questionNumber, pageIndices, baseQNumbers } = task;
        const skipPrintedText = Boolean(skipOptions?.skipPrintedText && skipOptions?.lockedPaper);
        const slimScannedUploadedMs = Boolean(!skipPrintedText && skipOptions?.slimScannedUploadedMs);
        const slimNonDbText = Boolean(!skipPrintedText && !slimScannedUploadedMs && skipOptions?.slimNonDbText);
        const lockedPaper = skipOptions?.lockedPaper;
        const selfHealPageIndices: number[] = [];

        const BATCH_SIZE = (task as any).isMultiPageBatch
          ? Math.max(2, parseInt(process.env.CLASSIFICATION_PACK_MAX_PAGES || '5', 10))
          : 2;
        let finalParsedPages: any[] = [];
        let finalApiUsed = '';
        let totalUsageTokens = 0;
        let totalInputTokens = 0;
        let totalOutputTokens = 0;

        // ROUTING: Select heavy classification based on mapper category
        // CRITICAL: ALWAYS use heavy mode. We need bounding boxes for ALL pages
        const useLight = false;

        const baseSystemPrompt = (useLight
          ? getPrompt('classification.light.system')
          : getPrompt('classification.heavy.system')) + inkExclusionNote;
        const baseUserPrompt = useLight
          ? getPrompt('classification.light.user')
          : getPrompt('classification.heavy.user');

        const { getModelConfig } = await import('../../config/aiModels.js');
        const modelConfig = getModelConfig(validatedModel);
        const modelName = modelConfig.apiEndpoint.split('/').pop()?.replace(':generateContent', '') || validatedModel;

        const safePageIndices = Array.isArray(pageIndices) ? pageIndices : [];

        // ⚡ PARALLEL CHUNKS: The Mapper pass has already assigned sub-question parts to each page (pageHints),
        // so every 2-page chunk of a long question can be classified independently and concurrently.
        const chunkDescriptors: Array<{ chunkIndex: number; chunkIndices: number[] }> = [];
        for (let i = 0; i < safePageIndices.length; i += BATCH_SIZE) {
          chunkDescriptors.push({ chunkIndex: i / BATCH_SIZE, chunkIndices: safePageIndices.slice(i, i + BATCH_SIZE) });
        }
        const CHUNK_CONCURRENCY = Math.max(1, parseInt(process.env.CLASSIFICATION_CHUNK_CONCURRENCY || '4', 10));

        const buildFailedChunkPages = (indices: number[], errCode: string, reasonText: string) =>
          indices.map((idx) => {
            const mappedQs = Array.from(pageToBaseQs.get(idx) || []);
            const stubQs = mappedQs.length > 0
              ? mappedQs
              : (Array.isArray(baseQNumbers) && baseQNumbers.length > 0 ? baseQNumbers : [questionNumber]);
            return {
              category: 'questionAnswer',
              reasoning: reasonText,
              classificationFailed: true,
              classificationError: errCode,
              _globalPageIndex: idx,
              questions: stubQs
                .filter(Boolean)
                .map((qNum) => ({
                  questionNumber: String(qNum),
                  text: '',
                  sourceImageIndex: idx,
                  sourceImageIndices: [idx],
                  studentWorkLines: [],
                  confidence: 0.1,
                })),
            };
          });

        const runChunk = async (chunkIndex: number, chunkIndices: number[], antiRecitationMode: boolean = false): Promise<{
          chunkIndex: number; pages: any[]; apiUsed: string; usageTokens: number; inputTokens: number; outputTokens: number;
        }> => {
          const chunkPages: any[] = [];
          const i = chunkIndex * BATCH_SIZE; // Preserves original log labels (Chunk ${i/BATCH_SIZE + 1})
          const chunkImages = chunkIndices.map(idx => images[idx]).filter(Boolean);

          // Keep taskSystemPrompt 100% STATIC across chunks & concurrent users so Gemini Helium implicit prefix caching hits!
          let taskSystemPrompt =
            baseSystemPrompt +
            `\n\n**HANDWRITING TRANSCRIPTION FIDELITY (MANDATORY FOR ALL SUBJECTS)**:
- NEVER auto-correct student spelling mistakes in \`studentWorkLines\` (e.g. if a student writes "nucleas", "defiency", or messy letters like "ch l ove plast", transcribe the letters as written without guessing a different technical term).
- **EXCLUDE TEACHER MARKINGS**: Ignore all red/green/pink teacher ink, ticks/crosses, mark codes (e.g. M1, A1, B1, P1, P0, A0, C1), score totals, and teacher-written model corrections/comments — transcribe ONLY the student's own work.
- Do NOT include printed bullet/list numbers (e.g. printed "1" or "2" at the start of an answer line) inside \`studentWorkLines\`.
- **PRINTED MARK ALLOCATIONS (MANDATORY)**: Whenever a question or sub-question shows a printed mark allocation (e.g. \`[1 mark]\`, \`[2 marks]\`, \`[4 marks]\`, \`[5 marks]\`, \`[12 marks]\`, \`[SPaG 3 marks]\`, or \`(3)\`), ALWAYS include it verbatim at the end of that question's \`text\` field.
- **COMPLETE PAGE EXTRACTION (NEVER SKIP VISIBLE QUESTIONS)**: The page mapping hint is guidance for cross-page continuity, NOT a filter to omit visible questions. If an attached page image clearly shows an additional printed question or sub-question (with or without student work) that was omitted from the mapping hint (e.g., Q2 below Q1, Q4 below Q3, Q8 below Q7, or part (c) below part (b)), you MUST extract it as its own question/sub-question object on that page.
- **MCQ OPTIONS & OPTIONAL-GROUP RULES (WORLDWIDE)**:
  * NEVER split multiple-choice option letters (A, B, C, D — including 4-panel diagram MCQs) into sub-questions (\`6a\`–\`6d\`); keep the MCQ as ONE single question (\`"6"\`).
  * When a page states an optional-choice rule in ANY language (e.g. "Answer TWO questions from this section", "Choose 2 of Questions 8–10", "选做2题"), emit the EXACT integer \`choose\` in \`og\` (e.g. \`{"questions":["8","9","10"],"choose":2}\` — NEVER default to \`1\`).
  * When a page begins with a bare sub-part like \`(d)\` or \`(e)\` (without repeating the parent number) immediately after a multi-part question (e.g. \`Q7\`), inherit the parent base number (\`"7d"\`, \`"7e"\`) instead of starting a new \`Q1\`.`;

          if (isVerbatimProse) {
            taskSystemPrompt += `\n\n**STRICT VERBATIM PROSE TRANSCRIPTION (GCSE ENGLISH — MANDATORY FOR AO6/SPaG)**:
- Do NOT auto-correct student spelling mistakes, missing apostrophes, comma splices, or grammar errors in \`studentWorkLines\`.
- Transcribe every word and punctuation mark in \`t\` EXACTLY as the student wrote it on the page.
- **PRONOUN "I" IN SANS-SERIF FONTS & HANDWRITING**: In sans-serif fonts (like Arial/Calibri) and standard handwriting, uppercase "I" is a plain vertical stroke (\`|\`) without top/bottom bars, which looks similar in height to lowercase \`l\` (e.g. in \`"until I finally"\`). Always transcribe a standalone vertical stroke for the pronoun as uppercase \`"I"\` unless it clearly has a short stem with a distinct floating dot above it (\`"i"\`).
- Do NOT wrap English prose in LaTeX math delimiters.
- If a page is an "Extra space" or "Additional page" overflow sheet where the student handwrote a question number (e.g. "04", "Q4", "05") in the margin box, assign all lines on that page to that questionNumber.
- **CONTINUATION PAGES — \`text\` FIELD (MANDATORY)**:
  * The \`text\` field must contain ONLY printed question wording visible physically on THIS page.
  * If a page has NO printed question prompt (e.g. a lined continuation page, an extra-space sheet, or a plain lined notebook page), you MUST set \`text: ""\` for that question on that page.
  * Student handwriting is NEVER question text. Every single handwritten line belongs exclusively in \`studentWorkLines\`, including the first line at the top of a continuation page, even if it starts mid-sentence.
  * Pages may be uploaded out of order. A continuation page can arrive before the page containing the printed prompt. NEVER put student handwriting into \`text\` just because you cannot see the printed question on an earlier page.
- **SHADED OVAL / CHECKBOX QUESTIONS (e.g. Question 1 Statements A–H)**:
  * The 8 answer boxes on the far right form a strict vertical column of 8 boxes corresponding in exact top-to-bottom order to: Box 1 (top) = A, Box 2 = B, Box 3 = C, Box 4 = D, Box 5 = E, Box 6 = F, Box 7 = G, Box 8 (bottom) = H.
  * CRITICAL: Do NOT try to visually trace horizontally across the wide blank space from a shaded box on the right to the text on the left (page curvature or 2-line statements like D and F will cause you to misalign row 2 B or row 5 E).
  * Instead, count the 8 boxes in the right-hand vertical column strictly from top (1) to bottom (8): inspect Box 1, Box 2, Box 3, Box 4, Box 5, Box 6, Box 7, Box 8 one by one.
  * For each box that has its inner oval shaded/filled in dark ink (and NOT crossed out with an X), map its 1-based index directly to its letter (1→A, 2→B, 3→C, 4→D, 5→E, 6→F, 7→G, 8→H) and output a separate entry in \`studentWorkLines\` with \`t: "[shaded <Letter>] - <Statement Text>"\` and \`p\` pointing directly to that shaded box on the right.`;
          }

          if (antiRecitationMode) {
            taskSystemPrompt += ANTI_RECITATION_RETRY_SYSTEM_RULE;
          } else if (skipPrintedText) {
            taskSystemPrompt += SKIP_PRINTED_TEXT_SYSTEM_RULE;
          } else if (slimScannedUploadedMs) {
            taskSystemPrompt += SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE;
          } else if (slimNonDbText) {
            taskSystemPrompt += SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE;
          }

          // Put ALL dynamic per-chunk page numbers, question hints, and scoped rules in taskUserPrompt!
          let taskUserPrompt = '';
          if ((task as any).isDirectSmallBatch) {
            taskUserPrompt = `Classify all ${chunkIndices.length} page(s) in exact order (${chunkIndices.map((idx, localPos) => `Image ${localPos + 1} = Page ${idx + 1}`).join(', ')}) and extract EVERY question, sub-question, printed mark allocation, and student work line visible on each page.\n\n**RULES**:\n- Return exactly ${chunkIndices.length} entries in "pages" in the exact input order.\n- For pages with only cover metadata/instructions/blank space, set "c":"metadata" and "qs":[].\n- Keep nested sub-part labels flat in "sq" (e.g. "ai", "bii").\n- If a page starts with a dangling sub-label (e.g. "(b)" or "(ii)"), infer the parent question number from the previous page.\n- If an earlier page starts with a bare sub-label (e.g. "(e)") and a later page in this batch shows its parent number (e.g. "(Total for Question 7 = ...)" or "7e"), assign that SAME parent questionNumber (e.g. "7", part "e") to ALL pages of that response — never invent a phantom "1".\n- If a page genuinely contains two distinct exercises repeating the same printed number, output them as separate question objects in top-to-bottom order.`;
          } else if ((task as any).isFullPage) {
            if (isVerbatimProse && chunkIndices.length > 1) {
              const primaryQNum = `${chunkIndices[0] + 1}`;
              taskUserPrompt = `Analyze Pages ${chunkIndices.map(idx => idx + 1).join(', ')} as ONE CONTINUOUS student response/essay with no printed question numbers. Extract ALL text and student work across all these pages as a single unified question. You MUST set questionNumber to "${primaryQNum}" on EVERY page in the "pages" array.`;
            } else if (chunkIndices.length > 1) {
              taskUserPrompt = `Analyze Pages ${chunkIndices.map(idx => idx + 1).join(', ')} together in exact order. If they form one continuous response, keep the same questionNumber across all pages (using any printed question number or "(Total for Question N)" footer visible on any page; otherwise "${chunkIndices[0] + 1}").`;
            } else {
              taskUserPrompt = `Analyze Page ${chunkIndices[0] + 1} (no specific question number detected). Extract ALL text and student work from this page as a single question with questionNumber "${chunkIndices[0] + 1}".`;
            }
          } else {
            const qList = Array.isArray(baseQNumbers) && baseQNumbers.length > 0 ? baseQNumbers : [questionNumber];
            const pageHints = chunkIndices.map((idx, localPos) => {
              const partsOnThisPage: string[] = [];
              qList.forEach((bq: string) => {
                const parts = Array.from(subQuestionPageMap.get(bq)?.get(idx) || []);
                partsOnThisPage.push(...parts);
              });
              return `Image ${localPos + 1} (Page ${idx + 1}, pages[${localPos}]): [${partsOnThisPage.join(', ')}]`;
            }).join('\n');

            const hasScopedTargets = qList.some((bq: string) => Boolean(extractQuestionScopePrefix(bq)));
            const scopedHint = hasScopedTargets
              ? `\n**SCOPED QUESTION NUMBER RULE**: Some question labels above carry a section/pack prefix (such as "S2-4" or "P4-2") to distinguish duplicate printed numbers across sections/papers. Keep the exact scoped prefix in \`questionNumber\` (e.g., for printed Question 4 assigned as "S2-4", output \`"S2-4"\` / \`"S2-4a"\`). If a single page contains two separate exercises with the same printed number, output them as separate objects in top-to-bottom order.`
              : '';

            taskUserPrompt = `Extract Question(s) ${qList.join(', ')} and their parts from these pages following the provided mapping:
${pageHints}

**PAGE ASSIGNMENT RULE**: Assign each sub-question part (e.g., "3b") to the EXACT page listed above. Do NOT pull a sub-question onto a preceding page just because its header is visible there.${scopedHint}`;
          }

          let parsedChunk: any;
          const isOpenAI = (validatedModel as string).startsWith('openai-');
          let content: string;
          let apiUsed: string;
          let usageTokens = 0;
          let inputTokens = 0;
          let outputTokens = 0;
          const imagePayload = chunkImages.map(img => img.imageData);

          let aiResponse: any;
          try {
            if (isOpenAI) {
              const openaiModel = (validatedModel as string).replace('openai-', '');
              aiResponse = await ModelProvider.callOpenAIChat(
                taskSystemPrompt,
                taskUserPrompt,
                imagePayload,
                openaiModel,
                true,
                tracker,
                'classification'
              );
              apiUsed = `OpenAI ${aiResponse.modelName}`;
            } else {
              // Classification is permanently locked to the primary model (`gemini-helium` for Gemini tiers)
              // — never downgrade to Lite, because Marking relies on accurate Classification transcripts & ticks.
              const useMediumResClassify =
                !isVerbatimProse &&
                process.env.ENABLE_CLASSIFICATION_MEDIUM_RES !== 'false' &&
                process.env.NODE_ENV !== 'test';
              aiResponse = await ModelProvider.callGeminiChat(
                taskSystemPrompt,
                taskUserPrompt,
                imagePayload,
                validatedModel as any,
                true, // ⬅️ NEW: FORCE JSON RESPONSE
                tracker,
                'classification',
                undefined,
                useMediumResClassify
                  ? { imageMediaResolutions: imagePayload.map(() => 'MEDIUM' as const) }
                  : undefined
              );
              apiUsed = `Google ${modelName} (Service Account)`;
            }
          } catch (error: any) {
            if (error.message && error.message.includes('MAX_TOKENS_EXCEEDED')) {
              if (chunkIndices.length > 1) {
                const mid = Math.ceil(chunkIndices.length / 2);
                const leftIndices = chunkIndices.slice(0, mid);
                const rightIndices = chunkIndices.slice(mid);
                console.warn(`🔄 [CLASSIFICATION] MAX_TOKENS hit on Q${questionNumber} (${chunkIndices.length} pages) — splitting into [${leftIndices.length}, ${rightIndices.length}] page retries...`);
                const [leftRes, rightRes] = await Promise.all([
                  runChunk(chunkIndex, leftIndices),
                  runChunk(chunkIndex, rightIndices)
                ]);
                return {
                  chunkIndex,
                  pages: [...leftRes.pages, ...rightRes.pages],
                  apiUsed: leftRes.apiUsed || rightRes.apiUsed,
                  usageTokens: (leftRes.usageTokens || 0) + (rightRes.usageTokens || 0),
                  inputTokens: (leftRes.inputTokens || 0) + (rightRes.inputTokens || 0),
                  outputTokens: (leftRes.outputTokens || 0) + (rightRes.outputTokens || 0)
                };
              }
              console.warn(`\n\x1b[31m❌ [CLASSIFICATION] MAX_TOKENS hit on Q${questionNumber} (single page). Skipping retry to prevent billing spike.\x1b[0m\n`);
              
              // Gracefully mock a JSON failure response
              parsedChunk = {
                pages: chunkIndices.map(idx => ({
                  category: "questionAnswer",
                  reasoning: `Paper too dense. AI structural complexity limit exceeded on Page ${idx + 1}.`,
                  questions: [{
                    questionNumber: questionNumber,
                    text: "MANUAL_REVIEW_REQUIRED_TOO_DENSE (The visual layout on this page is too complex for auto-marking)",
                    sourceImageIndex: idx,
                    sourceImageIndices: [idx],
                    studentWorkLines: [],
                    confidence: 0.1
                  }]
                }))
              };
              
              // Bind absolute global indices so downstream page mapping stays correct
              (parsedChunk.pages || []).forEach((p: any, localIdx: number) => {
                if (p && typeof p === 'object') p._globalPageIndex = chunkIndices[localIdx];
              });
              chunkPages.push(...(parsedChunk.pages || []));
              return { chunkIndex, pages: chunkPages, apiUsed: '', usageTokens: 0, inputTokens: 0, outputTokens: 0 }; // Move to the next chunk safely
            } else if (isRecitationBlockError(error)) {
              if (!antiRecitationMode) {
                console.warn(`⚠️ [CLASSIFICATION] RECITATION hit on Q${questionNumber} page(s) [${chunkIndices.map(p => p + 1).join(', ')}] — retrying in anti-recitation student-work-only mode.`);
                return await runChunk(chunkIndex, chunkIndices, true);
              }
              if (chunkIndices.length > 1) {
                const mid = Math.ceil(chunkIndices.length / 2);
                const leftIndices = chunkIndices.slice(0, mid);
                const rightIndices = chunkIndices.slice(mid);
                console.warn(`🔄 [CLASSIFICATION] RECITATION persisted on Q${questionNumber} (${chunkIndices.length} pages) — splitting into [${leftIndices.length}, ${rightIndices.length}] page retries...`);
                const [leftRes, rightRes] = await Promise.all([
                  runChunk(chunkIndex, leftIndices, true),
                  runChunk(chunkIndex, rightIndices, true)
                ]);
                return {
                  chunkIndex,
                  pages: [...leftRes.pages, ...rightRes.pages],
                  apiUsed: leftRes.apiUsed || rightRes.apiUsed,
                  usageTokens: (leftRes.usageTokens || 0) + (rightRes.usageTokens || 0),
                  inputTokens: (leftRes.inputTokens || 0) + (rightRes.inputTokens || 0),
                  outputTokens: (leftRes.outputTokens || 0) + (rightRes.outputTokens || 0)
                };
              }
              if (!isOpenAI) {
                const { isOpenAIConfigured } = await import('../../config/aiModels.js');
                if (isOpenAIConfigured()) {
                  try {
                    console.warn(`⚠️ [CLASSIFICATION] RECITATION persisted on single page ${chunkIndices[0] + 1} (Q${questionNumber}) — falling back to OpenAI Vision.`);
                    aiResponse = await ModelProvider.callOpenAIChat(
                      taskSystemPrompt,
                      taskUserPrompt,
                      imagePayload,
                      'gpt-4o',
                      true,
                      tracker,
                      'classification'
                    );
                    apiUsed = `OpenAI ${aiResponse.modelName} (recitation-fallback)`;
                  } catch (openAiErr) {
                    console.error(`❌ [CLASSIFICATION] OpenAI RECITATION fallback failed on Q${questionNumber} page ${chunkIndices[0] + 1}:`, openAiErr);
                  }
                }
              }
              if (!aiResponse) {
                console.error(`🚨 [CLASSIFICATION] RECITATION recovery exhausted on Q${questionNumber} page(s) [${chunkIndices.map(p => p + 1).join(', ')}] — tagging pages as classificationFailed so Stage 4 Vision inspects images directly.`);
                return {
                  chunkIndex,
                  pages: buildFailedChunkPages(chunkIndices, 'RECITATION', `Classification blocked by RECITATION on Q${questionNumber}`),
                  apiUsed: 'error:RECITATION',
                  usageTokens: 0,
                  inputTokens: 0,
                  outputTokens: 0
                };
              }
            } else {
              throw error; // Rethrow if it's not a MAX_TOKENS or RECITATION error
            }
          }

          content = aiResponse.content;
          usageTokens = aiResponse.usageTokens;
          inputTokens = aiResponse.inputTokens || 0;
          outputTokens = aiResponse.outputTokens || 0;

          const cleanContent = this.cleanGeminiResponse(content);
          
          if (debug || process.env.DEBUG_RAW_CLASSIFICATION_RESPONSE === 'true') {
            console.log(`\n\x1b[36m[CLASSIFICATION DEBUG] Q${questionNumber} Chunk ${i/BATCH_SIZE + 1} Raw Response:\x1b[0m`);
            console.log(cleanContent);
          }

          try {
            parsedChunk = this.parseJsonWithSanitization(cleanContent);
          } catch (error) {
            let recoveredByRetry = false;
            if (!isOpenAI) {
              console.warn(`⚠️ [CLASSIFICATION] JSON parse failed on Q${questionNumber} Chunk ${i/BATCH_SIZE + 1} — retrying once with ${validatedModel} to avoid dropping student work.`);
              try {
                const retryUseMediumRes =
                  !isVerbatimProse &&
                  process.env.ENABLE_CLASSIFICATION_MEDIUM_RES !== 'false' &&
                  process.env.NODE_ENV !== 'test';
                const retryResponse = await ModelProvider.callGeminiChat(
                  taskSystemPrompt,
                  taskUserPrompt,
                  imagePayload,
                  validatedModel as any,
                  true,
                  tracker,
                  'classification',
                  undefined,
                  retryUseMediumRes
                    ? { imageMediaResolutions: imagePayload.map(() => 'MEDIUM' as const) }
                    : undefined
                );
                const retryClean = this.cleanGeminiResponse(retryResponse.content);
                parsedChunk = this.parseJsonWithSanitization(retryClean);
                usageTokens += retryResponse.usageTokens || 0;
                inputTokens += retryResponse.inputTokens || 0;
                outputTokens += retryResponse.outputTokens || 0;
                apiUsed = `Google ${modelName} (Service Account, retry)`;
                recoveredByRetry = true;
              } catch (retryErr) {
                console.error(`❌ [CLASSIFICATION] Retry with ${validatedModel} also failed for Q${questionNumber} Chunk ${i/BATCH_SIZE + 1}:`, retryErr);
              }
            }
            if (!recoveredByRetry) {
              console.error(`❌ [CLASSIFICATION] JSON Parse Failure for Q${questionNumber} Chunk ${i/BATCH_SIZE + 1}. Creating Fallback.`, error);
              parsedChunk = {
                pages: chunkIndices.map(idx => ({
                  category: "questionAnswer",
                  reasoning: `JSON Parse Error for Q${questionNumber} on Page ${idx + 1}. Falling back to manual review placeholder.`,
                  questions: [
                    {
                      questionNumber: questionNumber,
                      text: "MANUAL_REVIEW_REQUIRED_JSON_ERROR (The AI output was malformed)",
                      studentWorkLines: [],
                      confidence: 0.1
                    }
                  ]
                }))
              };
            }
          }

          // ALIGNMENT FIX: Zip parsed pages exactly with chunkIndices (normalize compact wire keys `c`/`rot`/`qs`)
          const expandPageCategory = (cat: any): string => {
            if (cat === 'qa') return 'questionAnswer';
            if (cat === 'qo') return 'questionOnly';
            if (cat === 'ms' || cat === 'markScheme' || cat === 'mark_scheme') return 'markScheme';
            if (cat === 'meta') return 'metadata';
            return typeof cat === 'string' && cat ? cat : 'questionAnswer';
          };
          chunkIndices.forEach((globalIdx, localIdxInChunk) => {
            let aiPage = (parsedChunk?.pages && Array.isArray(parsedChunk.pages)) ? parsedChunk.pages[localIdxInChunk] : null;
            if (!aiPage || typeof aiPage !== 'object') {
               console.warn(`⚠️ [CLASSIFICATION] AI omitted page result for global index ${globalIdx} (Chunk ${i/BATCH_SIZE + 1}). Creating empty placeholder.`);
               aiPage = {
                 category: "questionAnswer",
                 reasoning: "AI dropped this page from its response array.",
                 questions: []
               };
            } else {
               if (aiPage.category === undefined && aiPage.c !== undefined) {
                 aiPage.category = expandPageCategory(aiPage.c);
               }
               if (aiPage.rotation === undefined && aiPage.rot !== undefined) {
                 aiPage.rotation = aiPage.rot;
               }
               if (!Array.isArray(aiPage.questions) && Array.isArray(aiPage.qs)) {
                 aiPage.questions = aiPage.qs;
               }
               if (aiPage.optionalGroups === undefined && aiPage.og !== undefined) {
                 aiPage.optionalGroups = aiPage.og;
               }
            }
            if (aiPage.optionalGroups === undefined && (parsedChunk?.optionalGroups !== undefined || parsedChunk?.og !== undefined) && localIdxInChunk === 0) {
              aiPage.optionalGroups = parsedChunk.optionalGroups ?? parsedChunk.og;
            }
            // Bind the absolute global index to the page object
            aiPage._globalPageIndex = globalIdx;
            chunkPages.push(aiPage);
          });

          return { chunkIndex, pages: chunkPages, apiUsed, usageTokens, inputTokens, outputTokens };
        };

        // Run chunks concurrently (bounded per task) and re-assemble in original page order
        const chunkResults: Array<Awaited<ReturnType<typeof runChunk>>> = [];
        for (let c = 0; c < chunkDescriptors.length; c += CHUNK_CONCURRENCY) {
          const wave = chunkDescriptors.slice(c, c + CHUNK_CONCURRENCY);
          const waveResults = await Promise.all(wave.map(d => runChunk(d.chunkIndex, d.chunkIndices)));
          chunkResults.push(...waveResults);
        }
        chunkResults.sort((a, b) => a.chunkIndex - b.chunkIndex);
        chunkResults.forEach(r => {
          totalUsageTokens += r.usageTokens;
          totalInputTokens += r.inputTokens;
          totalOutputTokens += r.outputTokens;
          if (r.apiUsed) finalApiUsed = r.apiUsed;
          finalParsedPages.push(...r.pages);
        });

        let parsed = { pages: finalParsedPages };
        let apiUsed = finalApiUsed;

        // Process results
        // The AI returns a "pages" array. We need to map these back to the original page indices.
        const parsedPages = Array.isArray(parsed?.pages) ? parsed.pages : [];
        parsedPages.forEach((pageResult: any, localIdx: number) => {
          if (!pageResult || typeof pageResult !== 'object') return;

          // Retrieve the strictly bound global index
          const globalPageIndex = pageResult._globalPageIndex;

          // Assign usage tokens to the first page of the question to avoid double counting
          const isFirstPageOfQuestion = localIdx === 0;

          const rawQuestions = Array.isArray(pageResult?.questions) ? pageResult.questions : [];
          const processedQuestions = this.parseQuestionsFromResponse({ questions: rawQuestions }, 0.9) || [];

          // NOTE: Text Shield (printed text filtering) removed to prevent stripping of typed model answers.

          // ✅ CRITICAL FIX: Inject pageIndex into Question, SubQuestions, AND Lines
          if (Array.isArray(processedQuestions)) {
            const injectPageIndex = (node: any) => {
              if (!node || typeof node !== 'object') return;

              // 1. Fix the Node itself (This overrides the AI's relative "0" with the true Global Index)
              node.pageIndex = globalPageIndex;
              node.sourceImageIndex = globalPageIndex;
              node.sourceImageIndices = [globalPageIndex];

              // 2. Fix Student Work Lines
              const workLines = Array.isArray(node.studentWorkLines) ? node.studentWorkLines : [];
              workLines.forEach((line: any) => {
                if (!line || typeof line !== 'object') return;
                line.pageIndex = globalPageIndex;
                if (line.position) line.position.pageIndex = globalPageIndex;
              });

              // 3. Recurse into SubQuestions
              const subQuestions = Array.isArray(node.subQuestions) ? node.subQuestions : [];
              subQuestions.forEach((sq: any) => injectPageIndex(sq));
            };

            // Apply to all questions
            processedQuestions.forEach(q => injectPageIndex(q));

            // Deterministically enforce scoped question prefixes (e.g. S2-4, P4-2) assigned by the post-mapper pass
            const pageMapForBinding = resolvedPageMaps?.find(m => m.pageIndex === globalPageIndex) || resolvedPageMaps?.[globalPageIndex];
            if (allowDuplicateQuestionScoping && pageMapForBinding) {
              bindScopedQuestionNumbersOnPage(processedQuestions, pageMapForBinding as any);
            }

            // 🛡️ CONTINUATION PAGE QUESTION NUMBER BINDING:
            // When a task targets a single base question (e.g. Q3 across pages [4, 5], or a multi-page unnumbered essay task),
            // a lined continuation page has no printed question number header.
            // Ensure extracted questions on continuation pages retain that base question number.
            const isSingleBaseQTask = Array.isArray(baseQNumbers) && baseQNumbers.length === 1;
            const pageMappedBaseQs = Array.from(pageToBaseQs.get(globalPageIndex) || []);
            const pageSingleMappedBaseQ = pageMappedBaseQs.length === 1 ? pageMappedBaseQs[0] : null;
            const allowBinding = !(task as any).isFullPage || (isVerbatimProse && (task as any).isFullPage && isSingleBaseQTask);
            if (allowBinding && (isSingleBaseQTask || pageSingleMappedBaseQ)) {
              const targetBaseQ = isSingleBaseQTask ? baseQNumbers![0] : pageSingleMappedBaseQ!;
              processedQuestions.forEach((q: any) => {
                if (!q || typeof q !== 'object') return;
                const currentQNum = String(q.questionNumber || '').trim();
                const currentBaseQ = getScopedBaseQuestionNumber(currentQNum) || '';
                if (!currentBaseQ || (isVerbatimProse && isSingleBaseQTask && currentBaseQ !== targetBaseQ)) {
                  q.questionNumber = targetBaseQ;
                }
              });
            }

            // 🛡️ MAPPER SANITIZER HAS BEEN REMOVED TO PREVENT CORRUPTING VALID QUESTIONS
            // The Mapper is fast but can miss questions (e.g. Q5 on a dense page). 
            // Coercing AI results to the Mapper's incomplete list destroys valid data.
          }

          const pageMap = resolvedPageMaps?.find(m => m.pageIndex === globalPageIndex) || resolvedPageMaps?.[globalPageIndex];
          const mapperHints = Array.isArray(pageMap?.questions)
            ? pageMap.questions.map((q: any) => typeof q === 'string' ? q : q?.questionNumber).filter(Boolean)
            : [];
          const rawMapperCategory = pageMap?.category || 'questionAnswer';
          const safeProcessedQuestions = Array.isArray(processedQuestions) ? processedQuestions : [];
          if (skipPrintedText && lockedPaper && safeProcessedQuestions.length > 0) {
            const backfillRes = backfillSkippedPrintedTextFromDb(safeProcessedQuestions, lockedPaper);
            if (backfillRes.missingBaseQs.length > 0) {
              selfHealPageIndices.push(globalPageIndex);
            }
          }
          const isConfirmedBlankRefPage = confirmedBlankRefPageIndices.has(globalPageIndex);
          if (isConfirmedBlankRefPage && safeProcessedQuestions.length > 0) {
            const stripHallucinatedStudentWork = (node: any) => {
              if (!node || typeof node !== 'object') return;
              node.studentWorkLines = [];
              if ('studentWork' in node) node.studentWork = '';
              if ('hasStudentDrawing' in node) node.hasStudentDrawing = false;
              if ('studentDrawingPages' in node) node.studentDrawingPages = [];
              if (Array.isArray(node.subQuestions)) {
                node.subQuestions.forEach((sq: any) => stripHallucinatedStudentWork(sq));
              }
            };
            safeProcessedQuestions.forEach((q: any) => stripHallucinatedStudentWork(q));
          }
          const hasHeliumStudentWork = !isConfirmedBlankRefPage && safeProcessedQuestions.some((q: any) =>
            Boolean(
              q?.hasStudentDrawing ||
              (Array.isArray(q?.studentWorkLines) && q.studentWorkLines.length > 0) ||
              (q?.studentWork && q.studentWork !== 'null' && String(q.studentWork).trim().length > 0) ||
              (Array.isArray(q?.subQuestions) && q.subQuestions.some((sq: any) =>
                Boolean(
                  sq?.hasStudentDrawing ||
                  (Array.isArray(sq?.studentWorkLines) && sq.studentWorkLines.length > 0) ||
                  (sq?.studentWork && sq.studentWork !== 'null' && String(sq.studentWork).trim().length > 0)
                )
              ))
            )
          );
          const heliumCategory = typeof pageResult.category === 'string' && pageResult.category ? pageResult.category : undefined;
          const isHeliumMarkScheme = heliumCategory === 'markScheme' && rawMapperCategory !== 'frontPage';
          const baseCategory = isConfirmedBlankRefPage
            ? 'questionOnly'
            : (heliumCategory === 'questionAnswer' || hasHeliumStudentWork)
              ? 'questionAnswer'
              : rawMapperCategory;
          const effectiveCategory = isConfirmedBlankRefPage
            ? (safeProcessedQuestions.length > 0 ? 'questionOnly' : 'metadata')
            : pageResult.classificationFailed
              ? 'questionAnswer'
              : isHeliumMarkScheme
                ? 'markScheme'
                : (safeProcessedQuestions.length === 0 && mapperHints.length === 0)
                  ? (rawMapperCategory === 'frontPage' ? 'frontPage' : 'metadata')
                  : baseCategory;
          const finalQuestions = isHeliumMarkScheme ? [] : safeProcessedQuestions;

          const normalizedOptionalGroups = normalizeOptionalGroups(pageResult.optionalGroups ?? pageResult.og);

          results.push({
            pageIndex: globalPageIndex,
            mapperCategory: effectiveCategory,  // Add mapper category for mode detection
            result: {
              category: effectiveCategory, // Downgrade to metadata (preserving true frontPage) if both passes confirmed 0 questions/work
              reasoning: isHeliumMarkScheme
                ? 'Mark scheme page detected by Classification (Helium) — excluded from student work'
                : (pageResult.reasoning || `Question ${questionNumber} extraction`),
              questions: finalQuestions,
              apiUsed,
              usageTokens: isFirstPageOfQuestion ? totalUsageTokens : 0,
              llmInputTokens: isFirstPageOfQuestion ? totalInputTokens : 0,
              llmOutputTokens: isFirstPageOfQuestion ? totalOutputTokens : 0,
              mapperHints,
              ...(pageResult.rotation !== undefined ? { rotation: pageResult.rotation } : {}),
              ...(normalizedOptionalGroups ? { optionalGroups: normalizedOptionalGroups } : {}),
              ...(pageResult.classificationFailed
                ? {
                    classificationFailed: true,
                    classificationError: String(pageResult.classificationError || 'CLASSIFICATION_FAILED')
                  }
                : {})
            }
          });
        });

        return selfHealPageIndices;
      };

      // 🛡️ [DB-VERIFIED SKIP-"t" GUARDRAIL]:
      // Only consider omitting printed question text ("t") on Chunks 1..N when:
      //  1) Exactly 1 DB paper matches paperCode + examSeries (year)
      //  2) Canary Chunk-0 (>= 2 Qs incl. numeric tokens, 0 contradictions) passes
      //  3) Back-half Pre-Flight evidence_text_snippet (>= 1 match, < 2 contradictions) passes
      let skipPrintedTextUnlocked = false;
      let slimScannedUploadedMsUnlocked = false;
      let slimNonDbTextUnlocked = false;
      let lockedPaperForSkip: LockedDbPaperCandidate | null = null;
      const pagesToSelfHeal = new Set<number>();

      if (
        process.env.ENABLE_CLASSIFICATION_DB_SKIP_TEXT !== 'false' &&
        !isVerbatimProse &&
        markingTasks.length >= 2 &&
        dbSkipContext
      ) {
        lockedPaperForSkip = await resolveSingleDbPaperCandidate({
          ...dbSkipContext,
          customText: dbSkipContext.customText ?? customText
        });
        if (lockedPaperForSkip) {
          const canaryTask = markingTasks.shift()!;
          try {
            await processQuestionTask(canaryTask);
            completedTasks++;
          } catch (err) {
            console.error(`❌ [CLASSIFICATION] Canary task Q${canaryTask.questionNumber} failed:`, err);
          }
          const canaryQuestions = results.flatMap(r => r.result?.questions || []);
          const check = verifyCanaryChunkAndLateAnchor({
            lockedPaper: lockedPaperForSkip,
            canaryQuestions,
            geometryResults: dbSkipContext.geometryResults,
            totalPages: images.length
          });
          if (check.unlocked) {
            skipPrintedTextUnlocked = true;
            console.log(
              `⚡ [CLASSIFICATION-DB-SKIP] Verified "${lockedPaperForSkip.displayLabel}" (canary=${check.matchedCanaryCount}/${check.probedCanaryCount}, late=${check.matchedLateCount}/${check.probedLateCount}) — skipping printed question text on remaining ${markingTasks.length} task(s)!`
            );
          } else {
            console.log(
              `🛡️ [CLASSIFICATION-DB-SKIP] Guardrail held (${check.reason}) — classifying remaining ${markingTasks.length} task(s) with full printed text.`
            );
          }
        } else if (
          process.env.ENABLE_CLASSIFICATION_SLIM_NON_DB === 'true' &&
          !dbSkipContext.hasUploadedMarkScheme &&
          markingTasks.length >= 2
        ) {
          // Confirmed NOT in DB and NO uploaded Mark Scheme to auto-catalog:
          // Run Task 0 with full printed text (serves as DB-detection safety probe + implicit prefix cache warmup),
          // then slim verbatim printed question text on Tasks 1..N (Marking receives full wording from Vision/OCR + image).
          const probeTask = markingTasks.shift()!;
          try {
            await processQuestionTask(probeTask);
            completedTasks++;
          } catch (err) {
            console.error(`❌ [CLASSIFICATION] Non-DB probe task Q${probeTask.questionNumber} failed:`, err);
          }
          slimNonDbTextUnlocked = true;
          console.log(
            `⚡ [CLASSIFICATION-SLIM] Paper not in DB & no MS attached — probed Q${probeTask.questionNumber} with full text; slimming verbatim question text on remaining ${markingTasks.length} task(s).`
          );
        }
      }

      if (
        !skipPrintedTextUnlocked &&
        !slimNonDbTextUnlocked &&
        !lockedPaperForSkip &&
        !isVerbatimProse &&
        process.env.ENABLE_CLASSIFICATION_SLIM_NON_DB !== 'false' &&
        dbSkipContext?.hasUploadedMarkScheme === true &&
        dbSkipContext?.isDigitalQp === false &&
        markingTasks.length >= 1
      ) {
        slimScannedUploadedMsUnlocked = true;
        console.log(
          `⚡ [CLASSIFICATION-SLIM] Scanned QP with uploaded MS — enabling anti-recitation slim printed-text mode across ${markingTasks.length} task(s).`
        );
      }

      // Worker Pool for Marking Pass
      const worker = async (workerId: number) => {
        while (markingTasks.length > 0) {
          const task = markingTasks.shift();
          if (!task) break;

          const startTime = Date.now();
          try {
            const healPages = await processQuestionTask(
              task,
              skipPrintedTextUnlocked && lockedPaperForSkip
                ? { skipPrintedText: true, lockedPaper: lockedPaperForSkip }
                : slimScannedUploadedMsUnlocked
                  ? { slimScannedUploadedMs: true }
                  : slimNonDbTextUnlocked
                    ? { slimNonDbText: true }
                    : undefined
            );
            healPages.forEach(p => pagesToSelfHeal.add(p));
            const duration = (Date.now() - startTime) / 1000;
            completedTasks++;

          } catch (err) {
            const errCode = String((err as any)?.message || err || 'CLASSIFICATION_ERROR').slice(0, 120);
            console.error(`❌ [CLASSIFICATION] Failed to mark Q${task.questionNumber}:`, err);
            const existingPages = new Set(results.map(r => r.pageIndex));
            const taskQs = Array.isArray(task.baseQNumbers) && task.baseQNumbers.length > 0
              ? task.baseQNumbers
              : [task.questionNumber];
            for (const pIdx of task.pageIndices || []) {
              if (existingPages.has(pIdx)) continue;
              results.push({
                pageIndex: pIdx,
                mapperCategory: 'questionAnswer',
                result: {
                  category: 'questionAnswer',
                  reasoning: `Classification failed on Q${task.questionNumber}: ${errCode}`,
                  classificationFailed: true,
                  classificationError: errCode,
                  questions: taskQs.filter(Boolean).map(qNum => ({
                    questionNumber: String(qNum),
                    text: '',
                    sourceImageIndex: pIdx,
                    sourceImageIndices: [pIdx],
                    studentWorkLines: [],
                    confidence: 0.1
                  })),
                  apiUsed: `error:${errCode}`,
                  usageTokens: 0
                }
              });
            }
          }
        }
      };

      const workers = Array(Math.min(CONCURRENCY_LIMIT, markingTasks.length))
        .fill(null)
        .map((_, i) => worker(i + 1));

      await Promise.all(workers);

      // 🔄 Self-healing single-page fallback: if any skipped-text page had an uncataloged/missing Q#,
      // re-run Classification ONLY on that single page with full printed text ("t") enabled.
      if (pagesToSelfHeal.size > 0) {
        console.warn(
          `🔄 [CLASSIFICATION-DB-SKIP] Self-healing ${pagesToSelfHeal.size} page(s) [${Array.from(pagesToSelfHeal).map(p => p + 1).join(', ')}] with full printed text...`
        );
        for (const healIdx of pagesToSelfHeal) {
          for (let rIdx = results.length - 1; rIdx >= 0; rIdx--) {
            if (results[rIdx].pageIndex === healIdx) {
              results.splice(rIdx, 1);
            }
          }
          const pageMap = resolvedPageMaps?.find(m => m.pageIndex === healIdx);
          const rawQs = Array.isArray(pageMap?.flatQuestions) && pageMap!.flatQuestions!.length > 0
            ? pageMap!.flatQuestions!
            : (Array.isArray(pageMap?.questions)
                ? pageMap!.questions!.map((q: any) => typeof q === 'string' ? q : q?.questionNumber).filter(Boolean)
                : []);
          const baseQs = Array.from(new Set(rawQs.map((q: string) => getScopedBaseQuestionNumber(q) || getBaseQuestionNumber(q)).filter(Boolean)));
          const healTask = baseQs.length > 0
            ? { questionNumber: baseQs[0], pageIndices: [healIdx], baseQNumbers: baseQs }
            : ({ questionNumber: `Page ${healIdx + 1}`, pageIndices: [healIdx], isFullPage: true } as any);
          try {
            await processQuestionTask(healTask, { skipPrintedText: false });
          } catch (err) {
            console.error(`❌ [CLASSIFICATION-DB-SKIP] Self-heal failed on Page ${healIdx + 1}:`, err);
          }
        }
      }

      // Handle pages that were NOT mapped to any active question task (e.g., front pages, unattempted question pages)
      for (let i = 0; i < images.length; i++) {
        const hasResult = results.some(r => r.pageIndex === i);
        if (!hasResult) {
          const mapResult = resolvedPageMaps.find(m => m.pageIndex === i);
          const rawCategory = mapResult?.category;
          const preservedHints = Array.isArray(mapResult?.flatQuestions) && mapResult.flatQuestions.length > 0
            ? mapResult.flatQuestions
            : (Array.isArray(mapResult?.questions)
                ? mapResult.questions.map((q: any) => typeof q === 'string' ? q : q?.questionNumber).filter(Boolean)
                : []);

          if (preservedHints.length > 0) {
            // Preserve Mapper-assigned question numbers as lightweight unattempted question stubs
            // (category: 'questionOnly', $0 Classification LLM cost) so MarkingPipelineService can
            // either keep them in Marking Mode for full-exam denominators (unscoped) or exclude them (scoped).
            const groupedStubs = new Map<string, { questionNumber: string; subParts: string[] }>();
            for (const rawHint of preservedHints) {
              const str = String(rawHint || '').trim();
              const baseMatch = str.match(/^(\d+)/);
              if (!baseMatch) continue;
              const baseNum = baseMatch[1];
              const subPart = str.slice(baseNum.length).replace(/^[.\s()]+|[)\s]+$/g, '');
              if (!groupedStubs.has(baseNum)) {
                groupedStubs.set(baseNum, { questionNumber: baseNum, subParts: [] });
              }
              if (subPart && !groupedStubs.get(baseNum)!.subParts.includes(subPart)) {
                groupedStubs.get(baseNum)!.subParts.push(subPart);
              }
            }

            const stubQuestions = Array.from(groupedStubs.values()).map(g => ({
              questionNumber: g.questionNumber,
              text: '',
              studentWork: '',
              studentWorkLines: [],
              pageIndex: i,
              sourceImageIndex: i,
              sourceImageIndices: [i],
              isUnattempted: true,
              ...(g.subParts.length > 0
                ? {
                    subQuestions: g.subParts.map(part => ({
                      part,
                      text: '',
                      studentWork: '',
                      studentWorkLines: [],
                      pageIndex: i,
                      isUnattempted: true
                    }))
                  }
                : {})
            }));

            results.push({
              pageIndex: i,
              mapperCategory: 'questionOnly',
              result: {
                category: 'questionOnly',
                reasoning: `Unattempted question page (${preservedHints.join(', ')}) preserved from Map Pass`,
                questions: stubQuestions,
                mapperHints: preservedHints,
                _isBlankMappedPage: true,
                apiUsed: "Map Pass Detection",
                usageTokens: 0
              } as any
            });
          } else if (rawCategory === "markScheme") {
            results.push({
              pageIndex: i,
              mapperCategory: 'markScheme',
              result: {
                category: 'markScheme',
                reasoning: "Mark scheme page detected by Map Pass (Helium) — excluded from student work",
                questions: [],
                mapperHints: [],
                apiUsed: "Map Pass Detection",
                usageTokens: 0
              }
            });
          } else {
            const category: "questionOnly" | "questionAnswer" | "metadata" | "frontPage" =
              (rawCategory === "frontPage" || rawCategory === "metadata")
                ? rawCategory
                : "metadata";

            results.push({
              pageIndex: i,
              mapperCategory: category,
              result: {
                category: category,
                reasoning: "Front page or blank booklet page detected by Map Pass - contains no questions",
                questions: [],
                mapperHints: [],
                apiUsed: "Map Pass Detection",
                usageTokens: 0
              }
            });
          }
        }
      }

      // Consolidate multiple question-batch results that ran on the same dense pageIndex
      const consolidatedByPage = new Map<number, { pageIndex: number; mapperCategory?: string; result: ClassificationResult }>();
      for (const entry of results) {
        const existing = consolidatedByPage.get(entry.pageIndex);
        if (!existing) {
          consolidatedByPage.set(entry.pageIndex, {
            ...entry,
            result: {
              ...entry.result,
              questions: [...(entry.result.questions || [])]
            }
          });
        } else {
          existing.result.questions = [
            ...(existing.result.questions || []),
            ...(entry.result.questions || [])
          ];
          existing.result.usageTokens = (existing.result.usageTokens || 0) + (entry.result.usageTokens || 0);
          existing.result.llmInputTokens = (existing.result.llmInputTokens || 0) + (entry.result.llmInputTokens || 0);
          existing.result.llmOutputTokens = (existing.result.llmOutputTokens || 0) + (entry.result.llmOutputTokens || 0);
          if (entry.result.category === 'questionAnswer') {
            existing.result.category = 'questionAnswer';
            existing.mapperCategory = 'questionAnswer';
          }
        }
      }
      results.length = 0;
      results.push(...consolidatedByPage.values());

      // Sort by page index
      results.sort((a, b) => a.pageIndex - b.pageIndex);

      const hasInvalidPlaceholder = results.some(r => {
        if (r.result?.classificationFailed === true) return true;
        const serialized = JSON.stringify(r.result);
        return serialized.includes('MANUAL_REVIEW_REQUIRED') || serialized.includes('AI dropped this page from its response array.');
      });

      if (results.length === images.length && !hasInvalidPlaceholder) {
        const serializedResults = JSON.stringify(results);
        if (this.classificationMemoryCache.size >= this.MEMORY_CACHE_MAX_ENTRIES) {
          const oldestKey = this.classificationMemoryCache.keys().next().value;
          if (oldestKey) this.classificationMemoryCache.delete(oldestKey);
        }
        this.classificationMemoryCache.set(memCacheKey, {
          timestamp: Date.now(),
          data: JSON.parse(serializedResults)
        });

        // Best-effort Firestore persistent SHA-256 cache (72h TTL, structured JSON only — no raw images)
        if (process.env.NODE_ENV !== 'test' && Buffer.byteLength(serializedResults, 'utf8') <= this.FIRESTORE_MAX_PAYLOAD_BYTES) {
          try {
            const db = getFirestore();
            if (db) {
              const nowMs = Date.now();
              const expiresAtMs = nowMs + this.FIRESTORE_CACHE_TTL_MS;
              void db.collection(firestoreCollection).doc(cacheKey).set({
                resultsJson: serializedResults,
                pageCount: images.length,
                model: String(validatedModelForCache),
                cacheType: 'classification_images_sha256',
                createdAt: new Date(nowMs).toISOString(),
                expiresAtMs,
                expiresAt: new Date(expiresAtMs)
              }).catch(() => {});
            }
          } catch {}
        }
      }

      return results;
    } catch (error) {
      // Check if this is our validation error (fail fast)
      if (error instanceof Error && error.message.includes('Unsupported model')) {
        throw error;
      }

      // Google API error handling (suppress detailed logs for known RECITATION case)
      const errMsg = (error instanceof Error ? error.message : String(error));
      const isRecitation = errMsg.toUpperCase().includes('RECITATION');
      let actualModelName = 'unknown';
      let apiVersion = 'v1';

      if (isRecitation) {
        // Minimal logging for known issue
        console.error('❌ [GOOGLE API ERROR] Gemini API error: RECITATION');
      } else {
        const { getModelConfig } = await import('../../config/aiModels.js');
        try {
          const validatedModel = validateModel(model);
          const modelConfig = getModelConfig(validatedModel);
          actualModelName = modelConfig.apiEndpoint.split('/').pop()?.replace(':generateContent', '') || (model as string);
          apiVersion = modelConfig.apiEndpoint.includes('/v1beta/') ? 'v1beta' : 'v1';
          console.error(`❌ [GOOGLE API ERROR] Failed with model: ${actualModelName} (${apiVersion})`);
          console.error(`❌ [API ENDPOINT] ${modelConfig.apiEndpoint}`);
        } catch {
          // Ignore config errors during error handling
        }
        console.error(`❌ [GOOGLE ERROR] ${errMsg}`);
      }

      // Use unified error handling
      const { ErrorHandler } = await import('../../utils/errorHandler.js');
      const errorInfo = ErrorHandler.analyzeError(error);

      // Fail fast on 429 errors with clear message
      if (errorInfo.isRateLimit) {
        console.error(`❌ [QUOTA EXCEEDED] ${actualModelName} (${apiVersion}) quota exceeded`);
        throw new Error(`API quota exceeded for ${actualModelName} (${apiVersion}). Please check your Google Cloud Console for quota limits.`);
      }

      // Fallback only for specific Gemini "RECITATION" style errors
      // Reuse classifyImage for each image individually (which has its own fallback logic)
      const message = errMsg.toLowerCase();
      const shouldFallback = message.includes('recitation') || message.includes('promptfeedback') || message.includes('blockreason');
      const { isOpenAIConfigured } = await import('../../config/aiModels.js');

      if (shouldFallback && isOpenAIConfigured()) {
        try {
          console.warn('⚠️ [CLASSIFICATION] Gemini RECITATION-style error detected in multi-image call. Falling back to individual image classification.');

          // Fallback: Classify each image individually using classifyImage (which has its own fallback)
          const results: Array<{ pageIndex: number; mapperCategory?: string; result: ClassificationResult }> = [];

          for (let i = 0; i < images.length; i++) {
            const img = images[i];
            try {
              // Reuse classifyImage which already has hardcoded bypass and OpenAI fallback
              const result = await this.classifyImage(img.imageData, model, debug, img.fileName);
              results.push({
                pageIndex: img.pageIndex ?? i,
                mapperCategory: 'questionAnswer',  // Fallback path - pageMaps not in scope
                result
              });
            } catch (individualError) {
              // If individual classification also fails, log and continue with next image
              console.error(`❌ [CLASSIFICATION] Failed to classify image ${i + 1} (${img.fileName || 'unknown'}):`, individualError);
              // Add a fallback result to maintain page count
              results.push({
                pageIndex: img.pageIndex ?? i,
                mapperCategory: 'questionAnswer',  // Error fallback - pageMaps not in scope
                result: {
                  category: 'questionAnswer', // Error fallback - pageMaps not in scope
                  reasoning: 'Classification failed for this image',
                  questions: [],
                  apiUsed: 'error',
                  usageTokens: 0
                }
              });
            }
          }

          return results;
        } catch (fallbackError) {
          console.error('❌ [CLASSIFICATION] Individual image fallback also failed:', fallbackError);
          throw error; // Re-throw original error
        }
      }

      // If not a RECITATION error or OpenAI not configured, re-throw original error
      throw error;
    }
  }

  static async classifyImage(imageData: string, model: ModelType = 'fast', debug: boolean = false, fileName?: string): Promise<ClassificationResult> {
    const systemPrompt = getPrompt('classification.heavy.system');
    const userPrompt = getPrompt('classification.heavy.user');

    try {
      // Hardcoded test data: Only trigger when explicitly opted in via ENABLE_MOCK_CLASSIFICATION=true
      if (
        process.env.ENABLE_MOCK_CLASSIFICATION === 'true' &&
        (fileName === "IMG_1596.jpg" || fileName === "q21-edexcel-ball-pen-stroke.pdf" || fileName === "q21-edexcel-ball-pen-stroke.png")
      ) {
        const q21Text = "The diagram shows a plan of Jason's garden. [A composite shape is shown, described as: ABCO and DEFO are rectangles. CDO is a right-angled triangle. AFO is a sector of a circle with centre O and angle AOF = 90°. Dimensions are given: AB = 11m, BC = 7m, ED = 7m, FE = 9m.] Jason is going to cover his garden with grass seed. Each bag of grass seed covers 14 m² of garden. Each bag of grass seed costs £10.95. Work out how much it will cost Jason to buy all the bags of grass seed he needs.";

        return {
          category: "questionAnswer",
          reasoning: "The image contains the math question along with calculations and the final answer, which constitutes student work.",
          questions: [
            {
              questionNumber: "21", // Hardcoded test data includes question number
              text: q21Text,
              subQuestions: [],
              confidence: 0.95
            }
          ],
          apiUsed: "Hardcoded Test Data",
          usageTokens: 0
        };
      }

      const validatedModel = validateModel(model);
      const isOpenAI = (validatedModel as string).startsWith('openai-');

      let content: string;
      let usageTokens = 0;
      let apiUsed: string;
      let inputTokens = 0;
      let outputTokens = 0;

      if (isOpenAI) {
        const openaiModel = (validatedModel as string).replace('openai-', '');
        const aiResponse = await ModelProvider.callOpenAIChat(
          systemPrompt,
          userPrompt,
          imageData,
          openaiModel,
          true, // forceJsonResponse
          undefined, // tracker
          'classification'
        );
        content = aiResponse.content;
        usageTokens = aiResponse.usageTokens;
        apiUsed = `OpenAI ${aiResponse.modelName}`;
        inputTokens = aiResponse.inputTokens || 0;
        outputTokens = aiResponse.outputTokens || 0;
      } else {
        // Normal Gemini call
        const aiResponse = await ModelProvider.callGeminiChat(
          systemPrompt,
          userPrompt,
          imageData,
          validatedModel as any,
          true, // ⬅️ FORCE JSON RESPONSE
          undefined, // tracker (will record manually if needed)
          'classification'
        );
        content = aiResponse.content;
        usageTokens = aiResponse.usageTokens;
        apiUsed = `Google Gemini ${validatedModel}`;
        inputTokens = aiResponse.inputTokens || 0;
        outputTokens = aiResponse.outputTokens || 0;
      }

      const cleanContent = this.cleanGeminiResponse(content);
      let parsed;
      try {
        parsed = this.parseJsonWithSanitization(cleanContent);
      } catch (e) {
        throw new Error(`AI returned malformed JSON: ${e instanceof Error ? e.message : String(e)}`);
      }

      // Reuse same shared parsing function as Gemini for consistency
      const processedQuestions = this.parseQuestionsFromResponse(parsed, 0.9);

      return {
        category: parsed.category || (parsed.isQuestionOnly ? "questionOnly" : "questionAnswer"),
        reasoning: parsed.reasoning || '',
        questions: processedQuestions,
        apiUsed,
        usageTokens,
        llmInputTokens: inputTokens,
        llmOutputTokens: outputTokens
      };
    } catch (error) {
      // Check if this is our validation error (fail fast)
      if (error instanceof Error && error.message.includes('Unsupported model')) {
        // This is our validation error - re-throw it as-is
        throw error;
      }

      // Google API error handling (suppress detailed logs for known RECITATION case)
      const errMsg = (error instanceof Error ? error.message : String(error));
      const isRecitation = errMsg.toUpperCase().includes('RECITATION');
      let actualModelName = 'unknown';
      let apiVersion = 'v1';
      if (isRecitation) {
        // Minimal logging for known issue
        console.error('❌ [GOOGLE API ERROR] Gemini API error: RECITATION');
      } else {
        const { getModelConfig } = await import('../../config/aiModels.js');
        const modelConfig = getModelConfig(model);
        actualModelName = modelConfig.apiEndpoint.split('/').pop()?.replace(':generateContent', '') || (model as string);
        apiVersion = modelConfig.apiEndpoint.includes('/v1beta/') ? 'v1beta' : 'v1';
        console.error(`❌ [GOOGLE API ERROR] Failed with model: ${actualModelName} (${apiVersion})`);
        console.error(`❌ [API ENDPOINT] ${modelConfig.apiEndpoint}`);
        console.error(`❌ [GOOGLE ERROR] ${errMsg}`);
      }

      // Use unified error handling
      const errorInfo = ErrorHandler.analyzeError(error);

      // Fail fast on 429 errors with clear message
      if (errorInfo.isRateLimit) {
        console.error(`❌ [QUOTA EXCEEDED] ${actualModelName} (${apiVersion}) quota exceeded`);
        throw new Error(`API quota exceeded for ${actualModelName} (${apiVersion}). Please check your Google Cloud Console for quota limits.`);
      }

      // Fallback only for specific Gemini "RECITATION" style errors
      const message = errMsg.toLowerCase();
      const shouldFallback = message.includes('recitation') || message.includes('promptfeedback') || message.includes('blockreason');
      const { isOpenAIConfigured } = await import('../../config/aiModels.js');
      if (shouldFallback && isOpenAIConfigured()) {
        try {
          console.warn('⚠️ [CLASSIFICATION] Gemini RECITATION-style error detected. Falling back to OpenAI.');
          // Reuse the same classification prompt for OpenAI fallback
          const systemPrompt = getPrompt('classification.heavy.system');
          const userPrompt = getPrompt('classification.heavy.user');
          const { ModelProvider } = await import('../../utils/ModelProvider.js');
          // Pass the image as data URL so OpenAI vision-capable models can see it
          const openai = await ModelProvider.callOpenAIChat(systemPrompt, userPrompt, imageData);
          let parsed;
          try {
            const cleanOpenAIContent = this.cleanGeminiResponse(openai.content);
            parsed = this.parseJsonWithSanitization(cleanOpenAIContent);
          } catch (parseErr) {
            console.error('❌ [CLASSIFICATION FALLBACK] OpenAI JSON parse failed:', parseErr);
            throw new Error('OpenAI fallback returned non-JSON content');
          }
          // Debug: Log raw AI response structure
          if (parsed.questions && Array.isArray(parsed.questions)) {
            console.log(`🔍 [CLASSIFICATION RAW - OpenAI] AI returned ${parsed.questions.length} question(s) with structure:`,
              parsed.questions.map((q: any) => ({
                questionNumber: q.questionNumber,
                hasText: !!q.text,
                hasSubQuestions: !!(q.subQuestions && q.subQuestions.length > 0),
                subQuestionsCount: q.subQuestions?.length || 0
              }))
            );
          }

          // Reuse same shared parsing function as Gemini for consistency (0.8 default confidence for OpenAI)
          const processedQuestions = this.parseQuestionsFromResponse(parsed, 0.8);

          return {
            category: parsed.category || (parsed.isQuestionOnly ? "questionOnly" : "questionAnswer"),
            reasoning: parsed.reasoning || 'OpenAI fallback classification',
            questions: processedQuestions,
            apiUsed: `OpenAI ${openai.modelName}`,
            usageTokens: openai.usageTokens || 0
          };
        } catch (fallbackErr) {
          console.error('❌ [CLASSIFICATION FALLBACK] OpenAI fallback failed:', fallbackErr);
          throw error; // surface original Gemini error
        }
      }

      // Fail fast otherwise - no fallback
      throw error;
    }
  }



  private static cleanGeminiResponse(content: string): string {
    let cleanContent = content.trim();
    if (cleanContent.startsWith('```json')) {
      cleanContent = cleanContent.replace(/^```json\s*/, '').replace(/\s*```$/, '');
    } else if (cleanContent.startsWith('```')) {
      cleanContent = cleanContent.replace(/^```\s*/, '').replace(/\s*```$/, '');
    }
    return cleanContent;
  }

  /**
   * Pre-normalizes un-evaluated arithmetic division or ternary expressions that Gemini
   * sometimes emits inside numeric coordinate fields (both `"p": [...]` arrays and
   * `"studentDrawingPosition": { "x": 204.0 / 10, ... }` objects) BEFORE `JSON.parse`.
   */
  private static normalizeNumericMathExpressions(rawJson: string): string {
    let normalized = rawJson;

    const evalNumericExpr = (rawVal: string): string => {
      let item = rawVal.trim();
      if (item.includes('?') && item.includes(':')) {
        item = item.split(':').pop()!.trim();
      }
      // First evaluate * and /
      item = item.replace(/(-?\d+\.?\d*)\s*([*/])\s*(-?\d+\.?\d*)/g, (mathMatch: string, num1: string, op: string, num2: string) => {
        const a = parseFloat(num1);
        const b = parseFloat(num2);
        if (op === '/' && b === 0) return mathMatch;
        const result = op === '*' ? a * b : a / b;
        return isNaN(result) ? mathMatch : Number(result.toFixed(4)).toString();
      });
      // Then evaluate binary + and - (e.g. `65 - 0.2` -> `64.8` in `"p": [8.5, 65 - 0.2, 68.0, 3.4]`)
      item = item.replace(/(-?\d+\.?\d*)\s+([+-])\s+(-?\d+\.?\d*)/g, (mathMatch: string, num1: string, op: string, num2: string) => {
        const a = parseFloat(num1);
        const b = parseFloat(num2);
        const result = op === '+' ? a + b : a - b;
        return isNaN(result) ? mathMatch : Number(result.toFixed(4)).toString();
      });
      if (/[<>?:]/.test(item)) {
        const numMatch = item.match(/-?\d+\.?\d*/);
        if (numMatch) item = numMatch[0];
      }
      return item;
    };

    // 1. Normalize `"p": [44.6, 260.0 / 10, 13.5, 6.2]` or `"p": [8.5, 65 - 0.2, 68.0, 3.4]` arrays
    normalized = normalized.replace(/"p"\s*:\s*\[([^\]]+)\]/g, (_match, arrayContents) => {
      const cleanedElements = arrayContents.split(',').map((el: string) => evalNumericExpr(el));
      return `"p": [${cleanedElements.join(', ')}]`;
    });

    // 2. Normalize object coordinate properties like `"x": 204.0 / 10` or `"y": 65 - 0.2` in `studentDrawingPosition`
    normalized = normalized.replace(
      /"(x|y|width|height|rotation|confidence)"\s*:\s*(-?\d+\.?\d*\s*(?:[*/]|\s+[+-]\s+)\s*-?\d+\.?\d*(?:\s*[<>?:][^\n\r,}]*)?)/g,
      (_match, key, expr) => `"${key}": ${evalNumericExpr(expr)}`
    );

    return normalized;
  }

  /**
   * Parse JSON with robust sanitization for invalid escape sequences
   * @param jsonString The JSON string to parse
   * @param returnString If true, return the sanitized string instead of parsed object (for parseGeminiResponse)
   * @returns Parsed object or sanitized string
   */
  private static parseJsonWithSanitization(jsonString: string, returnString: boolean = false): any {
    // Pre-normalize un-evaluated division/ternary expressions (e.g. `204.0 / 10` in `p` or `studentDrawingPosition`)
    // and stray-quote coordinate tuples BEFORE the first JSON.parse attempt so coordinate glitches never trigger a retry.
    const preNormalized = repairMalformedCoordinateTuples(this.normalizeNumericMathExpressions(jsonString));

    // First, try to parse directly (fast path for valid JSON)
    try {
      const parsed = JSON.parse(preNormalized);
      return returnString ? preNormalized : parsed;
    } catch (error) {
      // Log the error and problematic content
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('❌ [CLASSIFICATION] JSON Parse Error (first attempt):');
      console.error(`❌ [CLASSIFICATION] Error: ${errorMessage}`);

      // Find the position mentioned in the error (e.g., "at position 5963")
      const positionMatch = errorMessage.match(/position (\d+)/);
      const errorPosition = positionMatch ? parseInt(positionMatch[1], 10) : null;

      // Log the problematic content around the error position
      if (errorPosition !== null && errorPosition < preNormalized.length) {
        const start = Math.max(0, errorPosition - 100);
        const end = Math.min(preNormalized.length, errorPosition + 100);
        const context = preNormalized.substring(start, end);
        const relativePos = errorPosition - start;
        console.error(`❌ [CLASSIFICATION] Content around error position ${errorPosition}:`);
        console.error(`❌ [CLASSIFICATION] ...${context.substring(0, relativePos)}${'\x1b[31m'}${context[relativePos]}${'\x1b[0m'}${context.substring(relativePos + 1)}...`);
      } else {
        // If we can't find position, log a sample of the content
        console.error(`❌ [CLASSIFICATION] Content length: ${preNormalized.length} characters`);
        console.error(`❌ [CLASSIFICATION] First 500 chars: ${preNormalized.substring(0, 500)}`);
        if (preNormalized.length > 500) {
          console.error(`❌ [CLASSIFICATION] Last 500 chars: ...${preNormalized.substring(preNormalized.length - 500)}`);
        }
      }

      // Sanitize invalid escape sequences and bad control characters
      let sanitized = preNormalized;

      // 🛡️ [TOXIC-HALLUCINATION FIX]: Strip "undefined" if it appears in the JSON source.
      // Gemini sometimes appends `undefined` after numbers (e.g., 4.08undefined) or at the end of properties.
      sanitized = sanitized.replace(/undefined/gi, '');

      // Re-run numeric math & coordinate tuple normalization in case stripping `undefined` exposed a glitch
      sanitized = repairMalformedCoordinateTuples(this.normalizeNumericMathExpressions(sanitized));

      // 🛡️ [TOXIC-UNDERSCORE FIX]: If the AI gets caught in a loop generating escaped underscores,
      // it causes MAX_TOKENS truncation. We must strip these massive strings before JSON parsing.
      sanitized = sanitized.replace(/(?:\\+_+|_+){5,}/g, '');

      // FIX: Escape raw newlines and tabs within string literals
      // This handles the "Bad control character in string literal" error
      sanitized = sanitized.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"/gs, (match) => {
        return match.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
      });

      // CRITICAL: First, normalize excessive backslashes in LaTeX commands
      // The AI sometimes returns sequences like \\\\pi (4 backslashes) or \\\pi (3 backslashes)
      // In JSON source: \\ = single backslash in string, \\\\ = two backslashes in string
      // We need: single backslash for LaTeX = \\ in JSON source

      // Strategy: Fix all problematic backslash sequences before JSON parsing
      // Handle cases like: \\\sin, \\\\sin, \\\\\sin, etc.
      // Pattern explanation:
      // - (\\\\)+ matches one or more pairs of backslashes (each pair = one backslash in string)
      // - \\ matches a single backslash (invalid escape in JSON)
      // - ([a-zA-Z{]) matches the LaTeX command character
      // We want to normalize to exactly \\ (two backslashes in JSON = one backslash in string)

      // First, fix triple backslashes (most common): \\\command → \\command
      // This handles the case where we have: \\ (one backslash) + \ (invalid escape) + command
      sanitized = sanitized.replace(/(\\\\)\\([a-zA-Z{])/g, '\\\\$2');

      // Then fix sequences of 4+ backslashes: \\\\command → \\command
      sanitized = sanitized.replace(/(\\\\){2,}([a-zA-Z{])/g, '\\\\$2');

      // Also handle cases where backslashes appear before LaTeX commands in math mode ($...$)
      // Fix patterns like: $...\\\command...$ or $...\\\\command...$
      sanitized = sanitized.replace(/\$([^$]*?)(\\\\)\\([a-zA-Z{])/g, '$$1\\\\$3');
      sanitized = sanitized.replace(/\$([^$]*?)(\\\\){2,}([a-zA-Z{])/g, '$$1\\\\$3');

      // Fix invalid escape sequences (e.g., \x where x is not a valid escape character)
      // Valid escapes: \n, \r, \t, \\, \", \/, \b, \f, \uXXXX (where XXXX is 4 hex digits)
      // We need to escape backslashes that are not followed by valid escape characters
      // Be careful: \u must be followed by 4 hex digits, so we check for that separately
      // BUT: Skip if it's already a LaTeX command (\\command is already properly escaped)
      // Also skip if it's inside a string value (we'll handle those separately)

      // More aggressive: Fix any remaining triple+ backslash sequences
      // This catches cases like \\\sqrt which should be \\sqrt
      sanitized = sanitized.replace(/\\{3,}([a-zA-Z{])/g, '\\\\$1');

      // Fix invalid escape sequences using a robust tokenization approach
      // We match valid escapes first to consume them, then catch any remaining backslashes
      sanitized = sanitized.replace(/(\\\\)|(\\["nrt/])|(\\u[0-9a-fA-F]{4})|(\\)/g, (match, double, valid, unicode, invalid) => {
        if (double) return double; // Keep \\
        if (valid) return valid;   // Keep \n, \r, \t, \", \/
        if (unicode) return unicode; // Keep \uXXXX
        if (invalid) return '\\\\'; // Escape invalid backslashes (e.g. \s, \f, \b)
        return match;
      });

      // Fix common LaTeX escaping issues - only fix unescaped LaTeX commands
      // Use explicit character class instead of lookbehind to be safer
      sanitized = sanitized
        .replace(/([^\\])\\frac\{([^}]+)\}\{([^}]+)\}/g, '$1\\\\frac{$2}{$3}') // Fix \frac{}{} if not already escaped
        .replace(/^\\frac\{([^}]+)\}\{([^}]+)\}/g, '\\\\frac{$1}{$2}') // Handle start of string
        .replace(/([^\\])\\(times|pi|theta|alpha|beta|gamma|delta|omega|sqrt|mathrm|text)(?![a-zA-Z{])/g, '$1\\\\$2') // Fix common LaTeX commands
        .replace(/^\\(times|pi|theta|alpha|beta|gamma|delta|omega|sqrt|mathrm|text)(?![a-zA-Z{])/g, '\\\\$1'); // Handle start of string

      // Try parsing again after sanitization
      try {
        const parsed = JSON.parse(sanitized);
        console.log('✅ [CLASSIFICATION] JSON parsing succeeded after sanitization');
        return returnString ? sanitized : parsed;
      } catch (secondError) {
        // Attempt structural balanced-brace / LIFO-stack repair before failing
        const secondErrorMessage = secondError instanceof Error ? secondError.message : String(secondError);
        const repaired = ClassificationService.repairMalformedJson(sanitized);
        if (repaired) {
          console.log('✅ [CLASSIFICATION] JSON parsing succeeded after structural repair');
          return returnString ? repaired : JSON.parse(repaired);
        }

        console.error('❌ [CLASSIFICATION] JSON Parse Error (after sanitization):');
        console.error(`❌ [CLASSIFICATION] Error: ${secondErrorMessage}`);
        console.error(`❌ [CLASSIFICATION] Sanitized content length: ${sanitized.length} characters`);
        console.error(`❌ [CLASSIFICATION] Sanitized content (first 1000 chars): ${sanitized.substring(0, 1000)}`);

        // Find the position in the sanitized string
        const secondPositionMatch = secondErrorMessage.match(/position (\d+)/);
        if (secondPositionMatch) {
          const secondErrorPosition = parseInt(secondPositionMatch[1], 10);
          const start = Math.max(0, secondErrorPosition - 100);
          const end = Math.min(sanitized.length, secondErrorPosition + 100);
          const context = sanitized.substring(start, end);
          const relativePos = secondErrorPosition - start;
          console.error(`❌ [CLASSIFICATION] Sanitized content around error position ${secondErrorPosition}:`);
          console.error(`❌ [CLASSIFICATION] ...${context.substring(0, relativePos)}${'\x1b[31m'}${context[relativePos]}${'\x1b[0m'}${context.substring(relativePos + 1)}...`);
        }

        throw new Error(`Failed to parse Gemini response as JSON even after sanitization. Original error: ${errorMessage}. Sanitization error: ${secondErrorMessage}`);
      }
    }
  }

  /**
   * Structurally repairs malformed or truncated JSON emitted by Vision/Lite models:
   *   - Case A: Balanced root JSON object followed by trailing garbage (e.g. `{"pages":[...]},"}"`).
   *   - Case B: Trailing comma/quote glitch or truncated tail inside open strings/arrays/objects
   *     repaired via explicit LIFO delimiter stack closing.
   * Returns a valid JSON string if `JSON.parse` succeeds, otherwise `null`.
   */
  public static repairMalformedJson(raw: string): string | null {
    if (!raw || typeof raw !== 'string') return null;
    const startObj = raw.indexOf('{');
    const startArr = raw.indexOf('[');
    let startIdx = -1;
    if (startObj >= 0 && startArr >= 0) startIdx = Math.min(startObj, startArr);
    else startIdx = Math.max(startObj, startArr);
    if (startIdx < 0) return null;

    const slice = raw.slice(startIdx).trim();
    if (!slice) return null;

    // Case A: Balanced root object/array followed by stray trailing characters
    {
      let inString = false;
      let escaped = false;
      const stack: string[] = [];
      for (let i = 0; i < slice.length; i++) {
        const ch = slice[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          stack.push('}');
        } else if (ch === '[') {
          stack.push(']');
        } else if (ch === '}' || ch === ']') {
          if (stack.length > 0 && stack[stack.length - 1] === ch) {
            stack.pop();
            if (stack.length === 0) {
              const candidate = slice.slice(0, i + 1);
              try {
                JSON.parse(candidate);
                return candidate;
              } catch {
                break;
              }
            }
          } else {
            break;
          }
        }
      }
    }

    // Case B: Strip stray trailing malformed tail and close open string / LIFO delimiters
    const candidates = [
      slice.replace(/,\s*"\s*\}?\s*$/, ''),
      slice.replace(/,\s*\}?\s*$/, ''),
      slice,
    ];

    for (const base of candidates) {
      let text = base.trimEnd();
      if (!text) continue;
      let inString = false;
      let escaped = false;
      const stack: string[] = [];
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          stack.push('}');
        } else if (ch === '[') {
          stack.push(']');
        } else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        }
      }
      if (inString) {
        if (escaped) text = text.slice(0, -1);
        text += '"';
      }
      text = text.replace(/,\s*$/, '');
      const repaired = text + stack.reverse().join('');
      try {
        JSON.parse(repaired);
        return repaired;
      } catch {
        // Try next candidate
      }
    }

    return null;
  }

  /**
   * Scans every bounding box on a single page across questions/sub-questions (including minified `p`,
   * 5-element tuples, and `studentDrawingPosition`/`dp`) to decide once per page whether the LLM
   * emitted 0–1000 normalized coordinates or 0–100 percentage coordinates.
   * Prevents top-margin continuation lines (e.g. y=45, h=25) from staying unscaled at 45%.
   */
  private static detectPageAxisScale(questions: any[]): { horizLarge: boolean; vertLarge: boolean } {
    let horizLarge = false;
    let vertLarge = false;

    const inspectBox = (xRaw: any, yRaw: any, wRaw: any, hRaw: any) => {
      const px = Number(xRaw);
      const py = Number(yRaw);
      const pw = Number(wRaw);
      const ph = Number(hRaw);
      if (Number.isFinite(px) && Number.isFinite(pw) && (px > 100 || pw > 100 || (px + pw) > 105)) {
        horizLarge = true;
      }
      if (Number.isFinite(py) && Number.isFinite(ph) && (py > 100 || ph > 100 || (py + ph) > 105)) {
        vertLarge = true;
      }
    };

    const visit = (node: any) => {
      if (!node || typeof node !== 'object' || (horizLarge && vertLarge)) return;
      const lines = Array.isArray(node.studentWorkLines)
        ? node.studentWorkLines
        : (Array.isArray(node.w) ? node.w : []);
      for (const entry of lines) {
        if (Array.isArray(entry) && entry.length >= 5) {
          inspectBox(entry[1], entry[2], entry[3], entry[4]);
        } else if (entry && typeof entry === 'object') {
          if (Array.isArray(entry.p) && entry.p.length >= 4) {
            inspectBox(entry.p[0], entry.p[1], entry.p[2], entry.p[3]);
          } else if (entry.position && typeof entry.position === 'object') {
            inspectBox(entry.position.x, entry.position.y, entry.position.width, entry.position.height);
          }
        }
        if (horizLarge && vertLarge) return;
      }
      const dp = node.studentDrawingPosition ?? node.dp;
      if (Array.isArray(dp) && dp.length >= 4) {
        inspectBox(dp[0], dp[1], dp[2], dp[3]);
      } else if (dp && typeof dp === 'object') {
        inspectBox(dp.x, dp.y, dp.width, dp.height);
      }
      const subs = Array.isArray(node.subQuestions)
        ? node.subQuestions
        : (Array.isArray(node.sq) ? node.sq : []);
      for (const sq of subs) {
        visit(sq);
        if (horizLarge && vertLarge) return;
      }
    };

    for (const q of questions || []) {
      visit(q);
      if (horizLarge && vertLarge) break;
    }

    return { horizLarge, vertLarge };
  }

  /**
   * Parse hierarchical question structure from AI response
   */
  private static parseQuestionsFromResponse(parsed: any, defaultConfidence: number = 0.9): any[] {
    if (!parsed || typeof parsed !== 'object') {
      return [];
    }

    let pageGroups: any[][] = [];

    // Handle 'pages' structure (both verbose `questions` and compact `qs`) — keep pages grouped
    // so coordinate-scale detection (0-1000 vs 0-100) runs uniformly per page.
    if (Array.isArray(parsed.pages)) {
      parsed.pages.forEach((page: any) => {
        if (!page || typeof page !== 'object') return;
        const pageQs = Array.isArray(page.questions) ? page.questions : (Array.isArray(page.qs) ? page.qs : null);
        if (pageQs && pageQs.length > 0) {
          pageGroups.push(pageQs);
        }
      });
    }
    // Handle direct 'questions' / 'qs' structure
    else if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      pageGroups = [parsed.questions];
    } else if (Array.isArray(parsed.qs) && parsed.qs.length > 0) {
      pageGroups = [parsed.qs];
    }

    if (pageGroups.length === 0) {
      return [];
    }

    const recursiveParse = (rawNode: any, pageScale: { horizLarge: boolean; vertLarge: boolean }): any => {
      if (!rawNode || typeof rawNode !== 'object') return null;
      const q: any = { ...rawNode };
      // Expand compact wire keys -> canonical keys (idempotent & backward-compatible)
      if (q.questionNumber === undefined && q.qn !== undefined) q.questionNumber = q.qn;
      if (q.part === undefined && q.pt !== undefined) q.part = q.pt;
      if (q.text === undefined && typeof q.t === 'string') q.text = q.t;
      if (q.hasStudentDrawing === undefined && q.d !== undefined) q.hasStudentDrawing = Boolean(q.d);
      if (q.studentDrawingPosition === undefined && q.dp !== undefined) {
        if (Array.isArray(q.dp) && q.dp.length >= 4) {
          q.studentDrawingPosition = { x: q.dp[0], y: q.dp[1], width: q.dp[2], height: q.dp[3] };
        } else if (q.dp && typeof q.dp === 'object') {
          q.studentDrawingPosition = q.dp;
        }
      }
      if (!Array.isArray(q.subQuestions) && Array.isArray(q.sq)) {
        q.subQuestions = q.sq;
      }

      // 1. Normalize Coordinates (0-1000 to 0-100) and Translate Minified / Tuple JSON
      const rawWorkSource = Array.isArray(q.studentWorkLines)
        ? q.studentWorkLines
        : (Array.isArray(q.w) ? q.w : []);
      const workLines = rawWorkSource
        .map((entry: any) => {
          if (Array.isArray(entry) && entry.length >= 1) {
            const tupleText = String(entry[0] ?? '');
            if (entry.length >= 5) {
              return {
                text: tupleText,
                position: {
                  x: Number(entry[1]),
                  y: Number(entry[2]),
                  width: Number(entry[3]),
                  height: Number(entry[4])
                }
              };
            }
            return { text: tupleText };
          }
          if (entry && typeof entry === 'object') return { ...entry };
          return null;
        })
        .filter(Boolean);
      workLines.forEach((line: any) => {
        if (!line || typeof line !== 'object') return;

        // Translate minified 't' and 'p' from prompt back to internal 'text' and 'position'
        if (line.t !== undefined) {
          line.text = line.t;
          delete line.t;
        }
        if (line.p !== undefined && Array.isArray(line.p) && line.p.length === 4) {
          line.position = { x: line.p[0], y: line.p[1], width: line.p[2], height: line.p[3] };
          delete line.p;
        }

        let p = line.position;
        if (p && typeof p === 'object') {
          const px = Number(p.x);
          const py = Number(p.y);
          const pw = Number(p.width);
          const ph = Number(p.height);

          // Normalize uniformly per page axis so top-margin lines on 0-1000 continuation pages
          // never stay unscaled at 45%/85%.
          const isHorizLarge = pageScale.horizLarge || px > 100 || pw > 100 || (px + pw) > 105;
          const isVertLarge = pageScale.vertLarge || py > 100 || ph > 100 || (py + ph) > 105;

          if (isHorizLarge || isVertLarge) {
            line.position = {
              x: isHorizLarge ? px / 10 : px,
              y: isVertLarge ? py / 10 : py,
              width: isHorizLarge ? pw / 10 : pw,
              height: isVertLarge ? ph / 10 : ph
            };
          }
        }

        // [DEBUG] Drawing check
        if ((line.text || '').toLowerCase().includes('[drawing]') && !line.position) {
          console.error(`❌ [CLASSIFICATION ERROR] Q${q.questionNumber || '?'}: Found [DRAWING] but NO POSITION.`);
        }
      });

      const validateDrawingPosition = (pos: any): { x: number; y: number; width: number; height: number } | undefined => {
        if (!pos || typeof pos !== 'object') return undefined;
        let x = typeof pos.x === 'number' ? pos.x : parseFloat(pos.x);
        let y = typeof pos.y === 'number' ? pos.y : parseFloat(pos.y);
        let width = typeof pos.width === 'number' ? pos.width : parseFloat(pos.width);
        let height = typeof pos.height === 'number' ? pos.height : parseFloat(pos.height);

        // Normalize uniformly per page axis if on 0-1000 scale
        const isHorizLarge = pageScale.horizLarge || x > 100 || width > 100 || (x + width) > 105;
        const isVertLarge = pageScale.vertLarge || y > 100 || height > 100 || (y + height) > 105;
        if (isHorizLarge) {
          x /= 10;
          width /= 10;
        }
        if (isVertLarge) {
          y /= 10;
          height /= 10;
        }

        if (!isNaN(x) && !isNaN(y) && !isNaN(width) && !isNaN(height) && width > 1 && height > 1) {
          return {
            x: Math.max(0, Math.min(100, Math.round(x * 10) / 10)),
            y: Math.max(0, Math.min(100, Math.round(y * 10) / 10)),
            width: Math.max(0, Math.min(100, Math.round(width * 10) / 10)),
            height: Math.max(0, Math.min(100, Math.round(height * 10) / 10))
          };
        }
        return undefined;
      };

      const rawDrawingPos = q.studentDrawingPosition || (q.hasStudentDrawing && q.position ? q.position : undefined);
      const studentDrawingPosition = validateDrawingPosition(rawDrawingPos);

      const rawSubQuestions = Array.isArray(q.subQuestions)
        ? q.subQuestions.map((sq: any) => {
            if (sq && typeof sq === 'object' && !sq.studentDrawingPosition && studentDrawingPosition) {
              sq.studentDrawingPosition = studentDrawingPosition;
            }
            return recursiveParse(sq, pageScale);
          }).filter(Boolean)
        : undefined;

      // Flatten any 2-level nested subQuestions once at the exit boundary using mergeSubPartLabels,
      // preserving parent intro nodes that carry text, studentWorkLines, or hasStudentDrawing.
      let subQuestions: any[] | undefined;
      if (rawSubQuestions && rawSubQuestions.length > 0) {
        const flattened: any[] = [];
        for (const sq of rawSubQuestions) {
          if (Array.isArray(sq.subQuestions) && sq.subQuestions.length > 0) {
            const hasParentContent =
              Boolean(String(sq.text ?? '').trim()) ||
              (Array.isArray(sq.studentWorkLines) && sq.studentWorkLines.length > 0) ||
              sq.hasStudentDrawing === true;
            if (hasParentContent) {
              flattened.push({ ...sq, subQuestions: undefined });
            }
            const parentPart = String(sq.part || '');
            for (const child of sq.subQuestions) {
              if (!child) continue;
              const mergedPart = mergeSubPartLabels(parentPart, String(child.part || ''));
              flattened.push({
                ...child,
                part: mergedPart,
                pageIndex: child.pageIndex !== undefined ? child.pageIndex : sq.pageIndex,
                studentDrawingPosition: child.studentDrawingPosition || sq.studentDrawingPosition,
                subQuestions: undefined
              });
            }
          } else {
            flattened.push(sq);
          }
        }
        subQuestions = flattened;
      }

      // 2. Build Object with flattened subQuestions
      const rawMaxMarks = Number(q.marks ?? q.maxMarks ?? q.m);
      const parsedMarks = Number.isInteger(rawMaxMarks) && rawMaxMarks >= 1 && rawMaxMarks <= 200
        ? rawMaxMarks
        : undefined;
      return {
        questionNumber: q.questionNumber !== undefined ? (q.questionNumber || null) : undefined,
        part: q.part,
        text: q.text !== undefined ? (q.text || null) : undefined,
        ...(parsedMarks !== undefined ? { marks: parsedMarks } : {}),
        studentWorkLines: workLines,
        hasStudentDrawing: q.hasStudentDrawing === true,
        studentDrawingPosition,
        confidence: q.confidence || defaultConfidence,
        pageIndex: q.pageIndex,
        subQuestions
      };
    };

    const parsedQuestions: any[] = [];
    for (const pageQs of pageGroups) {
      const pageScale = this.detectPageAxisScale(pageQs);
      for (const q of pageQs) {
        const parsedQ = recursiveParse(q, pageScale);
        if (parsedQ) parsedQuestions.push(parsedQ);
      }
    }
    return parsedQuestions;
  }

  private static async parseGeminiResponse(cleanContent: string, result: any, modelType: string): Promise<ClassificationResult> {
    // Debug logging will be moved to after step completion

    // Use parseJsonWithSanitization which handles errors and logging internally
    const parsed = this.parseJsonWithSanitization(cleanContent, false);

    // Get dynamic API name based on model
    const { getModelConfig } = await import('../../config/aiModels.js');
    const modelConfig = getModelConfig(modelType as ModelType);
    const modelName = modelConfig.apiEndpoint.split('/').pop()?.replace(':generateContent', '') || modelType;
    const apiUsed = `Google ${modelName} (Service Account)`;

    // Debug: Log raw AI response structure
    if (parsed.questions && Array.isArray(parsed.questions)) {
      console.log(`🔍 [CLASSIFICATION RAW] AI returned ${parsed.questions.length} question(s) with structure:`,
        parsed.questions.map((q: any) => ({
          questionNumber: q.questionNumber,
          hasText: !!q.text,
          hasSubQuestions: !!(q.subQuestions && q.subQuestions.length > 0),
          subQuestionsCount: q.subQuestions?.length || 0
        }))
      );
    }

    // Use shared parsing function
    const questions = this.parseQuestionsFromResponse(parsed);

    return {
      category: parsed.category || (parsed.isQuestionOnly ? "questionOnly" : "questionAnswer"),
      reasoning: parsed.reasoning,
      apiUsed,
      questions: questions,
      usageTokens: result.usageMetadata?.totalTokenCount || 0,
      llmInputTokens: result.usageMetadata?.promptTokenCount || 0,
      llmOutputTokens: result.usageMetadata?.candidatesTokenCount || 0
    };
  }

}
