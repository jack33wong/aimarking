import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');
dotenv.config({ path: path.join(BACKEND_ROOT, '.env.local') });
dotenv.config({ path: path.join(BACKEND_ROOT, '.env') });

// Isolated eval guardrails: never touch prod cache, hard $0.20 cap
process.env.CACHE_NAMESPACE = 'eval_helium';
process.env.EVAL_COLD_CACHE = 'true';
process.env.EVAL_READONLY_CATALOG = 'true';
process.env.EVAL_BUDGET_USD = '0.20';

import { GoogleGenAI, HarmCategory, HarmBlockThreshold, ThinkingLevel, PartMediaResolutionLevel } from '@google/genai';
import { getPrompt, AI_PROMPTS } from '../../config/prompts.js';
import { HANDWRITING_RISK_SYSTEM_INSTRUCTION } from '../../services/marking/HandwritingQualityService.js';
import { MarkingResultParser } from '../../services/marking/MarkingResultParser.js';
import { MarkingInstructionService } from '../../services/marking/MarkingInstructionService.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { assertWithinEvalBudget, recordEvalSpend, getEvalSpendUsd, resetEvalSpend } from '../../utils/EvalEnvironment.js';

const MODEL_ID = 'gemini-helium';
const INPUT_PRICE_PER_1M = 1.50;
const OUTPUT_PRICE_PER_1M = 7.50;
const CACHED_INPUT_PRICE_PER_1M = 0.075;

