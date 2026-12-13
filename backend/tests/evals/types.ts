export type EvalCategory = 'mcq' | 'diagram' | 'maths_point' | 'essay_lor' | 'composite_lor';

export type EvalSystemPromptKey =
  | 'universal_byoms'
  | 'maths_scheme'
  | 'english_scheme'
  | 'marking_fallback';

export interface EvalImageSource {
  /** Relative path from `backend/tests/fixtures/golden/` to a PDF file */
  pdfRelPath?: string;
  /** 0-based physical PDF page indices to rasterize and attach */
  pageIndices?: number[];
  /** Optional clockwise rotation per page index (90, 180, 270) if needed */
  pageRotations?: Record<number, number>;
  /** Relative path(s) from `backend/tests/fixtures/golden/` to JPEG/PNG image file(s) */
  imageRelPaths?: string[];
  /** Whether the task includes student drawings/graphs (keeps full 220-DPI resolution instead of 1200px prose WebP) */
  hasStudentDrawing?: boolean;
  /** Whether this is a single-mark text-option MCQ (uses 1024px WebP in V1) */
  isSingleMarkTextOptionMcq?: boolean;
}

export interface EvalBenchmarkCase {
  caseId: string;
  paperId: string;
  paperTitle: string;
  subject: string;
  questionNumber: string;
  category: EvalCategory;
  systemPromptKey: EvalSystemPromptKey;
  userPrompt: string;
  maxMarks: number;
  /** Authoritative reference awarded marks (from 3.8-flash golden baseline, or pre-truncation ground truth for WEC11 Q14) */
  baselineAwardedMarks: number;
  /** Optional raw recorded score if a stale build bug affected the original log (e.g. WEC11 Q14 18 -> 15) */
  rawLoggedAwardedMarks?: number;
  baselineLevelBand?: string | number | null;
  subQuestionExpected?: Record<string, { awarded: number; max: number; levelBand?: string | number }>;
  mcqExpectedLetter?: string;
  mcqStudentTickedLetter?: string;
  thinkingLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  runSecondPassVerifier?: boolean;
  verifierContext?: {
    questionText: string;
    schemeText: string;
    isDualAo?: boolean;
  };
  imageSource?: EvalImageSource;
  baselineTelemetry?: {
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    costUsd: number;
  };
}

export interface EvalCaseRunResult {
  caseId: string;
  paperId: string;
  questionNumber: string;
  category: EvalCategory;
  promptHash: string;
  modelId: string;
  thinkingLevel: string;
  awardedMarks: number;
  maxMarks: number;
  levelBand?: string | number | null;
  subQuestionAwarded?: Record<string, number>;
  verifierTriggered?: boolean;
  preVerifierAwardedMarks?: number;
  verifierReason?: string;
  freeCountedInputTokens?: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  costUsd: number;
  latencyMs: number;
  reusedFromPriorRun?: boolean;
  notes?: string;
}

export interface EvalComponentTaskResult {
  taskId: string;
  description: string;
  modelId: string;
  passed: boolean;
  baselineCostUsd: number;
  measuredCostUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  requestCount: number;
  latencyMs: number;
  metrics: Record<string, any>;
}

export interface EvalRunArtifact {
  runId: string;
  createdAt: string;
  gitCommit: string;
  modelId: string;
  tier: string;
  cacheNamespace: string;
  featureFlags: Record<string, string | boolean | number>;
  mcqRuleAudit?: {
    totalCases: number;
    exactMatches: number;
    passRate: number;
    details: Array<{ caseId: string; expectedLetter: string; tickedLetter: string; baselineMarks: number; ruleMarks: number; match: boolean }>;
  };
  freeInputTokenAudit?: {
    comparedCases: number;
    unoptimizedTotalInputTokens: number;
    v1OptimizedTotalInputTokens: number;
    savedInputTokens: number;
    savedPct: number;
  };
  componentTasks: EvalComponentTaskResult[];
  caseResults: EvalCaseRunResult[];
  summary: {
    totalLiveApiCalls: number;
    totalLiveSpendUsd: number;
    comparableCasesCostChallengerUsd: number;
    comparableCasesCostBaselineUsd: number;
    wEC11FullPaperMeasuredWarmUsd?: number;
    wEC11FullPaperBaselineWarmUsd?: number;
  };
}
