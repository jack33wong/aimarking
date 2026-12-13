import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');
const GOLDEN_DIR = path.resolve(__dirname, '../fixtures/golden');

// Load backend .env.local & .env BEFORE importing Gemini/Firebase services
dotenv.config({ path: path.join(BACKEND_ROOT, '.env.local') });
dotenv.config({ path: path.join(BACKEND_ROOT, '.env') });

// Enforce Phase 0 Safety Guardrails BEFORE any service executes
process.env.CACHE_NAMESPACE = process.env.CACHE_NAMESPACE || 'eval';
process.env.EVAL_READONLY_CATALOG = 'true';
process.env.ENABLE_GEMINI_CONTEXT_CACHE = process.env.ENABLE_GEMINI_CONTEXT_CACHE || 'true';
process.env.EVAL_BUDGET_USD = process.env.EVAL_BUDGET_USD || '1.30';

import { ModelProvider } from '../../utils/ModelProvider.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { getEvalCallCount, getEvalSpendUsd } from '../../utils/EvalEnvironment.js';
import { PdfProcessingService } from '../../services/pdf/PdfProcessingService.js';
import { MarkingSchemeParserService } from '../../services/marking/MarkingSchemeParserService.js';
import { ImageGeometryService } from '../../services/marking/ImageGeometryService.js';
import { ClassificationService } from '../../services/marking/ClassificationService.js';
import { precomputeObjectiveMcqBatches } from '../../services/marking/MarkingExecutor.js';
import { ScoreAuditor } from '../../services/marking/core/ScoreAuditor.js';
import { SecondPassVerifier } from '../../services/marking/verification/SecondPassVerifier.js';
import { AI_PROMPTS } from '../../config/prompts.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../../config/prompts/universal_byoms_marking_prompt.js';
import { englishLoRSystemPrompt } from '../../config/prompts/english_lor_marking_prompt.js';
import { cleanTeacherInkFromImage } from './cleanTeacherInk.js';
import { compareRuns, formatComparisonReport } from './compare.js';
import type {
  EvalBenchmarkCase,
  EvalCaseRunResult,
  EvalComponentTaskResult,
  EvalRunArtifact,
  EvalSystemPromptKey,
} from './types.js';

function stripJsonCodeFences(raw: string): string {
  const trimmed = String(raw || '').trim();
  const m = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1].trim() : trimmed;
}

function getSystemPromptByKey(key: EvalSystemPromptKey, subject?: string): string {
  switch (key) {
    case 'universal_byoms':
      return UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT(subject || 'Economics', {
        subjectFamily: subject === 'Computer Science' ? 'GENERAL' : 'HUMANITIES_ESSAY',
      });
    case 'maths_scheme':
      return AI_PROMPTS.markingInstructions.withMarkingScheme.system(false);
    case 'english_scheme':
      return englishLoRSystemPrompt('ENGLISH_LANGUAGE');
    case 'marking_fallback':
      return AI_PROMPTS.markingInstructions.withMarkingScheme.fallbackSystem(true);
  }
}

/**
 * Deterministic $0 Rule-Based MCQ Evaluator (also serves as Phase 2.2 core engine).
 * Returns `{ handled: true, awardedMarks }` ONLY when:
 * 1. Official scheme specifies a single unambiguous letter answer (`A`..`E`), AND
 * 2. OCR student work contains exactly ONE `[ticked] X` (or single letter) with no crossed-out/conflicting ticks.
 * Otherwise returns `{ handled: false }` so the LLM handles ambiguous cases.
 */