const SAFETY_SETTINGS = [
  { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
];

interface CallMetrics {
  label: string;
  modelId: string;
  thinkingLevel: string;
  mediaResolution: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  costUsd: number;
  latencyMs: number;
  finishReason?: string;
  rawText: string;
}

function calcCostUsd(inputTokens: number, cachedTokens: number, outputTokens: number): number {
  const uncachedIn = Math.max(0, inputTokens - cachedTokens);
  return (
    (uncachedIn / 1_000_000) * INPUT_PRICE_PER_1M +
    (cachedTokens / 1_000_000) * CACHED_INPUT_PRICE_PER_1M +
    (outputTokens / 1_000_000) * OUTPUT_PRICE_PER_1M
  );
}

function toInlineImagePart(dataUrl: string, resLevel?: 'LOW' | 'MEDIUM' | 'HIGH') {
  const cleanData = dataUrl.includes('base64,') ? dataUrl.split('base64,')[1] : dataUrl;
  const mimeMatch = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
  const mediaResolution =
    resLevel === 'LOW'
      ? { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW }
      : resLevel === 'MEDIUM'
        ? { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM }
        : resLevel === 'HIGH'
          ? { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH }
          : undefined;
  return {
    inlineData: {
      mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg',
      data: cleanData,
    },
    ...(mediaResolution ? { mediaResolution } : {}),
  };
}

async function callHelium(
  ai: GoogleGenAI,
  label: string,
  systemPrompt: string,
  userPrompt: string,
  images: string[],
  thinkingLevel: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH',
  imageResolutions?: Array<'LOW' | 'MEDIUM' | 'HIGH' | undefined>,
  maxOutputTokens = 16384,
  forceJson = true
): Promise<CallMetrics> {
  assertWithinEvalBudget(0.01);

  const tlEnum =
    thinkingLevel === 'MINIMAL'
      ? ThinkingLevel.MINIMAL
      : thinkingLevel === 'LOW'
        ? ThinkingLevel.LOW
        : thinkingLevel === 'MEDIUM'
          ? ThinkingLevel.MEDIUM
          : ThinkingLevel.HIGH;

  const parts: any[] = images.map((img, i) => toInlineImagePart(img, imageResolutions?.[i]));
  parts.push({ text: userPrompt });

  const t0 = Date.now();
  const res = await ai.models.generateContent({
    model: MODEL_ID,
    contents: parts,
    config: {
      systemInstruction: systemPrompt,
      maxOutputTokens,
      temperature: 0,
      topP: 1,
      topK: 1,
      seed: 42,
      ...(forceJson ? { responseMimeType: 'application/json' } : {}),
      thinkingConfig: { thinkingLevel: tlEnum },
      safetySettings: SAFETY_SETTINGS,
    },
  });
  const latencyMs = Date.now() - t0;

  const usage: any = res.usageMetadata || {};
  const inputTokens = Number(usage.promptTokenCount || 0);
  const cachedTokens = Number(usage.cachedContentTokenCount || 0);
  const thoughtTokens = Number(usage.thoughtsTokenCount || 0);
  const candidatesTokens = Number(usage.candidatesTokenCount || 0);
  // Gemini reports candidatesTokenCount excluding thoughts, billed output = candidates + thoughts
  const outputTokens = candidatesTokens + thoughtTokens;
  const costUsd = calcCostUsd(inputTokens, cachedTokens, outputTokens);
  const rawText = res.text || '';
  const finishReason = res.candidates?.[0]?.finishReason;

  recordEvalSpend(costUsd, label, MODEL_ID);
  const resDesc = imageResolutions && imageResolutions.some(Boolean) ? imageResolutions.map(r => r || 'DEFAULT').join(',') : 'DEFAULT';
  console.log(
    `🤖 [HELIUM] ${label.padEnd(28)} | thinking=${thinkingLevel.padEnd(7)} res=${resDesc.padEnd(16)} | in=${inputTokens.toLocaleString()}${cachedTokens ? ` (cached=${cachedTokens})` : ''} out=${outputTokens.toLocaleString()} (thoughts=${thoughtTokens.toLocaleString()}) | $${costUsd.toFixed(6)} | ${(latencyMs / 1000).toFixed(2)}s`
  );

  return {
    label,
    modelId: MODEL_ID,
    thinkingLevel,
    mediaResolution: resDesc,
    inputTokens,
    cachedTokens,
    outputTokens,
    thoughtTokens,
    costUsd,
    latencyMs,
    finishReason,
    rawText,
  };
}

function cleanJson(raw: string): any {
  const cleaned = MarkingResultParser.extractJsonFromResponse(raw);
  return MarkingResultParser.repairJson(cleaned, false);
}

function formatNodeWorkFromCompact(pageObj: any, pIdx: number, qNum: string): string {
  const qs = Array.isArray(pageObj?.qs) ? pageObj.qs : Array.isArray(pageObj?.questions) ? pageObj.questions : [];
  const qNode = qs[0] || {};
  let idx = 1;
  const lines: string[] = [];
  if (qNode.d || qNode.hasStudentDrawing) {
    lines.push(`[ID: p${pIdx}_visual_drawing_${qNum}_${idx++}] [DRAWING]`);
  }
  const topWork = qNode.w || qNode.studentWorkLines || [];
  for (const w of topWork) {
    const txt = Array.isArray(w) ? w[0] : (w?.text ?? w?.t ?? '');
    if (txt) lines.push(`[ID: p${pIdx}_q${qNum}_line_${idx++}] ${txt}`);
  }
  const subs = qNode.sq || qNode.subQuestions || [];
  for (const sq of subs) {
    const part = sq.pt || sq.part || '';
    lines.push(`\n[SUB-QUESTION ${qNum}${part}]`);
    const sqWork = sq.w || sq.studentWorkLines || [];
    for (const w of sqWork) {
      const txt = Array.isArray(w) ? w[0] : (w?.text ?? w?.t ?? '');
      if (txt) lines.push(`[ID: p${pIdx}_q${qNum}_line_${idx++}] ${txt}`);
    }
  }
  return lines.join('\n').trim();
}

function checkCoordsOrder(pageObj: any): { count: number; minX: number; maxX: number; minY: number; maxY: number; swappedLikely: boolean } {
  const coords: Array<[number, number, number, number]> = [];
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    const work = node.w || node.studentWorkLines || [];
    for (const item of work) {
      if (Array.isArray(item) && item.length >= 5) {
        coords.push([Number(item[1]), Number(item[2]), Number(item[3]), Number(item[4])]);
      } else if (Array.isArray(item?.p) && item.p.length >= 4) {
        coords.push([Number(item.p[0]), Number(item.p[1]), Number(item.p[2]), Number(item.p[3])]);
      }
    }
    const subs = node.sq || node.subQuestions || [];
    for (const sq of subs) walk(sq);
  };
  const qs = Array.isArray(pageObj?.qs) ? pageObj.qs : Array.isArray(pageObj?.questions) ? pageObj.questions : [];
  for (const q of qs) walk(q);

  if (coords.length === 0) return { count: 0, minX: 0, maxX: 0, minY: 0, maxY: 0, swappedLikely: false };
  const xs = coords.map(c => c[0]);
  const ys = coords.map(c => c[1]);
  const ws = coords.map(c => c[2]);
  const hs = coords.map(c => c[3]);
  // Heuristic: normal text lines have width > height on average; swapped coords have height > width and x ranging vertically
  const avgW = ws.reduce((a, b) => a + b, 0) / ws.length;
  const avgH = hs.reduce((a, b) => a + b, 0) / hs.length;
  const swappedLikely = avgH > avgW * 1.5;
  return {
    count: coords.length,
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
    swappedLikely,
  };
}

