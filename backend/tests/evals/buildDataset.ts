import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { EvalBenchmarkCase, EvalCaseRunResult, EvalRunArtifact } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.resolve(__dirname, '../fixtures/golden');

function stripLogPrefix(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[[^\]]+\]\s*\[(?:LOG|WARN|ERROR)\]\s?/, ''))
    .join('\n');
}

function extractUserPromptsFromLog(rawContent: string): Map<string, string> {
  const cleaned = stripLogPrefix(rawContent);
  const prompts = new Map<string, string>();
  const banner = '🚀 [PROMPT-ALIGNMENT] FINAL AI PROMPT SENT TO MODEL:';
  let cursor = 0;

  while (true) {
    const idx = cleaned.indexOf(banner, cursor);
    if (idx === -1) break;
    const upMarker = 'USER PROMPT:\n';
    const upIdx = cleaned.indexOf(upMarker, idx);
    if (upIdx === -1) break;
    const endMarker = '==================================================================';
    const endIdx = cleaned.indexOf(endMarker, upIdx + upMarker.length);
    if (endIdx === -1) break;

    const userPrompt = cleaned.slice(upIdx + upMarker.length, endIdx).trim();
    const qMatch =
      userPrompt.match(/^#\s*MARKING TASK:\s*QUESTION\s+([0-9a-zA-Z.]+)/im) ||
      userPrompt.match(/^#\s*MARKING TASK:\s*Question\s+([0-9a-zA-Z.]+)/im);
    if (qMatch) {
      prompts.set(qMatch[1], userPrompt);
    } else if (userPrompt.includes('Transactional Writing') || userPrompt.includes('Question 7')) {
      prompts.set('7', userPrompt);
    }
    cursor = endIdx + endMarker.length;
  }
  return prompts;
}

function extractSummaryQuestionScores(rawContent: string): Record<string, { awarded: number; total: number }> {
  const cleaned = stripLogPrefix(rawContent);
  const scores: Record<string, { awarded: number; total: number }> = {};
  const summaryIdx = cleaned.indexOf('📊 [ANNOTATION SUMMARY]');
  if (summaryIdx === -1) return scores;
  const endIdx = cleaned.indexOf('=== PERFORMANCE SUMMARY ===', summaryIdx);
  const block = cleaned.slice(summaryIdx, endIdx === -1 ? undefined : endIdx);
  for (const line of block.split(/\r?\n/)) {
    const m = line.trim().match(/^\|\s*(\d+[a-zA-Z0-9.]*)\s*\|\s*(\d+)\/(\d+)\s*\|/);
    if (m) {
      scores[m[1]] = { awarded: Number(m[2]), total: Number(m[3]) };
    }
  }
  return scores;
}

function parseMarkingExecLines(rawContent: string): Array<{
  modelId: string;
  thinkingLevel: string;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  costUsd: number;
}> {
  const cleaned = stripLogPrefix(rawContent);
  const out: Array<{
    modelId: string;
    thinkingLevel: string;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    costUsd: number;
  }> = [];
  const re =
    /🤖 \[LLM-EXEC\] phase=marking\s+\|.*?model=([a-zA-Z0-9.-]+)\s+\(thinking=([A-Z]+)\)\s*\|\s*in=([\d,]+)\s+out=([\d,]+)\s+\(thoughts=([\d,]+)\)\s*\|\s*cost=\$([\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    out.push({
      modelId: m[1],
      thinkingLevel: m[2],
      inputTokens: Number(m[3].replace(/,/g, '')),
      outputTokens: Number(m[4].replace(/,/g, '')),
      thoughtTokens: Number(m[5].replace(/,/g, '')),
      costUsd: Number(m[6]),
    });
  }
  return out;
}

function extractPromptSection(userPrompt: string, startHeader: string, nextHeader: string): string {
  const s = userPrompt.indexOf(startHeader);
  if (s === -1) return '';
  const bodyStart = s + startHeader.length;
  const e = userPrompt.indexOf(nextHeader, bodyStart);
  return (e === -1 ? userPrompt.slice(bodyStart) : userPrompt.slice(bodyStart, e)).trim();
}

function main() {
  const wecLogPath =
    process.argv[2] ||
    '/Users/ytwong/.gemini/antigravity/brain/7ac1b835-d20b-4b48-b08a-bbeb30c43c85/scratch/wec11_baseline_log.txt';
  const mathsDigestPath = path.join(GOLDEN_DIR, 'maths/session-digest-sub-1795390231825-m9nhnf.txt');
  const engDigestPath = path.join(GOLDEN_DIR, 'eng/session-digest-sub-1796035600119-w7a61h.txt');
  const csDigestPath = path.join(GOLDEN_DIR, 'computer/session-digest-sub-1796158098705-7dhhfg.txt');

  const wecRaw = fs.readFileSync(wecLogPath, 'utf8');
  const mathsRaw = fs.readFileSync(mathsDigestPath, 'utf8');
  const engRaw = fs.readFileSync(engDigestPath, 'utf8');
  const csRaw = fs.readFileSync(csDigestPath, 'utf8');

  const wecPrompts = extractUserPromptsFromLog(wecRaw);
  const mathsPrompts = extractUserPromptsFromLog(mathsRaw);
  const engPrompts = extractUserPromptsFromLog(engRaw);
  const csPrompts = extractUserPromptsFromLog(csRaw);

  const mathsScores = extractSummaryQuestionScores(mathsRaw);
  const csScores = extractSummaryQuestionScores(csRaw);

  const wecExecs = parseMarkingExecLines(wecRaw);
  const mathsExecs = parseMarkingExecLines(mathsRaw);
  const engExecs = parseMarkingExecLines(engRaw);
  const csExecs = parseMarkingExecLines(csRaw);

  // Exact baseline telemetry mapped from WEC11 log (order of completion in log: Q3, Q2, Q1, Q6, Q5, Q4, Q10, Q9, Q8, Q7, Q11, Q14, Q14-verifier, Q12)
  const wecExecByQ: Record<string, (typeof wecExecs)[number]> = {
    '3': wecExecs[0],
    '2': wecExecs[1],
    '1': wecExecs[2],
    '6': wecExecs[3],
    '5': wecExecs[4],
    '4': wecExecs[5],
    '10': wecExecs[6],
    '9': wecExecs[7],
    '8': wecExecs[8],
    '7': wecExecs[9],
    '11': wecExecs[10],
    '14': {
      modelId: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      inputTokens: wecExecs[11].inputTokens + wecExecs[12].inputTokens,
      outputTokens: wecExecs[11].outputTokens + wecExecs[12].outputTokens,
      thoughtTokens: wecExecs[11].thoughtTokens + wecExecs[12].thoughtTokens,
      costUsd: Number((wecExecs[11].costUsd + wecExecs[12].costUsd).toFixed(6)),
    },
    '12': wecExecs[13],
  };

  const cases: EvalBenchmarkCase[] = [];

  // 1. WEC11/01 Q1-Q6 Objective 1-Mark MCQs
  const wecMcqSpecs: Array<{ q: string; expected: string; ticked: string; pageIdx: number }> = [
    { q: '1', expected: 'C', ticked: 'C', pageIdx: 1 },
    { q: '2', expected: 'D', ticked: 'D', pageIdx: 1 },
    { q: '3', expected: 'B', ticked: 'B', pageIdx: 1 },
    { q: '4', expected: 'A', ticked: 'A', pageIdx: 2 },
    { q: '5', expected: 'B', ticked: 'B', pageIdx: 3 },
    { q: '6', expected: 'C', ticked: 'C', pageIdx: 4 },
  ];

  for (const spec of wecMcqSpecs) {
    cases.push({
      caseId: `wec11_q${spec.q}`,
      paperId: 'wec11_jan2024',
      paperTitle: 'Pearson Edexcel IAL Economics WEC11/01 (Jan 2024)',
      subject: 'Economics',
      questionNumber: spec.q,
      category: 'mcq',
      systemPromptKey: 'universal_byoms',
      userPrompt: wecPrompts.get(spec.q)!,
      maxMarks: 1,
      baselineAwardedMarks: 1,
      mcqExpectedLetter: spec.expected,
      mcqStudentTickedLetter: spec.ticked,
      thinkingLevel: 'LOW',
      imageSource: {
        pdfRelPath: 'econ/pdf-1797093076677-km5g4gn23.pdf',
        pageIndices: [spec.pageIdx],
        hasStudentDrawing: false,
        isSingleMarkTextOptionMcq: true,
      },
      baselineTelemetry: wecExecByQ[spec.q],
    });
  }

  // 2. WEC11/01 Diagram Questions (Q7 & Q11)
  for (const dSpec of [
    { q: '7', pageIdx: 5, max: 4, awarded: 4 },
    { q: '11', pageIdx: 9, max: 4, awarded: 4 },
  ]) {
    cases.push({
      caseId: `wec11_q${dSpec.q}_diag`,
      paperId: 'wec11_jan2024',
      paperTitle: 'Pearson Edexcel IAL Economics WEC11/01 (Jan 2024)',
      subject: 'Economics',
      questionNumber: dSpec.q,
      category: 'diagram',
      systemPromptKey: 'universal_byoms',
      userPrompt: wecPrompts.get(dSpec.q)!,
      maxMarks: dSpec.max,
      baselineAwardedMarks: dSpec.awarded,
      thinkingLevel: 'MEDIUM',
      imageSource: {
        pdfRelPath: 'econ/pdf-1797093076677-km5g4gn23.pdf',
        pageIndices: [dSpec.pageIdx],
        hasStudentDrawing: true,
      },
      baselineTelemetry: wecExecByQ[dSpec.q],
    });
  }

  // 3. WEC11/01 Point-Based & Calculation Short Answers (Q8, Q9, Q10)
  for (const pSpec of [
    { q: '8', pageIdx: 6, max: 4, awarded: 4 },
    { q: '9', pageIdx: 7, max: 4, awarded: 4 },
    { q: '10', pageIdx: 8, max: 4, awarded: 4 },
  ]) {
    cases.push({
      caseId: `wec11_q${pSpec.q}`,
      paperId: 'wec11_jan2024',
      paperTitle: 'Pearson Edexcel IAL Economics WEC11/01 (Jan 2024)',
      subject: 'Economics',
      questionNumber: pSpec.q,
      category: 'maths_point',
      systemPromptKey: 'universal_byoms',
      userPrompt: wecPrompts.get(pSpec.q)!,
      maxMarks: pSpec.max,
      baselineAwardedMarks: pSpec.awarded,
      thinkingLevel: 'LOW',
      imageSource: {
        pdfRelPath: 'econ/pdf-1797093076677-km5g4gn23.pdf',
        pageIndices: [pSpec.pageIdx],
        hasStudentDrawing: false,
      },
      baselineTelemetry: wecExecByQ[pSpec.q],
    });
  }

  // 4. WEC11/01 Q12 Composite 34-Mark Question (12a 2m, 12b 4m, 12c 6m Diagram, 12d 8m LoR, 12e 14m LoR + Diagram)
  // Note: V1 MarkingTaskFactory prunes idx=11 (0-work section cover), attaching idx=12..19 (with drawing pages 13, 17 full-res, prose pages 1200px)
  cases.push({
    caseId: 'wec11_q12_composite_lor',
    paperId: 'wec11_jan2024',
    paperTitle: 'Pearson Edexcel IAL Economics WEC11/01 (Jan 2024)',
    subject: 'Economics',
    questionNumber: '12',
    category: 'composite_lor',
    systemPromptKey: 'universal_byoms',
    userPrompt: wecPrompts.get('12')!,
    maxMarks: 34,
    baselineAwardedMarks: 28, // 12a:2/2 + 12b:2/4 + 12c:6/6 + 12d:6/8 + 12e:12/14 (L3)
    baselineLevelBand: 'Level 3',
    subQuestionExpected: {
      '12a': { awarded: 2, max: 2 },
      '12b': { awarded: 2, max: 4 },
      '12c': { awarded: 6, max: 6 },
      '12e': { awarded: 12, max: 14, levelBand: 'Level 3' },
    },
    thinkingLevel: 'MEDIUM',
    imageSource: {
      pdfRelPath: 'econ/pdf-1797093076677-km5g4gn23.pdf',
      pageIndices: [12, 13, 14, 15, 16, 17, 18, 19],
      hasStudentDrawing: true,
    },
    baselineTelemetry: wecExecByQ['12'],
  });

  // 5. WEC11/01 Q14 Standalone 20-Mark Dual-AO Essay + SecondPassVerifier
  const q14Prompt = wecPrompts.get('14')!;
  cases.push({
    caseId: 'wec11_q14_lor',
    paperId: 'wec11_jan2024',
    paperTitle: 'Pearson Edexcel IAL Economics WEC11/01 (Jan 2024)',
    subject: 'Economics',
    questionNumber: '14',
    category: 'essay_lor',
    systemPromptKey: 'universal_byoms',
    userPrompt: q14Prompt,
    maxMarks: 20,
    baselineAwardedMarks: 18, // Ground-truth pre-truncation score (11/12 KAA + 7/8 Eval = 18/20)
    rawLoggedAwardedMarks: 15, // Stale Dec-2 dist/ SecondPassVerifier truncated line 73 -> 15/20
    baselineLevelBand: 'Level 4',
    thinkingLevel: 'MEDIUM',
    runSecondPassVerifier: true,
    verifierContext: {
      questionText: extractPromptSection(q14Prompt, '## QUESTION TEXT', '## MARKING SCHEME'),
      schemeText: extractPromptSection(q14Prompt, '[OFFICIAL SCHEME]', '## SUB-QUESTION PAGE MAP'),
      isDualAo: true,
    },
    imageSource: {
      pdfRelPath: 'econ/pdf-1797093076677-km5g4gn23.pdf',
      pageIndices: [22, 23, 24, 25, 26],
      hasStudentDrawing: true,
    },
    baselineTelemetry: wecExecByQ['14'],
  });

  // 6. Edexcel A-Level Pure Maths 9MA0/02 (June 2026): 5 Point-Based + 2 Diagram/Sketch Questions
  // Completion order in mathsExecs matches 15 tasks; we map exact scores from mathsScores and attach exact pages from maths1_contact.jpg
  const mathsSpecs: Array<{
    q: string;
    cat: 'maths_point' | 'diagram';
    pages: number[];
    hasDrawing: boolean;
    execIdx: number;
  }> = [
    { q: '1', cat: 'maths_point', pages: [0], hasDrawing: false, execIdx: 5 }, // 4/4 factor theorem
    { q: '6', cat: 'maths_point', pages: [4], hasDrawing: false, execIdx: 6 }, // 5/5 first principles
    { q: '7', cat: 'diagram', pages: [5], hasDrawing: true, execIdx: 1 }, // 5/5 3D vector triangle sketch
    { q: '8', cat: 'maths_point', pages: [6], hasDrawing: false, execIdx: 0 }, // 6/6 exponential model
    { q: '9', cat: 'maths_point', pages: [7], hasDrawing: false, execIdx: 7 }, // 7/7 log linear model
    { q: '11', cat: 'maths_point', pages: [9, 10], hasDrawing: false, execIdx: 10 }, // 9/9 integration by substitution
    { q: '15', cat: 'diagram', pages: [15, 16], hasDrawing: true, execIdx: 14 }, // 7/7 circle & quadratic inequality sketch
  ];

  for (const ms of mathsSpecs) {
    const sc = mathsScores[ms.q];
    const prompt = mathsPrompts.get(ms.q);
    if (!sc || !prompt) continue;
    cases.push({
      caseId: `9ma0_q${ms.q}${ms.cat === 'diagram' ? '_diag' : ''}`,
      paperId: '9ma0_jun2026',
      paperTitle: 'Pearson Edexcel A-Level Pure Mathematics 9MA0/02 (June 2026)',
      subject: 'Mathematics',
      questionNumber: ms.q,
      category: ms.cat,
      systemPromptKey: 'maths_scheme',
      userPrompt: prompt,
      maxMarks: sc.total,
      baselineAwardedMarks: sc.awarded,
      thinkingLevel: ms.hasDrawing ? 'MEDIUM' : 'LOW',
      imageSource: {
        pdfRelPath: 'maths/pdf-1795390259929-3grie2pud.pdf',
        pageIndices: ms.pages,
        hasStudentDrawing: ms.hasDrawing,
      },
      baselineTelemetry: mathsExecs[ms.execIdx],
    });
  }

  // 7. CIE O Level Computer Science 2210/12 (Oct/Nov 2023): Q1 (3/3) & Q6 (2/4 partial credit discrimination!)
  const csSpecs: Array<{ q: string; pages: number[]; execIdx: number }> = [
    { q: '1', pages: [1], execIdx: 0 }, // 3/3
    { q: '6', pages: [5], execIdx: 6 }, // 2/4 (tests strict partial-mark discrimination, not rubber-stamping full marks!)
  ];
  for (const cs of csSpecs) {
    const sc = csScores[cs.q];
    const prompt = csPrompts.get(cs.q);
    if (!sc || !prompt) continue;
    cases.push({
      caseId: `2210_q${cs.q}`,
      paperId: '2210_nov2023',
      paperTitle: 'CIE O Level Computer Science 2210/12 (Oct/Nov 2023)',
      subject: 'Computer Science',
      questionNumber: cs.q,
      category: 'maths_point',
      systemPromptKey: 'universal_byoms',
      userPrompt: prompt,
      maxMarks: sc.total,
      baselineAwardedMarks: sc.awarded,
      thinkingLevel: 'LOW',
      imageSource: {
        pdfRelPath: 'computer/pdf-1796158108531-lihg83g56.pdf',
        pageIndices: cs.pages,
        hasStudentDrawing: false,
      },
      baselineTelemetry: csExecs[cs.execIdx],
    });
  }

  // 8. Pearson Edexcel IGCSE English Language 4EA1/01 (May 2025) Q7 45-Mark Dual-AO Essay (30/45 = 18/27 AO5 + 12/18 AO6)
  const engQ7Prompt = engPrompts.get('7') || Array.from(engPrompts.values())[0];
  if (engQ7Prompt) {
    cases.push({
      caseId: '4ea1_q7_lor',
      paperId: '4ea1_may2025',
      paperTitle: 'Pearson Edexcel IGCSE English Language 4EA1/01 (May 2025)',
      subject: 'English Language',
      questionNumber: '7',
      category: 'essay_lor',
      systemPromptKey: 'english_scheme',
      userPrompt: engQ7Prompt,
      maxMarks: 45,
      baselineAwardedMarks: 30,
      baselineLevelBand: 'Level 3',
      thinkingLevel: 'MEDIUM',
      runSecondPassVerifier: true,
      verifierContext: {
        questionText: extractPromptSection(engQ7Prompt, '## QUESTION TEXT', '## MARKING SCHEME'),
        schemeText: extractPromptSection(engQ7Prompt, '## MARKING SCHEME', '## STUDENT WORK'),
        isDualAo: true,
      },
      imageSource: {
        imageRelPaths: [
          'eng/original-1795986364587-5fhqb2lz4.jpg',
          'eng/original-1795986364589-vx7iq90b0.jpg',
        ],
        hasStudentDrawing: false,
      },
      baselineTelemetry: engExecs[0],
    });
  }

  // 9. Pearson Edexcel A-Level Pure Mathematics 9MA0/01 (Teacher-Marked Generic Rubric, 100/100 ground truth)
  const teacher9ma01DigestPath = path.join(
    GOLDEN_DIR,
    'teacher-maths-9MA01/session-digest-sub-1795261832196-b3imh8.txt'
  );
  if (fs.existsSync(teacher9ma01DigestPath)) {
    const t9Raw = fs.readFileSync(teacher9ma01DigestPath, 'utf8');
    const t9Prompts = extractUserPromptsFromLog(t9Raw);
    const t9Scores = extractSummaryQuestionScores(t9Raw);
    const t9Execs = parseMarkingExecLines(t9Raw);
    const t9Specs: Array<{
      q: string;
      caseId: string;
      cat: 'maths_point' | 'diagram';
      imgFile: string;
      hasDrawing: boolean;
      execIdx: number;
    }> = [
      { q: '1', caseId: '9ma01_teacher_q1_diag', cat: 'diagram', imgFile: 'teacher-maths-9MA01/IMG_7648_page_2.jpeg', hasDrawing: true, execIdx: 0 }, // 4/4
      { q: '2', caseId: '9ma01_teacher_q2', cat: 'maths_point', imgFile: 'teacher-maths-9MA01/IMG_7649_page_3.jpeg', hasDrawing: false, execIdx: 2 }, // 5/5
      { q: '3', caseId: '9ma01_teacher_q3', cat: 'maths_point', imgFile: 'teacher-maths-9MA01/IMG_7650_page_4.jpeg', hasDrawing: false, execIdx: 1 }, // 5/5
      { q: '4', caseId: '9ma01_teacher_q4', cat: 'maths_point', imgFile: 'teacher-maths-9MA01/IMG_7651_page_5.jpeg', hasDrawing: false, execIdx: 3 }, // 5/5
    ];
    for (const ts of t9Specs) {
      const sc = t9Scores[ts.q];
      const prompt = t9Prompts.get(ts.q);
      if (!sc || !prompt) continue;
      cases.push({
        caseId: ts.caseId,
        paperId: '9ma01_teacher_2026',
        paperTitle: 'Pearson Edexcel A-Level Pure Mathematics 9MA0/01 (Teacher-Marked Generic Rubric)',
        subject: 'Mathematics',
        questionNumber: ts.q,
        category: ts.cat,
        systemPromptKey: 'maths_scheme',
        userPrompt: prompt,
        maxMarks: sc.total,
        baselineAwardedMarks: sc.awarded,
        thinkingLevel: ts.hasDrawing ? 'MEDIUM' : 'LOW',
        imageSource: {
          imageRelPaths: [ts.imgFile],
          hasStudentDrawing: ts.hasDrawing,
        },
        baselineTelemetry: t9Execs[ts.execIdx],
      });
    }
  }

  // Persist benchmark_cases.json
  const datasetsDir = path.resolve(__dirname, 'datasets');
  const runsDir = path.resolve(__dirname, 'runs');
  const baselinesDir = path.resolve(__dirname, 'baselines');
  fs.mkdirSync(datasetsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(baselinesDir, { recursive: true });

  const casesPath = path.join(datasetsDir, 'benchmark_cases.json');
  fs.writeFileSync(casesPath, JSON.stringify(cases, null, 2));

  // Build $0 imported Champion Baseline Run (`gemini-3.8-flash`)
  const baselineCaseResults: EvalCaseRunResult[] = cases.map((c) => ({
    caseId: c.caseId,
    paperId: c.paperId,
    questionNumber: c.questionNumber,
    category: c.category,
    promptHash: 'baseline_3_8_flash',
    modelId: c.baselineTelemetry?.modelId || 'gemini-3.8-flash',
    thinkingLevel: c.baselineTelemetry?.thinkingLevel || c.thinkingLevel,
    awardedMarks: c.baselineAwardedMarks,
    maxMarks: c.maxMarks,
    levelBand: c.baselineLevelBand ?? null,
    inputTokens: c.baselineTelemetry?.inputTokens || 0,
    cachedInputTokens: 0,
    outputTokens: c.baselineTelemetry?.outputTokens || 0,
    thoughtTokens: c.baselineTelemetry?.thoughtTokens || 0,
    costUsd: c.baselineTelemetry?.costUsd || 0,
    latencyMs: 0,
    notes:
      c.rawLoggedAwardedMarks !== undefined
        ? `Authoritative pre-truncation score (${c.baselineAwardedMarks}/${c.maxMarks}); stale Dec-2 dist verifier logged ${c.rawLoggedAwardedMarks}/${c.maxMarks}`
        : 'Imported from golden session digest / production log ($0)',
  }));

  const baselineComparableUsd = baselineCaseResults.reduce((s, r) => s + r.costUsd, 0);

  const baselineRun: EvalRunArtifact = {
    runId: '2026-12-13_gemini-3.8-flash_baseline',
    createdAt: new Date().toISOString(),
    gitCommit: 'baseline-pre-v1',
    modelId: 'gemini-3.8-flash',
    tier: 'fast',
    cacheNamespace: 'baseline_import',
    featureFlags: {
      ENABLE_GEMINI_CONTEXT_CACHE: false,
      ENABLE_DIGITAL_MS_TEXT_PARSER: false,
      ENABLE_MCQ_BATCH_MARKING: false,
      PREFLIGHT_BATCH_SIZE: 1,
    },
    componentTasks: [
      {
        taskId: 'wec11_ms_parse_25p',
        description: 'WEC11/01 25-page Digital Mark Scheme PDF Parse (Old 3-Batch Vision on 3.8-flash)',
        modelId: 'gemini-3.8-flash',
        passed: true,
        baselineCostUsd: 0.068663,
        measuredCostUsd: 0.068663,
        inputTokens: 40350,
        cachedInputTokens: 0,
        outputTokens: 10240,
        thoughtTokens: 0,
        requestCount: 3,
        latencyMs: 40800,
        metrics: { questionCount: 19 },
      },
      {
        taskId: 'wec11_preflight_32p',
        description: 'WEC11/01 Pre-Flight Geometry (29 unbatched single-page calls + 1 scope call)',
        modelId: 'gemini-3.5-flash-lite',
        passed: true,
        baselineCostUsd: 0.055915,
        measuredCostUsd: 0.055915,
        inputTokens: 112690,
        cachedInputTokens: 0,
        outputTokens: 8843,
        thoughtTokens: 0,
        requestCount: 30,
        latencyMs: 2500,
        metrics: { pagesEvaluated: 29 },
      },
      {
        taskId: 'wec11_batched_mcq_q1_q6',
        description: 'WEC11/01 Section A Q1-Q6 Objective MCQs (6 separate calls in old baseline)',
        modelId: 'gemini-3.8-flash',
        passed: true,
        baselineCostUsd: 0.047238,
        measuredCostUsd: 0.047238,
        inputTokens: 47414,
        cachedInputTokens: 0,
        outputTokens: 3114,
        thoughtTokens: 400,
        requestCount: 6,
        latencyMs: 6500,
        metrics: { totalQuestions: 6, exactMatches: 6 },
      },
    ],
    caseResults: baselineCaseResults,
    summary: {
      totalLiveApiCalls: 0,
      totalLiveSpendUsd: 0,
      comparableCasesCostChallengerUsd: Number(baselineComparableUsd.toFixed(6)),
      comparableCasesCostBaselineUsd: Number(baselineComparableUsd.toFixed(6)),
      wEC11FullPaperMeasuredWarmUsd: 0.361424,
      wEC11FullPaperBaselineWarmUsd: 0.361424,
    },
  };

  const baselineRunPath = path.join(runsDir, '2026-12-13_gemini-3.8-flash_baseline.json');
  fs.writeFileSync(baselineRunPath, JSON.stringify(baselineRun, null, 2));

  const championPath = path.join(baselinesDir, 'champion.json');
  fs.writeFileSync(
    championPath,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        description: 'Recorded gemini-3.8-flash production baseline ($0.75/$3.75 intro pricing)',
        championRunFile: 'runs/2026-12-13_gemini-3.8-flash_baseline.json',
        teacherMathsGroundTruth: {
          totalMarks: 45,
          teacherAwardedMarks: 44,
          perQuestion: {
            '1': { awarded: 15, max: 15, parts: { '1a': 1, '1b': 2, '1ci': 2, '1cii': 2, '1d': 2, '1e': 2, '1fi': 2, '1fii': 2 } },
            '2': { awarded: 14, max: 15, parts: { '2i': 4, '2ii': 6, '2iii': 4 }, teacherDeductionNote: '2iii: -1 rounding penalty for using rounded 2.53 instead of unrounded v^2=6.4133' },
            '3': { awarded: 15, max: 15, parts: { '3i': 2, '3ii': 3, '3iii': 5, '3iva': 3, '3ivb': 2 } },
          },
        },
      },
      null,
      2
    )
  );

  console.log(`✅ Built ${cases.length} frozen benchmark cases -> ${casesPath}`);
  console.log(`   - MCQs         : ${cases.filter((c) => c.category === 'mcq').length}`);
  console.log(`   - Diagrams     : ${cases.filter((c) => c.category === 'diagram').length}`);
  console.log(`   - Maths/Point  : ${cases.filter((c) => c.category === 'maths_point').length}`);
  console.log(`   - Essays (LoR) : ${cases.filter((c) => c.category === 'essay_lor' || c.category === 'composite_lor').length}`);
  console.log(`✅ Wrote baseline champion run ($0) -> ${baselineRunPath}`);
}

main();