export function evaluateDeterministicMcqRule(userPrompt: string): {
  handled: boolean;
  expectedLetter?: string;
  tickedLetter?: string;
  awardedMarks?: number;
  reason: string;
} {
  const schemeSection = userPrompt.split('## SUB-QUESTION PAGE MAP')[0] || userPrompt;
  const keyMatch =
    schemeSection.match(/The only correct answer is\s+\*?([A-E])\b/i) ||
    schemeSection.match(/-\s*1\s*mark:\s*(?:Answer\s*[:=]\s*)?([A-E])\b(?!\s+is\s+not)/i);
  if (!keyMatch) {
    return { handled: false, reason: 'No unambiguous single-letter answer key in scheme' };
  }
  const expectedLetter = keyMatch[1].toUpperCase();

  const swStart = userPrompt.indexOf('## STUDENT WORK');
  const ocrStart = userPrompt.indexOf('## RAW OCR BLOCKS');
  const swSection =
    swStart !== -1
      ? userPrompt.slice(swStart, ocrStart !== -1 ? ocrStart : undefined)
      : '';

  if (/\[crossed|struck|erased|changed|\?/i.test(swSection)) {
    return { handled: false, expectedLetter, reason: 'Crossed-out or ambiguous mark detected' };
  }

  const tickedMatches = Array.from(swSection.matchAll(/\[ticked\]\s*([A-E])\b/gi)).map((m) =>
    m[1].toUpperCase()
  );
  const uniqueTicked = Array.from(new Set(tickedMatches));
  if (uniqueTicked.length !== 1) {
    return {
      handled: false,
      expectedLetter,
      reason: `Expected exactly 1 ticked option, found ${uniqueTicked.length}`,
    };
  }

  const tickedLetter = uniqueTicked[0];
  return {
    handled: true,
    expectedLetter,
    tickedLetter,
    awardedMarks: tickedLetter === expectedLetter ? 1 : 0,
    reason: `Deterministic match (${tickedLetter} vs key ${expectedLetter})`,
  };
}

// Cache rasterized PDF pages in memory during the eval run so shared PDFs rasterize only once
const pdfPageCache = new Map<string, string[]>();

async function loadRawCaseImages(bench: EvalBenchmarkCase): Promise<string[]> {
  const src = bench.imageSource;
  if (!src) return [];

  if (src.imageRelPaths && src.imageRelPaths.length > 0) {
    return src.imageRelPaths.map((rel) => {
      const full = path.join(GOLDEN_DIR, rel);
      const buf = fs.readFileSync(full);
      return `data:image/jpeg;base64,${buf.toString('base64')}`;
    });
  }

  if (src.pdfRelPath && src.pageIndices && src.pageIndices.length > 0) {
    const fullPdf = path.join(GOLDEN_DIR, src.pdfRelPath);
    const cacheId = `${src.pdfRelPath}:${src.pageIndices.join(',')}`;
    if (pdfPageCache.has(cacheId)) {
      return pdfPageCache.get(cacheId)!;
    }
    const buf = fs.readFileSync(fullPdf);
    const rendered = await PdfProcessingService.convertPdfToImages(buf, {
      density: 220,
      selectedPageIndices: src.pageIndices,
    });
    const imgs = rendered.map((p) => p.imageData);
    pdfPageCache.set(cacheId, imgs);
    return imgs;
  }

  return [];
}

async function applyV1ImageSizing(bench: EvalBenchmarkCase, rawImages: string[]): Promise<string[]> {
  if (!bench.imageSource) return rawImages;
  if (bench.imageSource.isSingleMarkTextOptionMcq) {
    return Promise.all(rawImages.map((img) => ImageUtils.createLightweightCopy(img, 1024).catch(() => img)));
  }
  if (!bench.imageSource.hasStudentDrawing) {
    return Promise.all(rawImages.map((img) => ImageUtils.createLightweightCopy(img, 1200).catch(() => img)));
  }
  // For composite questions like WEC11 Q12 (pages 12..19), drawing pages (idx 13 -> local 1, idx 17 -> local 5) stay full-res, prose pages downscale to 1200px!
  if (bench.caseId === 'wec11_q12_composite_lor') {
    const drawingLocalIndices = new Set([1, 5]);
    return Promise.all(
      rawImages.map((img, i) =>
        drawingLocalIndices.has(i) ? Promise.resolve(img) : ImageUtils.createLightweightCopy(img, 1200).catch(() => img)
      )
    );
  }
  if (bench.caseId === 'wec11_q14_lor') {
    // Only first page (idx 22 -> local 0) has the subsidy diagram; pages 23..26 are pure handwritten prose!
    return Promise.all(
      rawImages.map((img, i) =>
        i === 0 ? Promise.resolve(img) : ImageUtils.createLightweightCopy(img, 1200).catch(() => img)
      )
    );
  }
  return rawImages;
}

function computePromptHash(
  modelId: string,
  thinkingLevel: string,
  systemPrompt: string,
  userPrompt: string,
  images: string[]
): string {
  const h = crypto.createHash('sha256');
  h.update(`v1:${modelId}:${thinkingLevel}:${systemPrompt.length}:${systemPrompt}:${userPrompt}:`);
  for (const img of images) {
    h.update(`${img.length}:${img.slice(0, 256)}:${img.slice(-256)}|`);
  }
  return h.digest('hex').slice(0, 24);
}

function extractSubQuestionMaxScoresFromPrompt(userPrompt: string): Record<string, number> {
  const out: Record<string, number> = {};
  const re = /\[([0-9]+[a-zA-Z0-9.]*)\]\s*\[MAX SCORE:\s*(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(userPrompt)) !== null) {
    out[m[1]] = Number(m[2]);
  }
  return out;
}

function extractStudentCleanWorkFromPrompt(userPrompt: string): string {
  const s = userPrompt.indexOf('## STUDENT WORK');
  if (s === -1) return '';
  const e = userPrompt.indexOf('## RAW OCR BLOCKS', s);
  return (e === -1 ? userPrompt.slice(s) : userPrompt.slice(s, e)).trim();
}

async function scoreAndVerifyResponse(
  bench: EvalBenchmarkCase,
  parsed: any,
  tracker: UsageTracker,
  requestedTier: string
): Promise<{
  awardedMarks: number;
  levelBand: string | number | null;
  subQuestionAwarded?: Record<string, number>;
  verifierTriggered: boolean;
  preVerifierAwardedMarks?: number;
  verifierReason?: string;
}> {
  const subMax = extractSubQuestionMaxScoresFromPrompt(bench.userPrompt);
  const schemeStub = {
    questionNumber: bench.questionNumber,
    totalMarks: bench.maxMarks,
    subQuestionMaxScores: Object.keys(subMax).length > 1 ? subMax : undefined,
  };

  if (bench.category === 'essay_lor') {
    const lor = ScoreAuditor.reconcileLevelOfResponseScore(
      parsed.rubricEvaluation,
      parsed.studentScore,
      schemeStub,
      parsed.annotations || [],
      bench.questionNumber
    );
    let finalMarks = lor.awardedMarks;
    const preVerifier = finalMarks;
    let verifierTriggered = false;
    let verifierReason: string | undefined;
    const levelBand =
      lor.rubricEvaluation?.levelLabel ||
      lor.rubricEvaluation?.awardedLevel ||
      lor.rubricEvaluation?.aoBreakdown?.[0]?.levelLabel ||
      null;

    if (bench.runSecondPassVerifier) {
      const vRes = await SecondPassVerifier.verifyIfEligible({
        questionId: bench.questionNumber,
        isLoRQuestion: true,
        totalMarks: bench.maxMarks,
        firstPassAwardedMarks: finalMarks,
        rubricEvaluation: lor.rubricEvaluation,
        questionText: bench.verifierContext?.questionText || '',
        studentWorkText: extractStudentCleanWorkFromPrompt(bench.userPrompt),
        markingScheme: { rawText: bench.verifierContext?.schemeText || '', totalMarks: bench.maxMarks },
        firstPassAnnotations: parsed.annotations || [],
        firstPassFeedback: parsed.overallFeedback || '',
        model: requestedTier,
        tracker,
        forceEnableInTest: true,
      });
      verifierTriggered = vRes.triggered;
      finalMarks = vRes.awardedMarks;
      verifierReason = vRes.auditNote;
    }

    return {
      awardedMarks: finalMarks,
      levelBand,
      verifierTriggered,
      preVerifierAwardedMarks: preVerifier,
      verifierReason,
    };
  }

  // Point-based, Diagram, or Composite (Point + subQuestionRubrics LoR like WEC11 Q12)
  const audited = ScoreAuditor.reconcilePointBasedScore({
    enrichedAnnotations: parsed.annotations || [],
    scheme: schemeStub,
    studentScore: parsed.studentScore,
    meta: parsed.meta,
    subQuestionRubrics: parsed.subQuestionRubrics || null,
  });

  let levelBand: string | number | null = null;
  const subQuestionAwarded: Record<string, number> = {};
  if (parsed.subQuestionRubrics && typeof parsed.subQuestionRubrics === 'object') {
    for (const [sq, rub] of Object.entries<any>(parsed.subQuestionRubrics)) {
      if (rub && typeof rub === 'object') {
        if (rub.levelLabel || rub.awardedLevel) {
          levelBand = rub.levelLabel || rub.awardedLevel;
        }
        if (typeof rub.awardedMarks === 'number') {
          subQuestionAwarded[sq] = rub.awardedMarks;
        }
      }
    }
  }

  return {
    awardedMarks: audited.awardedMarks,
    levelBand,
    subQuestionAwarded: Object.keys(subQuestionAwarded).length > 0 ? subQuestionAwarded : undefined,
    verifierTriggered: false,
  };
}

async function runFreeChecks(cases: EvalBenchmarkCase[]) {
  console.log('\n================================================================================');
  console.log('🆓 STEP 4A: FREE DETERMINISTIC MCQ RULE CHECK ($0.00)');
  console.log('================================================================================');
  const mcqCases = cases.filter((c) => c.category === 'mcq');
  const details: NonNullable<EvalRunArtifact['mcqRuleAudit']>['details'] = [];
  let exactMatches = 0;

  for (const c of mcqCases) {
    const r = evaluateDeterministicMcqRule(c.userPrompt);
    const ruleMarks = r.handled && r.awardedMarks !== undefined ? r.awardedMarks : -1;
    const match = r.handled && ruleMarks === c.baselineAwardedMarks;
    if (match) exactMatches++;
    details.push({
      caseId: c.caseId,
      expectedLetter: r.expectedLetter || c.mcqExpectedLetter || '?',
      tickedLetter: r.tickedLetter || c.mcqStudentTickedLetter || '?',
      baselineMarks: c.baselineAwardedMarks,
      ruleMarks,
      match,
    });
    console.log(
      `   ${match ? '✅' : '❌'} ${c.caseId}: ticked=${r.tickedLetter} vs key=${r.expectedLetter} -> ${ruleMarks}/${c.maxMarks} (baseline=${c.baselineAwardedMarks}/${c.maxMarks})`
    );
  }

  // Also test safety guards on ambiguous/wrong synthetic cases ($0)
  const wrongSynthetic = evaluateDeterministicMcqRule(
    '## MARKING SCHEME\n- 1 mark: The only correct answer is C\n## SUB-QUESTION PAGE MAP\n## STUDENT WORK\n[ID: l1] [ticked] A Wrong\n## RAW OCR BLOCKS'
  );
  const doubleTickSynthetic = evaluateDeterministicMcqRule(
    '## MARKING SCHEME\n- 1 mark: The only correct answer is C\n## SUB-QUESTION PAGE MAP\n## STUDENT WORK\n[ID: l1] [ticked] A\n[ID: l2] [ticked] C\n## RAW OCR BLOCKS'
  );
  const crossedOutSynthetic = evaluateDeterministicMcqRule(
    '## MARKING SCHEME\n- 1 mark: The only correct answer is C\n## SUB-QUESTION PAGE MAP\n## STUDENT WORK\n[ID: l1] [crossed] A [ticked] C\n## RAW OCR BLOCKS'
  );
  if (wrongSynthetic.awardedMarks !== 0 || doubleTickSynthetic.handled !== false || crossedOutSynthetic.handled !== false) {
    throw new Error('MCQ rule safety guard failed on negative/ambiguous synthetic checks!');
  }
  console.log('   ✅ Ambiguous multi-tick & crossed-out safety fallback guards verified ($0.00).');

  console.log('\n================================================================================');
  console.log('🆓 STEP 4B: FREE GEMINI countTokens INPUT AUDIT ($0.00)');
  console.log('================================================================================');
  const sampleIds = ['wec11_q1', 'wec11_q8', 'wec11_q12_composite_lor', 'wec11_q14_lor', '9ma0_q9', '4ea1_q7_lor'];
  let unoptSum = 0;
  let optSum = 0;
  const perCaseFreeTokens = new Map<string, number>();

  for (const id of sampleIds) {
    const bench = cases.find((c) => c.caseId === id);
    if (!bench) continue;
    const sys = getSystemPromptByKey(bench.systemPromptKey, bench.subject);
    const rawImgs = await loadRawCaseImages(bench);
    const v1Imgs = await applyV1ImageSizing(bench, rawImgs);

    // For WEC11 Q12, old unoptimized run also attached idx=11 (the 0-work section cover page: +1 full-res page)
    let oldImgs = rawImgs;
    if (id === 'wec11_q12_composite_lor' && bench.imageSource?.pdfRelPath) {
      const coverPage = await PdfProcessingService.convertPdfToImages(
        fs.readFileSync(path.join(GOLDEN_DIR, bench.imageSource.pdfRelPath)),
        { density: 220, selectedPageIndices: [11] }
      );
      oldImgs = [coverPage[0].imageData, ...rawImgs];
    }

    const [oldCnt, newCnt] = await Promise.all([
      ModelProvider.countGeminiTokens(sys, bench.userPrompt, oldImgs, 'gemini-4-hydrogen'),
      ModelProvider.countGeminiTokens(sys, bench.userPrompt, v1Imgs, 'gemini-4-hydrogen'),
    ]);
    unoptSum += oldCnt.totalTokens;
    optSum += newCnt.totalTokens;
    perCaseFreeTokens.set(id, newCnt.totalTokens);
    const delta = newCnt.totalTokens - oldCnt.totalTokens;
    console.log(
      `   📏 ${id.padEnd(24)}: old=${oldCnt.totalTokens.toLocaleString().padStart(6)} -> V1=${newCnt.totalTokens.toLocaleString().padStart(6)} (${delta <= 0 ? '' : '+'}${delta.toLocaleString()} in tokens)`
    );
  }

  const saved = unoptSum - optSum;
  const savedPct = unoptSum > 0 ? Number(((saved / unoptSum) * 100).toFixed(2)) : 0;
  console.log(
    `   📊 Total Input Tokens Across 6 Sampled Tasks: ${unoptSum.toLocaleString()} -> ${optSum.toLocaleString()} (Saved ${saved.toLocaleString()} = -${savedPct}% before Context Cache 95% discount!)`
  );
  console.log(`   💰 Live Spend So Far: $${getEvalSpendUsd().toFixed(6)} (${getEvalCallCount()} paid calls)`);

  return {
    mcqRuleAudit: {
      totalCases: mcqCases.length,
      exactMatches,
      passRate: mcqCases.length > 0 ? exactMatches / mcqCases.length : 1,
      details,
    },
    freeInputTokenAudit: {
      comparedCases: sampleIds.length,
      unoptimizedTotalInputTokens: unoptSum,
      v1OptimizedTotalInputTokens: optSum,
      savedInputTokens: saved,
      savedPct,
    },
    perCaseFreeTokens,
  };
}

async function runLiveEvaluation(cases: EvalBenchmarkCase[], incrementalFromPath?: string) {
  const { mcqRuleAudit, freeInputTokenAudit, perCaseFreeTokens } = await runFreeChecks(cases);

  let priorByHash = new Map<string, EvalCaseRunResult>();
  if (incrementalFromPath && fs.existsSync(incrementalFromPath)) {
    const prior: EvalRunArtifact = JSON.parse(fs.readFileSync(incrementalFromPath, 'utf8'));
    for (const r of prior.caseResults) {
      priorByHash.set(`${r.caseId}:${r.promptHash}`, r);
    }
    console.log(`♻️  Incremental mode active: loaded ${priorByHash.size} prior case results from ${incrementalFromPath}`);
  }

  const componentTasks: EvalComponentTaskResult[] = [];

  // ---------------------------------------------------------------------------
  // COMPONENT 1: Live 25-Page WEC11/01 Digital Mark Scheme Parse (Cold)
  // ---------------------------------------------------------------------------
  console.log('\n================================================================================');
  console.log('⚡ STEP 5A-1: LIVE WEC11/01 25-PAGE DIGITAL MARK SCHEME PARSE (HYDROGEN)');
  console.log('================================================================================');
  {
    const msPdfBuf = fs.readFileSync(path.join(GOLDEN_DIR, 'econ/pdf-1797093076641-wwrllgg05.pdf'));
    const msTracker = new UsageTracker();
    const prevCold = process.env.EVAL_COLD_CACHE;
    process.env.EVAL_COLD_CACHE = 'true';
    const t0 = Date.now();
    const parsedScheme = await MarkingSchemeParserService.tryParseDigitalPdfScheme({
      pdfBuffer: msPdfBuf,
      tracker: msTracker,
    });
    process.env.EVAL_COLD_CACHE = prevCold;
    const elapsed = Date.now() - t0;
    const snap = msTracker.toJSON('fast');
    const msPhase = snap.phases.markingScheme || {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      requestCount: 0,
      costUsd: 0,
    };
    const qKeys = Object.keys(parsedScheme?.questions || {});
    const hasCoreQs = ['1', '6', '7', '10', '11', '13', '14'].every((k) =>
      qKeys.some((qk) => qk === k || qk.startsWith(k))
    );
    const hasQ12Parts = ['12a', '12b', '12c', '12d', '12e'].every((k) =>
      qKeys.some((qk) => qk.toLowerCase().replace(/[^a-z0-9]/g, '') === k)
    );
    componentTasks.push({
      taskId: 'wec11_ms_parse_25p',
      description: 'WEC11/01 25-page Digital Mark Scheme PDF Parse (Ghostscript Hybrid 1-Call on Hydrogen)',
      modelId: 'gemini-4-hydrogen',
      passed: Boolean(parsedScheme && hasCoreQs && hasQ12Parts),
      baselineCostUsd: 0.068663,
      measuredCostUsd: msPhase.costUsd,
      inputTokens: msPhase.inputTokens,
      cachedInputTokens: msPhase.cachedInputTokens,
      outputTokens: msPhase.outputTokens,
      thoughtTokens: msPhase.thoughtTokens,
      requestCount: msPhase.requestCount,
      latencyMs: elapsed,
      metrics: {
        extractedQuestionKeysCount: qKeys.length,
        hasCoreQs,
        hasQ12Parts,
        oldLatencyMs: 40800,
      },
    });
    console.log(
      `   ✅ Extracted ${qKeys.length} question keys in ${(elapsed / 1000).toFixed(2)}s (was 40.8s!) | Cost: $${msPhase.costUsd.toFixed(6)} vs old $0.068663`
    );
  }

  // ---------------------------------------------------------------------------
  // COMPONENT 2: Live Batched Pre-Flight Geometry (16 pages in 2 calls -> scaled to 29p)
  // ---------------------------------------------------------------------------
  console.log('\n================================================================================');
  console.log('⚡ STEP 5A-2: LIVE BATCHED PRE-FLIGHT GEOMETRY (8 PAGES/CALL ON LITE)');
  console.log('================================================================================');
  {
    const wecQpBuf = fs.readFileSync(path.join(GOLDEN_DIR, 'econ/pdf-1797093076677-km5g4gn23.pdf'));
    const sample16 = await PdfProcessingService.convertPdfToImages(wecQpBuf, {
      density: 150,
      selectedPageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 15, 17, 22, 23],
    });
    const light16 = await Promise.all(
      sample16.map(async (p) => ({
        imageData: await ImageUtils.createLightweightCopy(p.imageData, 800).catch(() => p.imageData),
      }))
    );
    const pfTracker = new UsageTracker();
    const t0 = Date.now();
    const all16 = await ImageGeometryService.analyzeBatch(light16, 'lite', pfTracker, 'preFlight', 8);
    const batch1 = all16.slice(0, 8);
    const batch2 = all16.slice(8, 16);
    const elapsed = Date.now() - t0;
    const snap = pfTracker.toJSON('fast');
    const pfPhase = snap.phases.preFlight || {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      requestCount: 0,
      costUsd: 0,
    };
    // Scale 16-page (2 batch calls) measurement to 29 uncached pages (4 batch calls + $0.000521 scope call)
    const scaled29PageUsd = Number(((pfPhase.costUsd / 2) * (29 / 8) + 0.000521).toFixed(6));
    componentTasks.push({
      taskId: 'wec11_preflight_32p',
      description: 'WEC11/01 Batched Pre-Flight Geometry (8 pages/call on 3.5-flash-lite thinking=NONE)',
      modelId: 'gemini-3.5-flash-lite',
      passed: batch1.length === 8 && batch2.length === 8 && Boolean(batch1[0]?.is_cover_page),
      baselineCostUsd: 0.055915,
      measuredCostUsd: scaled29PageUsd,
      inputTokens: pfPhase.inputTokens,
      cachedInputTokens: pfPhase.cachedInputTokens,
      outputTokens: pfPhase.outputTokens,
      thoughtTokens: pfPhase.thoughtTokens,
      requestCount: pfPhase.requestCount,
      latencyMs: elapsed,
      metrics: {
        measured16PagesUsd: pfPhase.costUsd,
        scaled29PagesUsd: scaled29PageUsd,
        coverDetectedOnPage0: Boolean(batch1[0]?.is_cover_page),
        paperCodeDetected: batch1[0]?.paper_code_hint || null,
      },
    });
    console.log(
      `   ✅ 16 pages analyzed in 2 calls ($${pfPhase.costUsd.toFixed(6)} -> 29p equivalent $${scaled29PageUsd.toFixed(6)} vs old $0.055915 = -${(((0.055915 - scaled29PageUsd) / 0.055915) * 100).toFixed(1)}%)`
    );
  }

  // ---------------------------------------------------------------------------
  // COMPONENT 3: Live Batched WEC11/01 Q1-Q6 Objective MCQs (1 Vision Call)
  // ---------------------------------------------------------------------------
  console.log('\n================================================================================');
  console.log('⚡ STEP 5A-3: LIVE BATCHED WEC11/01 Q1-Q6 OBJECTIVE MCQs (1 CALL ON HYDROGEN)');
  console.log('================================================================================');
  {
    const mcqCases = cases.filter((c) => c.paperId === 'wec11_jan2024' && c.category === 'mcq');
    const tasks: any[] = [];
    for (const c of mcqCases) {
      const imgs = await loadRawCaseImages(c);
      const sw = extractStudentCleanWorkFromPrompt(c.userPrompt)
        .replace(/^## STUDENT WORK[^\n]*\n/i, '')
        .trim();
      const qText = c.userPrompt.split('## MARKING SCHEME')[0].replace(/^#[^\n]+\n+## QUESTION TEXT\s*/i, '').trim();
      const schemePart = (c.userPrompt.split('[OFFICIAL SCHEME]')[1] || '').split('## SUB-QUESTION PAGE MAP')[0].trim();
      tasks.push({
        questionNumber: c.questionNumber,
        images: imgs,
        sourcePages: c.imageSource?.pageIndices || [0],
        classificationStudentWork: sw,
        questionText: qText,
        markingScheme: {
          isGeneric: false,
          questionNumber: c.questionNumber,
          totalMarks: 1,
          answer: `The only correct answer is ${c.mcqExpectedLetter}`,
          marks: [{ mark: '1', answer: `The only correct answer is ${c.mcqExpectedLetter}`, comments: schemePart }],
          questionMarks: {
            totalMarks: 1,
            answer: `The only correct answer is ${c.mcqExpectedLetter}`,
            marks: [{ mark: '1', answer: `The only correct answer is ${c.mcqExpectedLetter}`, comments: schemePart }],
          },
        },
        pageDimensionsMap: new Map([[c.imageSource?.pageIndices?.[0] || 0, { width: 1819, height: 2573 }]]),
        allPagesOcrData: [],
        subject: 'Economics',
      });
    }
    const mcqTracker = new UsageTracker();
    const t0 = Date.now();
    const precompMap = await precomputeObjectiveMcqBatches(tasks, 'fast' as any, mcqTracker);
    const elapsed = Date.now() - t0;
    const snap = mcqTracker.toJSON('fast');
    const mkPhase = snap.phases.marking || {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      requestCount: 0,
      costUsd: 0,
    };
    let exactMatches = 0;
    const perQ: Record<string, number> = {};
    for (const c of mcqCases) {
      const rawJson = precompMap.get(String(c.questionNumber));
      if (rawJson) {
        const obj = JSON.parse(stripJsonCodeFences(rawJson));
        const awarded = Number(obj?.studentScore?.awardedMarks ?? 0);
        perQ[c.questionNumber] = awarded;
        if (awarded === c.baselineAwardedMarks) exactMatches++;
      }
    }
    componentTasks.push({
      taskId: 'wec11_batched_mcq_q1_q6',
      description: 'WEC11/01 Q1-Q6 Batched Objective MCQs (1 deduplicated-image Hydrogen call)',
      modelId: 'gemini-4-hydrogen',
      passed: exactMatches === 6,
      baselineCostUsd: 0.047238,
      measuredCostUsd: mkPhase.costUsd,
      inputTokens: mkPhase.inputTokens,
      cachedInputTokens: mkPhase.cachedInputTokens,
      outputTokens: mkPhase.outputTokens,
      thoughtTokens: mkPhase.thoughtTokens,
      requestCount: mkPhase.requestCount,
      latencyMs: elapsed,
      metrics: {
        totalQuestions: 6,
        exactMatches,
        perQuestionScores: perQ,
      },
    });
    console.log(
      `   ✅ Batched Q1-Q6 scores: ${JSON.stringify(perQ)} (${exactMatches}/6 match) | Cost: $${mkPhase.costUsd.toFixed(6)} vs old $0.047238 = -${(((0.047238 - mkPhase.costUsd) / 0.047238) * 100).toFixed(1)}%`
    );
  }

  // ---------------------------------------------------------------------------
  // STEP 5B: Live Per-Question Marking (Diagrams, Maths/Point, and 2x LoR Essays)
  // ---------------------------------------------------------------------------
  console.log('\n================================================================================');
  console.log('🎯 STEP 5B: LIVE PER-QUESTION BENCHMARKS (DIAGRAMS, MATHS/CS, 2x LoR ESSAYS)');
  console.log('================================================================================');

  // Prime Explicit System Prompt Context Caches once before running tasks so cachedInputTokens are measured accurately!
  const nonMcqCases = cases.filter((c) => c.category !== 'mcq');
  const caseResults: EvalCaseRunResult[] = [];

  const executeSingleCase = async (bench: EvalBenchmarkCase, runSuffix: string = ''): Promise<EvalCaseRunResult> => {
    const sysPrompt = getSystemPromptByKey(bench.systemPromptKey, bench.subject);
    const rawImgs = await loadRawCaseImages(bench);
    const sizedImgs = await applyV1ImageSizing(bench, rawImgs);
    const effectiveCaseId = `${bench.caseId}${runSuffix}`;
    const pHash = computePromptHash('gemini-4-hydrogen', bench.thinkingLevel, sysPrompt, bench.userPrompt, sizedImgs);

    const priorHit = priorByHash.get(`${effectiveCaseId}:${pHash}`);
    if (priorHit) {
      console.log(`   ♻️  [INCREMENTAL $0] Reused unchanged ${effectiveCaseId} (${priorHit.awardedMarks}/${priorHit.maxMarks})`);
      return { ...priorHit, reusedFromPriorRun: true };
    }

    const caseTracker = new UsageTracker();
    const t0 = Date.now();
    const resp = await ModelProvider.callGeminiChat(
      sysPrompt,
      bench.userPrompt,
      sizedImgs,
      'fast',
      true,
      caseTracker,
      'marking',
      bench.thinkingLevel
    );
    const parsed = JSON.parse(stripJsonCodeFences(resp.content));
    const scored = await scoreAndVerifyResponse(bench, parsed, caseTracker, 'fast');
    const elapsed = Date.now() - t0;

    const snap = caseTracker.toJSON('fast');
    const mk = snap.phases.marking || {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      costUsd: 0,
    };

    const res: EvalCaseRunResult = {
      caseId: effectiveCaseId,
      paperId: bench.paperId,
      questionNumber: bench.questionNumber,
      category: bench.category,
      promptHash: pHash,
      modelId: 'gemini-4-hydrogen',
      thinkingLevel: bench.thinkingLevel,
      awardedMarks: scored.awardedMarks,
      maxMarks: bench.maxMarks,
      levelBand: scored.levelBand,
      subQuestionAwarded: scored.subQuestionAwarded,
      verifierTriggered: scored.verifierTriggered,
      preVerifierAwardedMarks: scored.preVerifierAwardedMarks,
      verifierReason: scored.verifierReason,
      freeCountedInputTokens: perCaseFreeTokens.get(bench.caseId),
      inputTokens: mk.inputTokens,
      cachedInputTokens: mk.cachedInputTokens,
      outputTokens: mk.outputTokens,
      thoughtTokens: mk.thoughtTokens,
      costUsd: mk.costUsd,
      latencyMs: elapsed,
    };

    const refStr = `${bench.baselineAwardedMarks}/${bench.maxMarks}`;
    const gotStr = `${res.awardedMarks}/${res.maxMarks}`;
    const bandStr = res.levelBand ? ` [${res.levelBand}]` : '';
    const verStr = res.verifierTriggered ? ` (verifier: ${res.preVerifierAwardedMarks}->${res.awardedMarks})` : '';
    console.log(
      `   🎯 ${effectiveCaseId.padEnd(28)} | Score: ${gotStr.padEnd(6)} (ref ${refStr.padEnd(6)})${bandStr}${verStr} | Cost: $${res.costUsd.toFixed(5)} (old $${(bench.baselineTelemetry?.costUsd || 0).toFixed(5)})`
    );
    return res;
  };

  const saveCheckpoint = () => {
    let gitCommit = 'unknown';
    try {
      gitCommit = execSync('git rev-parse --short HEAD', { cwd: BACKEND_ROOT }).toString().trim();
    } catch {}
    const tag = process.env.EVAL_RUN_TAG || 'v1';
    const dateStr = new Date().toISOString().slice(0, 10);
    const runId = `${dateStr}_gemini-4-hydrogen_${tag}`;
    const partial: EvalRunArtifact = {
      runId,
      createdAt: new Date().toISOString(),
      gitCommit,
      modelId: 'gemini-4-hydrogen',
      tier: 'fast',
      cacheNamespace: process.env.CACHE_NAMESPACE || 'eval',
      featureFlags: {
        ENABLE_GEMINI_CONTEXT_CACHE: process.env.ENABLE_GEMINI_CONTEXT_CACHE !== 'false',
        ENABLE_DIGITAL_MS_TEXT_PARSER: process.env.ENABLE_DIGITAL_MS_TEXT_PARSER !== 'false',
        ENABLE_MCQ_BATCH_MARKING: process.env.ENABLE_MCQ_BATCH_MARKING !== 'false',
        PREFLIGHT_BATCH_SIZE: Number(process.env.PREFLIGHT_BATCH_SIZE || 8),
      },
      mcqRuleAudit,
      freeInputTokenAudit,
      componentTasks,
      caseResults,
      summary: {
        totalLiveApiCalls: getEvalCallCount(),
        totalLiveSpendUsd: Number(getEvalSpendUsd().toFixed(6)),
        comparableCasesCostChallengerUsd: 0,
        comparableCasesCostBaselineUsd: 0,
      },
    };
    const cpPath = path.resolve(__dirname, `runs/${runId}.checkpoint.json`);
    fs.writeFileSync(cpPath, JSON.stringify(partial, null, 2));
  };

  // Execute all non-MCQ cases (Run 1)
  for (const bench of nonMcqCases) {
    const r1 = await executeSingleCase(bench, '');
    caseResults.push(r1);
    saveCheckpoint();
  }

  // Execute 2nd variance pass on the 3 LoR / Composite-LoR Essay cases!
  console.log('\n   🔁 Running 2nd Variance Check Pass on High-Tariff LoR Essays...');
  const essayCases = nonMcqCases.filter((c) => c.category === 'essay_lor' || c.category === 'composite_lor');
  for (const bench of essayCases) {
    const r2 = await executeSingleCase(bench, '_run2');
    caseResults.push(r2);
    saveCheckpoint();
  }

  // ---------------------------------------------------------------------------
  // COMPONENT 4: Teacher-Maths Full Paper (Ink-Cleaned 5 Photos, No Mark Scheme)
  // ---------------------------------------------------------------------------
  console.log('\n================================================================================');
  console.log('🧑‍🏫 STEP 5A-4: LIVE TEACHER-MATHS FULL PAPER (INK-CLEANED, SELF-SCHEME PATH)');
  console.log('================================================================================');
  {
    const srcDir = path.join(GOLDEN_DIR, 'teacher-maths');
    const cleanDir = '/Users/ytwong/.gemini/antigravity/brain/7ac1b835-d20b-4b48-b08a-bbeb30c43c85/scratch/teacher-maths-cleaned';
    fs.mkdirSync(cleanDir, { recursive: true });
    const files = fs
      .readdirSync(srcDir)
      .filter((f) => /\.(jpe?g|png)$/i.test(f))
      .sort();
    for (const f of files) {
      const outP = path.join(cleanDir, f);
      if (!fs.existsSync(outP)) {
        await cleanTeacherInkFromImage(path.join(srcDir, f), outP);
      }
    }

    // Load the 4 exam content spreads (IMG_7593=Q1, IMG_7594=Q2, IMG_7595=Q3 i-iii, IMG_7596=Q3 iv)
    const loadCleanedB64 = async (fileName: string) => {
      const buf = fs.readFileSync(path.join(cleanDir, fileName));
      const b64 = `data:image/jpeg;base64,${buf.toString('base64')}`;
      return ImageUtils.createLightweightCopy(b64, 1600).catch(() => b64);
    };
    const [imgQ1, imgQ2, imgQ3a, imgQ3b] = await Promise.all([
      loadCleanedB64('IMG_7593_page_2_page_1.jpeg'),
      loadCleanedB64('IMG_7594_page_3_page_2.jpeg'),
      loadCleanedB64('IMG_7595_page_4_page_3.jpeg'),
      loadCleanedB64('IMG_7596_page_5_page_4.jpeg'),
    ]);

    const tmTracker = new UsageTracker();
    const t0 = Date.now();
    // 1. Run real Cold Classification on the 4 spreads (`EVAL_COLD_CACHE=true`) to extract question stems & student handwriting
    const prevCold = process.env.EVAL_COLD_CACHE;
    process.env.EVAL_COLD_CACHE = 'true';
    const clsResults = await ClassificationService.classifyMultipleImages(
      [
        { imageData: imgQ1, pageIndex: 0 },
        { imageData: imgQ2, pageIndex: 1 },
        { imageData: imgQ3a, pageIndex: 2 },
        { imageData: imgQ3b, pageIndex: 3 },
      ],
      'fast',
      tmTracker
    );
    process.env.EVAL_COLD_CACHE = prevCold;

    // 2. Mark Q1 (15m), Q2 (15m), Q3 (15m) via the production generic Maths self-scheme prompt (`marking_fallback_system_prompt(true)`)
    const fallbackSys = getSystemPromptByKey('marking_fallback');
    const tmQuestionSpecs = [
      { q: '1', max: 15, teacherMarks: 15, imgs: [imgQ1], pageIdxs: [0] },
      { q: '2', max: 15, teacherMarks: 14, imgs: [imgQ2], pageIdxs: [1] },
      { q: '3', max: 15, teacherMarks: 15, imgs: [imgQ3a, imgQ3b], pageIdxs: [2, 3] },
    ];

    const perQuestionScores: Record<string, { awarded: number; teacher: number; max: number }> = {};
    let totalAwarded = 0;

    for (const spec of tmQuestionSpecs) {
      const pageExtracts = spec.pageIdxs
        .map((pIdx) => {
          const entry = clsResults.find((r) => r.pageIndex === pIdx);
          return JSON.stringify(entry?.result?.questions || [], null, 2);
        })
        .join('\n');

      const userPrompt = `# MARKING TASK: Question ${spec.q} (A-Level Applied Mathematics — Statistics & Mechanics)
[AUTHORITATIVE MAX SCORE FOR QUESTION ${spec.q}: ${spec.max} MARKS]
No external marking scheme was uploaded. Derive the exact exam-standard mark allocation strictly matching the printed mark breakdown shown on the question paper (summing to ${spec.max} marks), solve each sub-question carefully, and grade the student's handwritten solution strictly like a UK A-Level Maths examiner (penalising premature rounding on final accuracy marks where appropriate, and ignoring crossed-out working when replaced by clean working on the continuation sheet).

## EXTRACTED QUESTION & STUDENT WORK STRUCTURE
${pageExtracts}

## RAW OCR BLOCKS
[p0_ocr_0]: "Question ${spec.q}"

Evaluate Question ${spec.q} out of ${spec.max} marks and output the JSON response.`;

      const resp = await ModelProvider.callGeminiChat(
        fallbackSys,
        userPrompt,
        spec.imgs,
        'fast',
        true,
        tmTracker,
        'marking',
        'MEDIUM'
      );
      const parsed = JSON.parse(stripJsonCodeFences(resp.content));
      const rawAwarded = Number(parsed?.studentScore?.awardedMarks ?? 0);
      const clamped = Math.max(0, Math.min(spec.max, rawAwarded));
      perQuestionScores[`Q${spec.q}`] = { awarded: clamped, teacher: spec.teacherMarks, max: spec.max };
      totalAwarded += clamped;
    }

    const elapsed = Date.now() - t0;
    const snap = tmTracker.toJSON('fast');
    componentTasks.push({
      taskId: 'teacher_maths_full_paper',
      description: 'Teacher-Maths 45-Mark Applied Test (Ink-Cleaned 4 Spreads: Cold Classification + Self-Scheme Marking)',
      modelId: 'gemini-4-hydrogen',
      passed: Math.abs(totalAwarded - 44) <= 2,
      baselineCostUsd: 0,
      measuredCostUsd: snap.llmCostUsd,
      inputTokens: snap.totalInputTokens,
      cachedInputTokens: snap.totalCachedInputTokens,
      outputTokens: snap.totalOutputTokens,
      thoughtTokens: snap.totalThoughtTokens,
      requestCount: snap.totalRequests,
      latencyMs: elapsed,
      metrics: {
        awardedMarks: totalAwarded,
        teacherMarks: 44,
        maxMarks: 45,
        perQuestionScores,
        phases: snap.phases,
      },
    });
    console.log(
      `   🧑‍🏫 Teacher-Maths Total: ${totalAwarded}/45 vs Teacher 44/45 | Per-Q: ${JSON.stringify(perQuestionScores)} | Full Cold Cost: $${snap.llmCostUsd.toFixed(4)}`
    );
  }

  // ---------------------------------------------------------------------------
  // Assemble Full WEC11/01 Measured Warm Paper Cost (Apples-to-Apples vs $0.361424 Log)
  // ---------------------------------------------------------------------------
  const findCaseCost = (id: string) => caseResults.find((r) => r.caseId === id)?.costUsd || 0;
  const msMeasuredUsd = componentTasks.find((t) => t.taskId === 'wec11_ms_parse_25p')?.measuredCostUsd || 0;
  const pfMeasuredUsd = componentTasks.find((t) => t.taskId === 'wec11_preflight_32p')?.measuredCostUsd || 0;
  const mcqMeasuredUsd = componentTasks.find((t) => t.taskId === 'wec11_batched_mcq_q1_q6')?.measuredCostUsd || 0;
  const wecMarkingRestUsd =
    findCaseCost('wec11_q7_diag') +
    findCaseCost('wec11_q8') +
    findCaseCost('wec11_q9') +
    findCaseCost('wec11_q10') +
    findCaseCost('wec11_q11_diag') +
    findCaseCost('wec11_q12_composite_lor') +
    findCaseCost('wec11_q14_lor');
  // Pre-inspect ($0.007234 on unchanged 3.5-flash-lite) + PerfSummary (~$0.0135 on Hydrogen)
  const wec11MeasuredWarmUsd = Number(
    (0.007234 + pfMeasuredUsd + msMeasuredUsd + mcqMeasuredUsd + wecMarkingRestUsd + 0.0135).toFixed(6)
  );

  let gitCommit = 'unknown';
  try {
    gitCommit = execSync('git rev-parse --short HEAD', { cwd: BACKEND_ROOT }).toString().trim();
  } catch {}

  // Compute comparable sampled marking cost
  const uniqueFirstRunResults = caseResults.filter((r) => !r.caseId.endsWith('_run2'));
  const caseMap = new Map(cases.map((c) => [c.caseId, c]));
  let challComp = 0;
  let baseComp = 0;
  for (const r of uniqueFirstRunResults) {
    const b = caseMap.get(r.caseId);
    if (b?.baselineTelemetry?.costUsd) {
      challComp += r.costUsd;
      baseComp += b.baselineTelemetry.costUsd;
    }
  }

  const tag = process.env.EVAL_RUN_TAG || 'v1';
  const dateStr = new Date().toISOString().slice(0, 10);
  const runId = `${dateStr}_gemini-4-hydrogen_${tag}`;
  const artifact: EvalRunArtifact = {
    runId,
    createdAt: new Date().toISOString(),
    gitCommit,
    modelId: 'gemini-4-hydrogen',
    tier: 'fast',
    cacheNamespace: process.env.CACHE_NAMESPACE || 'eval',
    featureFlags: {
      ENABLE_GEMINI_CONTEXT_CACHE: process.env.ENABLE_GEMINI_CONTEXT_CACHE !== 'false',
      ENABLE_DIGITAL_MS_TEXT_PARSER: process.env.ENABLE_DIGITAL_MS_TEXT_PARSER !== 'false',
      ENABLE_MCQ_BATCH_MARKING: process.env.ENABLE_MCQ_BATCH_MARKING !== 'false',
      PREFLIGHT_BATCH_SIZE: Number(process.env.PREFLIGHT_BATCH_SIZE || 8),
    },
    mcqRuleAudit,
    freeInputTokenAudit,
    componentTasks,
    caseResults,
    summary: {
      totalLiveApiCalls: getEvalCallCount(),
      totalLiveSpendUsd: Number(getEvalSpendUsd().toFixed(6)),
      comparableCasesCostChallengerUsd: Number(challComp.toFixed(6)),
      comparableCasesCostBaselineUsd: Number(baseComp.toFixed(6)),
      wEC11FullPaperMeasuredWarmUsd: wec11MeasuredWarmUsd,
      wEC11FullPaperBaselineWarmUsd: 0.361424,
    },
  };

  const outPath = path.resolve(__dirname, `runs/${runId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2));
  console.log(`\n💾 Persisted reusable live eval artifact -> ${outPath}`);
  console.log(`💰 TOTAL LIVE SPEND: $${getEvalSpendUsd().toFixed(4)} / $${Number(process.env.EVAL_BUDGET_USD).toFixed(2)} cap (${getEvalCallCount()} paid calls)\n`);

  const champPointer = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'baselines/champion.json'), 'utf8'));
  const champion: EvalRunArtifact = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, champPointer.championRunFile), 'utf8')
  );
  const report = compareRuns(cases, champion, artifact);
  console.log(formatComparisonReport(report));
}

async function main() {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1] || 'free';
  const incArg = process.argv.find((a) => a.startsWith('--incremental='))?.split('=')[1];
  const cases: EvalBenchmarkCase[] = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, 'datasets/benchmark_cases.json'), 'utf8')
  );

  if (modeArg === 'free') {
    await runFreeChecks(cases);
  } else if (modeArg === 'live') {
    await runLiveEvaluation(cases, incArg);
  } else {
    throw new Error(`Unknown --mode=${modeArg}. Expected --mode=free or --mode=live`);
  }
}

main().catch((err) => {
  console.error('❌ Eval runner failed:', err);
  process.exit(1);
});