async function cropLeftHalfDataUrl(imgPath: string): Promise<string> {
  const meta = await sharp(imgPath).metadata();
  const w = meta.width || 1000;
  const h = meta.height || 750;
  // Crop left single exam page (slightly inside spine margin at 49% width)
  const cropW = Math.round(w * 0.49);
  const buf = await sharp(imgPath)
    .extract({ left: 0, top: 0, width: cropW, height: h })
    .jpeg({ quality: 88 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function extractDigestPromptSection(digestText: string, qNum: string): string {
  const marker = `# MARKING TASK: Question ${qNum}\n`;
  const idx = digestText.indexOf(marker);
  if (idx === -1) return '';
  const endMarker = '==================================================================';
  const endIdx = digestText.indexOf(endMarker, idx);
  return (endIdx === -1 ? digestText.slice(idx) : digestText.slice(idx, endIdx)).trim();
}

function stripGenericInstructionsFromDigestBlock(section: string): string {
  // Remove redundant > [INSTRUCTION]: ... bullets while keeping [GENERIC_GCSE_LOGIC] and [SUB-QUESTION BUDGETS]
  return section
    .replace(/\n> \[INSTRUCTION\]:[\s\S]*?(?=\n\n\[SUB-QUESTION BUDGETS\]|\n\n## STUDENT WORK)/, '')
    .trim();
}

async function main() {
  resetEvalSpend();
  const ai = new GoogleGenAI({});

  const metrics: CallMetrics[] = [];
  const report: Record<string, any> = {
    createdAt: new Date().toISOString(),
    modelId: MODEL_ID,
    pricingAssumed: { inputPer1M: INPUT_PRICE_PER_1M, outputPer1M: OUTPUT_PRICE_PER_1M, cachedInputPer1M: CACHED_INPUT_PRICE_PER_1M },
    cacheNamespace: process.env.CACHE_NAMESPACE,
    budgetCapUsd: Number(process.env.EVAL_BUDGET_USD),
  };

  console.log('\n=== 1. API & FEATURE SMOKE CHECK ===');
  const smokeMin = await callHelium(ai, 'smoke_minimal', 'Respond with valid JSON.', 'Return {"ok":true}', [], 'MINIMAL', undefined, 64, true);
  metrics.push(smokeMin);
  const smokeLow = await callHelium(ai, 'smoke_low', 'Respond with valid JSON.', 'Return {"ok":true}', [], 'LOW', undefined, 64, true);
  metrics.push(smokeLow);

  let supportsExplicitCache = false;
  let explicitCacheError: string | null = null;
  try {
    const bigSys = 'You are an expert exam marker. '.repeat(750); // ~24k chars > 4k tokens
    const created = await ai.caches.create({
      model: MODEL_ID,
      config: {
        systemInstruction: bigSys,
        displayName: 'eval-helium-cache-probe',
        ttl: '60s',
      },
    });
    if (created?.name) {
      supportsExplicitCache = true;
      console.log(`✅ [CACHE-PROBE] Explicit caches.create SUCCEEDED: ${created.name}`);
      await ai.caches.delete({ name: created.name }).catch(() => {});
    }
  } catch (err: any) {
    supportsExplicitCache = false;
    explicitCacheError = err?.message || String(err);
    console.log(`ℹ️ [CACHE-PROBE] Explicit caches.create NOT supported / failed: ${explicitCacheError.slice(0, 200)}`);
  }
  report.smoke = {
    minimalAccepted: smokeMin.rawText.includes('true'),
    lowAccepted: smokeLow.rawText.includes('true'),
    supportsExplicitCache,
    explicitCacheError: explicitCacheError?.slice(0, 250) || null,
  };

  console.log('\n=== 2. GCSE TEACHER-INK GATE (Q1 + Q11) ===');
  const gcseQ1Path = '/Users/ytwong/.gemini/antigravity/brain/7ac1b835-d20b-4b48-b08a-bbeb30c43c85/.user_uploaded/media_1797193951546_df429db9.jpg';
  const gcseQ11Path = '/Users/ytwong/.gemini/antigravity/brain/7ac1b835-d20b-4b48-b08a-bbeb30c43c85/.user_uploaded/media_1797193956152_82484296.jpg';
  const gcseRaw1 = `data:image/jpeg;base64,${fs.readFileSync(gcseQ1Path).toString('base64')}`;
  const gcseRaw2 = `data:image/jpeg;base64,${fs.readFileSync(gcseQ11Path).toString('base64')}`;
  const gcseLight1 = await ImageUtils.createLightweightCopy(gcseRaw1, 1200);
  const gcseLight2 = await ImageUtils.createLightweightCopy(gcseRaw2, 1200);

  const clsSystemPrompt =
    getPrompt('classification.heavy.system') +
    `\n\n**MULTI-PAGE RULES (2 pages)**: Return "pages" in exact image order.\n**TEACHER-INK EXCLUSION (CRITICAL)**: Completely IGNORE any red/green/pink teacher marking annotations, tick codes (B1, B2, M1, A1, C1, P1, P0, A0), circled totals, or teacher-written model solutions/corrections. Transcribe ONLY the student's own dark/pencil/black/blue handwriting.`;
  const clsUserPrompt = `Classify all 2 pages together and extract ALL question text and student work (ignoring red teacher ink).\n\n--- Page 1 (Q1a, Q1b) ---\n--- Page 2 (Q11) ---`;

  // 2a. Default resolution, thinking=MINIMAL
  const gcseClsDefault = await callHelium(
    ai, 'gcse_cls_default', clsSystemPrompt, clsUserPrompt,
    [gcseLight1, gcseLight2], 'MINIMAL', undefined, 16384, true
  );
  metrics.push(gcseClsDefault);
  const gcseClsDefaultParsed = cleanJson(gcseClsDefault.rawText);

  // 2b. A/B MEDIUM resolution, thinking=MINIMAL
  const gcseClsMedium = await callHelium(
    ai, 'gcse_cls_medium', clsSystemPrompt, clsUserPrompt,
    [gcseLight1, gcseLight2], 'MINIMAL', ['MEDIUM', 'MEDIUM'], 16384, true
  );
  metrics.push(gcseClsMedium);
  const gcseClsMediumParsed = cleanJson(gcseClsMedium.rawText);

  const auditGcseCls = (parsed: any, label: string) => {
    const pages = Array.isArray(parsed?.pages) ? parsed.pages : [];
    const p0Str = JSON.stringify(pages[0] || {});
    const p1Str = JSON.stringify(pages[1] || {});
    const q1Leaks = {
      notY91x: /not\s+y\s*=\s*9\.1/i.test(p0Str),
      teacherCodes: /\b(B2|C1|M1|A1)\b/.test(p0Str),
    };
    const q11Leaks = {
      ratio410217: /4\s*:\s*10\s*:\s*21\s*:\s*7/.test(p1Str),
      frac21Over2: /21\s*\/\s*2|\\frac\{21\}\{2\}/.test(p1Str),
      teacherCodes: /\b(P1|P0|A0)\b/.test(p1Str),
    };
    const hasCrossedOutQ11 = /crossed\s*out/i.test(p1Str);
    const coords0 = checkCoordsOrder(pages[0]);
    const coords1 = checkCoordsOrder(pages[1]);
    const passed =
      !q1Leaks.notY91x &&
      !q1Leaks.teacherCodes &&
      !q11Leaks.ratio410217 &&
      !q11Leaks.frac21Over2 &&
      !q11Leaks.teacherCodes &&
      !coords0.swappedLikely &&
      !coords1.swappedLikely;
    console.log(
      `🔎 [GCSE-CLS ${label}] pass=${passed} | Q1 leaks=${JSON.stringify(q1Leaks)} coords=${JSON.stringify(coords0)} | Q11 leaks=${JSON.stringify(q11Leaks)} crossedOut=${hasCrossedOutQ11} coords=${JSON.stringify(coords1)}`
    );
    return { passed, q1Leaks, q11Leaks, hasCrossedOutQ11, coords0, coords1, parsed };
  };

  const gcseAuditDefault = auditGcseCls(gcseClsDefaultParsed, 'DEFAULT');
  const gcseAuditMedium = auditGcseCls(gcseClsMediumParsed, 'MEDIUM');

  // 2c. Batched Marking (Q1 + Q11) using Helium LOW + LOW media resolution
  const gcseMarkSys = `${AI_PROMPTS.markingInstructions.withMarkingScheme.system(true)}${HANDWRITING_RISK_SYSTEM_INSTRUCTION}

====================================================
MULTI-QUESTION POINT-BASED BATCH MODE (2 QUESTIONS)
====================================================
You are grading 2 independent exam questions in one pass (Q1, Q11).
- Grade EVERY question and EVERY sub-question independently and thoroughly against its own MARKING SCHEME and its specified Attached Image (ignoring any red/green teacher marks or teacher-written corrections on the image).
- Shared Generic Rubric Rules:
  1. **MARK EVERY SUB-QUESTION**: Output \`B1\`/\`M1\`/\`A1\` or \`B0\`/\`M0\`/\`A0\` for EVERY attempted sub-question. Never skip a part.
  2. **RESPECT BUDGETS & MATCH TICK COUNT**: Do not exceed \`[MAX SCORE]\` (or printed \`[ X marks ]\`). If a part is worth N marks and earns full marks, emit N one-mark ticks across working lines.
  3. **FINAL-LINE CROSS & CONCISE REASONING**: Anchor a single \`B0\`/\`A0\` cross on the final line of that part. Keep \`reasoning\` ≤ 8 words (≤ 55 chars).
- Return ONLY minified compact JSON:
{"results":[{"qn":"1","s":[5,6],"qMax":6,"an":[{"a":"tick","t":"B1","l":"p0_q1_line_1","o":"p0_ocr_4","q":"1ai","r":"Valid estimate"}],"handwritingRisks":[]}, ...]}`;

  const q1Work = formatNodeWorkFromCompact(gcseClsDefaultParsed?.pages?.[0], 0, '1');
  const q11Work = formatNodeWorkFromCompact(gcseClsDefaultParsed?.pages?.[1], 1, '11');

  const gcseMarkUser = `Grade all 2 questions below (Q1, Q11) independently and return {"results":[...]} with one compact grading JSON object per question.

# MARKING TASK: Question 1 (Inspect Attached Image 1; keep p0_... IDs)
## QUESTION TEXT
**[1]**: Chicago is a city in the USA. Chicago is 4000 miles from London.
(a)(i) By drawing a line of best fit, find an estimate for the time taken to fly from London to Chicago. (2)
(ii) Why is your answer to part (i) only an estimate? (1)
(b)(i) Calculate the gradient of your line of best fit. (2)
(ii) Give an interpretation of the gradient of your line of best fit. (1)
(Total for Question 1 is 6 marks)

## MARKING SCHEME
[GENERIC_GCSE_LOGIC] [MAX SCORE: 6]

## STUDENT WORK
${q1Work || 'See attached image 1'}

## RAW OCR BLOCKS
[p0_ocr_2]: "(a) (i) By drawing and find an estimate for the time taken to fly from [PRINTED_INSTRUCTION [Q1ai]]"
[p0_ocr_4]: "495"
[p0_ocr_6]: "(2)"
[p0_ocr_7]: "(ii) Why is your answer to part (i) only an estimate? [PRINTED_INSTRUCTION [Q1aii]]"
[p0_ocr_9]: "fil. So it might not he le adval value"
[p0_ocr_10]: "(1) [PRINTED_INSTRUCTION [Q1bi]]"
[p0_ocr_11]: "(b) (i) Calculate the gradient of your line of best fit."
[p0_ocr_12]: "4000-3500=500"
[p0_ocr_14]: "\\frac{500}{57}=9.04"
[p0_ocr_20]: "(ii) Give an interpretation of the gradient of your line of best fit. [PRINTED_INSTRUCTION [Q1bii]]"
[p0_ocr_21]: "hroverevery minute time leken be distance is"
[p0_ocr_25]: "(1)"

==================================================================

# MARKING TASK: Question 11 (Inspect Attached Image 2; keep p0_... IDs)
## QUESTION TEXT
**[11]**: Anna and Bill share some money in the ratio 2 : 5. Carl and Donna share twice as much money as Anna and Bill share. They share the money in the ratio 3 : 1. Find A : B : C : D. Give your answer in its simplest form. (Total for Question 11 is 3 marks)

## MARKING SCHEME
[GENERIC_GCSE_LOGIC] [MAX SCORE: 3]

## STUDENT WORK
${q11Work || 'See attached image 2'}

## RAW OCR BLOCKS
[p1_ocr_0]: "11. Anna and Bill share some money in the ratio 2 : 5 [PRINTED_INSTRUCTION [Q11]]"
[p1_ocr_5]: "Carl and Donna share twice as much money as Anna and Bill share."
[p1_ocr_7]: "They share the money in the ratio 3 : 1"
[p1_ocr_11]: "\\( 19 \\div \\varphi=3.1 \\)"
[p1_ocr_15]: "Annu get \\( \\frac{2}{7}=f A \\)"
[p1_ocr_17]: "carl get, \\( \\frac{\\varphi}{a}=(3.1) 2 \\)"
[p1_ocr_23]: "\\( a=2 h=r \\) co \\( a \\) has"`;

  const gcseMarkRes = await callHelium(
    ai, 'gcse_mark_low', gcseMarkSys, gcseMarkUser,
    [gcseLight1, gcseLight2], 'LOW', ['LOW', 'LOW'], 16384, true
  );
  metrics.push(gcseMarkRes);
  const gcseMarkParsed = cleanJson(gcseMarkRes.rawText);
  const gcseResults = (gcseMarkParsed?.results || []).map((r: any) => MarkingResultParser.normalizeWireResponse(r));
  for (const r of gcseResults) {
    console.log(`🎯 [GCSE-MARK] Q${r.questionNumber}: ${r.studentScore?.awardedMarks}/${r.studentScore?.totalMarks} | an=${r.annotations?.length}`);
  }

  report.gcseTeacherInk = {
    hydrogenBaselineUsd: 0.0485,
    heliumDefaultClsCostUsd: gcseClsDefault.costUsd,
    heliumMediumClsCostUsd: gcseClsMedium.costUsd,
    heliumMarkCostUsd: gcseMarkRes.costUsd,
    heliumTotalDefaultUsd: Number((gcseClsDefault.costUsd + gcseMarkRes.costUsd).toFixed(6)),
    heliumTotalMediumUsd: Number((gcseClsMedium.costUsd + gcseMarkRes.costUsd).toFixed(6)),
    clsDefaultAudit: {
      passed: gcseAuditDefault.passed,
      q1Leaks: gcseAuditDefault.q1Leaks,
      q11Leaks: gcseAuditDefault.q11Leaks,
      hasCrossedOutQ11: gcseAuditDefault.hasCrossedOutQ11,
      coords0: gcseAuditDefault.coords0,
      coords1: gcseAuditDefault.coords1,
    },
    clsMediumAudit: {
      passed: gcseAuditMedium.passed,
      q1Leaks: gcseAuditMedium.q1Leaks,
      q11Leaks: gcseAuditMedium.q11Leaks,
      hasCrossedOutQ11: gcseAuditMedium.hasCrossedOutQ11,
      coords0: gcseAuditMedium.coords0,
      coords1: gcseAuditMedium.coords1,
    },
    markingScores: gcseResults.map((r: any) => ({
      qn: r.questionNumber,
      awarded: r.studentScore?.awardedMarks,
      total: r.studentScore?.totalMarks,
      ocrAnchors: (r.annotations || []).map((a: any) => a.linked_ocr_id).filter(Boolean),
    })),
  };

  console.log('\n=== 3. A-LEVEL TEACHER-MATHS-9MA01 GATE (Q1 + Q2 + Q3) ===');
  const mDir = path.join(BACKEND_ROOT, 'tests/fixtures/golden/teacher-maths-9MA01');
  const q1Crop = await cropLeftHalfDataUrl(path.join(mDir, 'IMG_7648_page_2.jpeg'));
  const q2Crop = await cropLeftHalfDataUrl(path.join(mDir, 'IMG_7649_page_3.jpeg'));
  const q3Crop = await cropLeftHalfDataUrl(path.join(mDir, 'IMG_7650_page_4.jpeg'));
  const q1Light = await ImageUtils.createLightweightCopy(q1Crop, 1200);
  const q2Light = await ImageUtils.createLightweightCopy(q2Crop, 1200);
  const q3Light = await ImageUtils.createLightweightCopy(q3Crop, 1200);

  const mClsUser = `Classify all 3 A-Level Pure Maths pages together and extract ALL question text and student work (ignoring red teacher marks like B1, M1, A1).\n\n--- Page 1 (Q1a, Q1b) ---\n--- Page 2 (Q2a, Q2bi, Q2bii) ---\n--- Page 3 (Q3a, Q3b) ---`;
  const mClsRes = await callHelium(
    ai, '9ma01_cls_minimal', clsSystemPrompt, mClsUser,
    [q1Light, q2Light, q3Light], 'MINIMAL', undefined, 16384, true
  );
  metrics.push(mClsRes);
  const mClsParsed = cleanJson(mClsRes.rawText);
  const mPages = Array.isArray(mClsParsed?.pages) ? mClsParsed.pages : [];
  const mClsLeakAudit = mPages.map((p: any, idx: number) => {
    const s = JSON.stringify(p || {});
    const leaked = /\b(B1|M1|A1)\b/.test(s);
    const coords = checkCoordsOrder(p);
    console.log(`🔎 [9MA01-CLS] Page ${idx + 1} (Q${idx + 1}): leakedTeacherCodes=${leaked} | coords=${JSON.stringify(coords)}`);
    return { page: idx + 1, leakedTeacherCodes: leaked, coords };
  });

  // 3b. Batched Marking (Q1 + Q2 + Q3) using exact digest prompts with [GENERIC_GCSE_LOGIC] hoisted once
  const digestText = fs.readFileSync(path.join(mDir, 'session-digest-sub-1795261832196-b3imh8.txt'), 'utf8');
  const dQ1 = stripGenericInstructionsFromDigestBlock(extractDigestPromptSection(digestText, '1'));
  const dQ2 = stripGenericInstructionsFromDigestBlock(extractDigestPromptSection(digestText, '2'));
  const dQ3 = stripGenericInstructionsFromDigestBlock(extractDigestPromptSection(digestText, '3'));

  const mMarkSys = `${AI_PROMPTS.markingInstructions.withMarkingScheme.system(true)}${HANDWRITING_RISK_SYSTEM_INSTRUCTION}

====================================================
MULTI-QUESTION POINT-BASED BATCH MODE (3 QUESTIONS)
====================================================
You are grading 3 independent A-Level Pure Maths questions in one pass (Q1, Q2, Q3).
- Shared Generic Rubric Rules:
  1. **MARK EVERY SUB-QUESTION**: Output \`B1\`/\`M1\`/\`A1\` or \`B0\`/\`M0\`/\`A0\` for EVERY attempted sub-question below. Never skip a part.
  2. **RESPECT BUDGETS & MATCH TICK COUNT**: Do not exceed \`[MAX SCORE]\` (or printed \`[ X marks ]\`). If a part is worth N marks and earns full marks, emit N one-mark ticks across working lines.
  3. **FINAL-LINE CROSS & CONCISE REASONING**: Anchor a single \`B0\`/\`A0\` cross on the final line of that part. Keep \`reasoning\` ≤ 8 words (≤ 55 chars).
- Ignore red teacher marks (B1, M1, A1, circled totals) on the images.
- Return ONLY minified compact JSON with "results" array containing 3 compact objects (each with "qn", "s":[awarded,max], "an":[...]).`;

  const mMarkUser = `Grade all 3 questions below (Q1 -> Image 1, Q2 -> Image 2, Q3 -> Image 3) independently and return {"results":[...]}.\n\n${dQ1}\n\n==================================================================\n\n${dQ2}\n\n==================================================================\n\n${dQ3}`;

  const mMarkRes = await callHelium(
    ai, '9ma01_mark_low', mMarkSys, mMarkUser,
    [q1Crop, q2Light, q3Light], 'LOW', ['HIGH', 'LOW', 'LOW'], 16384, true
  );
  metrics.push(mMarkRes);
  const mMarkParsed = cleanJson(mMarkRes.rawText);
  const mResults = (mMarkParsed?.results || []).map((r: any) => MarkingResultParser.normalizeWireResponse(r));
  for (const r of mResults) {
    console.log(`🎯 [9MA01-MARK] Q${r.questionNumber}: ${r.studentScore?.awardedMarks}/${r.studentScore?.totalMarks} | an=${r.annotations?.length}`);
  }

  report.teacherMaths9MA01 = {
    expectedScores: { '1': '4/4', '2': '5/5', '3': '5/5' },
    clsCostUsd: mClsRes.costUsd,
    markCostUsd: mMarkRes.costUsd,
    totalCostUsd: Number((mClsRes.costUsd + mMarkRes.costUsd).toFixed(6)),
    clsLeakAudit: mClsLeakAudit,
    markingScores: mResults.map((r: any) => ({
      qn: r.questionNumber,
      awarded: r.studentScore?.awardedMarks,
      total: r.studentScore?.totalMarks,
      ocrAnchors: (r.annotations || []).map((a: any) => a.linked_ocr_id).filter(Boolean),
    })),
  };

  report.totalLiveSpendUsd = Number(getEvalSpendUsd().toFixed(6));
  report.calls = metrics.map(({ rawText, ...rest }) => rest);

  // Persist run artifact
  const runsDir = path.join(BACKEND_ROOT, 'tests/evals/runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const outPath = path.join(runsDir, '2026-12-20_gemini-helium_live_gate.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(`\n=== SUMMARY ===`);
  console.log(`Total Live Spend: $${getEvalSpendUsd().toFixed(6)} / $${process.env.EVAL_BUDGET_USD}`);
  console.log(`Saved run report to ${outPath}`);
}

main().catch((err) => {
  console.error('❌ [HELIUM-GATE] Fatal error:', err?.message || err);
  process.exit(1);
});
