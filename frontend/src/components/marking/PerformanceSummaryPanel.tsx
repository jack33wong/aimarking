import React, { useMemo, useState, useEffect, useRef, useId } from 'react';
import {
  CheckCircle2,
  Target,
  Sparkles,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ShieldCheck,
  FileCheck2,
  ArrowRight,
  ChevronRight,
  BookOpen,
  Pencil,
  Camera,
  Loader2,
  X
} from 'lucide-react';
import { useMarkingPage } from '../../contexts/MarkingPageContext';
import { engagementTracker } from '../../utils/engagementTracker';
import apiClient from '../../services/apiClient';
import './css/PerformanceSummaryPanel.css';

const LATEX_SNIPPET_REGEX = /\\(?:frac|sqrt|sin|cos|tan|theta|alpha|beta|gamma|pi|quad|qquad|times|cdot|pm|mp|leq|geq|neq|approx|therefore|text|mathrm|mathbf|mathbb|left|right|vec|hat|bar|sum|int|lim|infty|circ|degree|div|to|rightarrow|Rightarrow)\b|\$[^$]+\$|\\\(.+?\\\)/;

function formatHandwritingSnippetForMath(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || !LATEX_SNIPPET_REGEX.test(trimmed)) return null;
  if (trimmed.includes('$') || trimmed.includes('\\(')) return trimmed;
  const hasEllipsis = trimmed.endsWith('…') || trimmed.endsWith('...');
  const core = hasEllipsis ? trimmed.replace(/(?:…|\.\.\.)$/, '').trim() : trimmed;
  let depth = 0;
  for (const ch of core) {
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
  }
  const balanced = depth > 0 ? core + '}'.repeat(depth) : core;
  return `$${balanced}$${hasEllipsis ? '…' : ''}`;
}

interface RadarPoint {
  axis: string;
  score: number; // 0 - 100
  awarded: number;
  total: number;
  assessed: boolean;
}

interface QuestionCoachingItem {
  q: string;
  rubricStamp: string;
  awardedLevel: number;
  levelLabel: string;
  awardedMarks: number;
  maxMarks: number;
  aoBreakdown?: Array<{
    ao: string;
    skill?: string;
    level: number;
    levelLabel: string;
    awardedMarks: number;
    maxMarks: number;
  }>;
  coaching: {
    rationale: string;
    nextLevelGap: string;
    upgradeRewrite?: {
      originalQuote: string;
      upgradedVersion: string;
      explanation?: string;
    } | null;
  };
  coachingContext?: {
    questionText?: string;
    studentWork?: string;
    subject?: string;
  };
}

interface HandwritingIssue {
  q: string;
  subQ?: string;
  pageIndex?: number;
  ocrText: string;
  intendedText?: string;
  note: string;
  confidenceRate?: number;
  category?: 'ambiguous_digit' | 'ambiguous_term' | 'overwritten_correction' | 'illegible_word' | 'faint_or_cramped';
  severity?: 'warn' | 'critical';
  cropDataUrl?: string;
}

const HANDWRITING_CATEGORY_LABELS: Record<string, string> = {
  ambiguous_digit: 'Ambiguous digit',
  ambiguous_term: 'Ambiguous term',
  overwritten_correction: 'Overwritten',
  illegible_word: 'Hard to read',
  faint_or_cramped: 'Faint / cramped'
};

interface HandwritingSummary {
  rating: 'clear' | 'fair' | 'needs_care';
  label: 'Clear' | 'Fair' | 'Needs Care';
  confidenceRate?: number;
  tip: string;
  issues: HandwritingIssue[];
  isTyped?: boolean;
  source?: 'vision_llm';
}

type PhotoQualityIssueType = 'angled' | 'blurry' | 'dim_lighting' | 'shadow_or_glare' | 'curved_page' | 'low_res';

interface PhotoQualityPageIssue {
  pageIndex: number;
  pageNumber: number;
  questions: string[];
  reasons: PhotoQualityIssueType[];
}

interface PhotoQualitySummary {
  rating: 'good' | 'fair' | 'poor';
  label: 'Good' | 'Fair' | 'Poor';
  tip: string;
  isDigitalPdf: boolean;
  affectedPageCount: number;
  totalPageCount: number;
  topReasons: PhotoQualityIssueType[];
  issues: PhotoQualityPageIssue[];
}

const PHOTO_QUALITY_REASON_LABELS: Record<string, string> = {
  angled: 'Angled',
  blurry: 'Blurry',
  dim_lighting: 'Dim light',
  shadow_or_glare: 'Shadow / glare',
  curved_page: 'Curved page',
  low_res: 'Low resolution',
};

interface SummaryV2Payload {
  _type: 'AI_SUMMARY_V2';
  level: 'GCSE' | 'ALEVEL' | string;
  subjectKey?: string;
  headline?: string;
  tooDenseWarning?: boolean;
  examInfo?: {
    examBoard?: string;
    examSeries?: string;
    qualification?: string;
    subject?: string;
    examCode?: string;
    tier?: string;
    isModified?: boolean;
  } | null;
  markingSource?: {
    type: 'official' | 'user_uploaded' | 'modified' | 'general';
    label?: string;
    fileName?: string;
    uncoveredQuestions?: string[];
  } | null;
  appliedInstructions?: {
    summary: string;
    strictness?: string;
    scope?: string;
    raw?: string;
  } | null;
  questionBreakdown?: Array<{
    q: string;
    awarded: number;
    total: number;
    lost: number;
    feedback?: string;
  }>;
  pageScores?: Array<{
    pageIndex: number;
    awarded: number;
    max: number;
    lost: number;
    questions: string[];
  }>;
  markChips?: Array<{
    mark: string;
    status: 'tick' | 'cross' | 'partial';
    label: string;
    q: string;
    pageIndex?: number;
  }>;
  score: {
    awardedMarks: number;
    totalMarks: number;
    percentage: number;
    questionsTotal: number;
    questionsFullMarks: number;
    questionsAttempted: number;
  };
  grading?: {
    grade?: string | null;
    predictedGrade?: string | null;
    boundaries?: Record<string, number>;
    boundariesSource?: 'official' | 'estimated';
  } | null;
  radar: RadarPoint[];
  mastered: Array<{ q?: string; text: string }>;
  focusNext: Array<{ q?: string; text: string; marksLost?: number }>;
  questionCoaching?: QuestionCoachingItem[];
  handwriting?: HandwritingSummary | null;
  photoQuality?: PhotoQualitySummary | null;
  hasCombinedOverview?: boolean;
  paperSummaries?: Array<{
    label: string;
    summary: SummaryV2Payload;
  }>;
}

interface PerformanceSummaryPanelProps {
  rawSummary: string;
  MarkdownMathRenderer: React.ElementType;
  detectedQuestion?: any;
  markingContext?: any;
  onQuestionClick?: (qNum: string, pageIndex?: number) => void;
  activeQuestionId?: string | null;
  compactHeroMode?: boolean;
  sessionId?: string;
  messageId?: string;
}

const sanitizePaperCodeForDisplay = (code?: string | null): string => {
  if (!code || typeof code !== 'string') return '';
  let cleaned = code
    .replace(/\|.*$/, '')
    .replace(/\.(pdf|png|jpe?g|webp)$/i, '')
    .trim();
  cleaned = cleaned
    .replace(/(?:[_\-\s]+(?:MS|QP|ER|INS|RMS|QUE))+$/i, '')
    .replace(/[_\-\s]+\d{4}$/, '')
    .replace(/(?:[_\-\s]+(?:MS|QP|ER|INS|RMS|QUE))+$/i, '')
    .trim();
  if (/^[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(cleaned)) {
    cleaned = cleaned.replace('_', '/');
  } else {
    cleaned = cleaned.replace(/_+/g, ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
};

const shortenSubjectForDisplay = (subject?: string | null): string => {
  const s = (subject || '').trim();
  if (!s || /^(unknown|n\/a|general|generic question)$/i.test(s)) return '';
  if (/^mathematics$/i.test(s)) return 'Maths';
  if (/^further mathematics$/i.test(s)) return 'Further Maths';
  return s;
};

type ParsedSchemeBlock =
  | { kind: 'subpart'; label: string; marks?: string }
  | { kind: 'section'; label: string }
  | { kind: 'point'; code: string; body: string }
  | { kind: 'text'; body: string };

const parseMarkSchemeBlocks = (scheme: string): ParsedSchemeBlock[] => {
  const lines = scheme.split(/\r?\n/);
  const blocks: ParsedSchemeBlock[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Clean internal headers like "[2a] [MAX SCORE: 3] [PARADIGM: CALCULATION_STEP]"
    // or "[1.5] [MAX SCORE: 15 (Content: 12 + SPaG: 3)] [PARADIGM: LEVEL_OF_RESPONSE]"
    const subpartMatch = line.match(/^\[([^\]]+)\]\s*(?:\[MAX SCORE:\s*([^\]]+)\])?(?:\s*\[PARADIGM:[^\]]+\])?$/i);
    if (subpartMatch) {
      const partId = subpartMatch[1].trim();
      const rawMaxScore = subpartMatch[2]?.trim();
      // Ignore structural section headers like [LEVEL DESCRIPTORS], [INDICATIVE CONTENT], [SPaG RUBRIC (...)]
      if (/^(?:LEVEL DESCRIPTORS|INDICATIVE CONTENT|SPaG RUBRIC|Additional Examiner Guidance)/i.test(partId)) {
        blocks.push({ kind: 'section', label: partId });
        continue;
      }
      let formattedMarks: string | undefined;
      if (rawMaxScore) {
        const splitMatch = rawMaxScore.match(/^(\d+)\s*(\(.+\))$/);
        if (splitMatch) {
          const totalNum = splitMatch[1];
          formattedMarks = `${totalNum} ${totalNum === '1' ? 'mark' : 'marks'} ${splitMatch[2]}`;
        } else if (/mark/i.test(rawMaxScore)) {
          formattedMarks = rawMaxScore;
        } else {
          formattedMarks = `${rawMaxScore} ${rawMaxScore === '1' ? 'mark' : 'marks'}`;
        }
      }
      blocks.push({
        kind: 'subpart',
        label: `Part ${partId}`,
        ...(formattedMarks ? { marks: formattedMarks } : {})
      });
      continue;
    }

    // Section headers with trailing colon like "[Additional Examiner Guidance]:"
    const sectionHeaderMatch = line.match(/^\[([^\]]+)\]:?$/);
    if (sectionHeaderMatch && /^(?:LEVEL DESCRIPTORS|INDICATIVE CONTENT|SPaG RUBRIC|Additional Examiner Guidance)/i.test(sectionHeaderMatch[1])) {
      blocks.push({ kind: 'section', label: sectionHeaderMatch[1].trim() });
      continue;
    }

    // Level descriptor bullets like "* Level 4 (10-12 marks): Well-argued response..."
    const levelMatch = line.match(/^(?:[-*•]\s*)?(Level\s*\d+(?:\s*\([^)]+\))?|Band\s*\d+(?:\s*\([^)]+\))?)\s*:\s*(.+)$/i);
    if (levelMatch) {
      blocks.push({
        kind: 'point',
        code: levelMatch[1].trim(),
        body: levelMatch[2].trim()
      });
      continue;
    }

    // SPaG band bullets like "* High performance (2-3 marks): ..." or "* 0 marks: ..."
    const spagBandMatch = line.match(/^(?:[-*•]\s*)?((?:High|Intermediate|Threshold)\s+performance\s*\([^)]+\)|0\s+marks)\s*:\s*(.+)$/i);
    if (spagBandMatch) {
      blocks.push({
        kind: 'point',
        code: spagBandMatch[1].trim(),
        body: spagBandMatch[2].trim()
      });
      continue;
    }

    // Parse mark-point bullets supporting ALL exam-board native codes:
    // Maths/Science: M1, A1, B1, B2, P1, C1, SC1, FT1
    // Humanities/English AOs: AO1, AO1:1, AO1:2, AO2, AO3, AO4, AO1:1 (2 marks)
    // Plain mark counts: +1, +2, 1 mark, 2 marks, 1m, 2m, Level of Response, SPaG (3 marks)
    const pointMatch = line.match(
      /^(?:[-*•]\s*)?\*{0,2}((?:AO\d+(?::\d+)?(?:\s*\(\d+\s*(?:marks?|m)\))?|[A-Z]{1,4}\d+[a-z]?|\+\d+|\d+\s*(?:marks?|m)|SPaG(?:\s*\(\d+\s*(?:marks?|m)\))?|Level\s+of\s+Response))\*{0,2}\s*[:\-–]\s*(.+)$/i
    );
    if (pointMatch) {
      blocks.push({
        kind: 'point',
        code: pointMatch[1].trim(),
        body: pointMatch[2].trim()
      });
      continue;
    }

    // Merge consecutive plain text lines into a single markdown block
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === 'text') {
      prev.body += `\n${rawLine}`;
    } else {
      blocks.push({ kind: 'text', body: rawLine });
    }
  }

  return blocks;
};

// Helpers for Scannable Micro-Coaching and Single-Expand Strategy
const renderBoldText = (str: string, highlight?: boolean): React.ReactNode[] => {
  if (!str) return [];
  const parts = str.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      const inner = part.slice(2, -2);
      return (
        <strong
          key={i}
          className={highlight ? 'coaching-highlight-phrase' : undefined}
        >
          {inner}
        </strong>
      );
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
};

export const parseCoachingBullets = (text: string): string[] => {
  if (!text || typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];

  // 1. Pipe-separated bullets: "bullet 1 | bullet 2"
  if (trimmed.includes('|')) {
    return trimmed
      .split(/\s*\|\s*/)
      .map(b => b.trim())
      .filter(Boolean);
  }

  // 2. Numbered markers: "1) ... 2) ..."
  if (/\b\d+\)\s*/.test(trimmed)) {
    return trimmed
      .split(/(?=\b\d+\)\s*)/)
      .map(b => b.replace(/^\d+\)\s*/, '').trim())
      .filter(Boolean);
  }

  // 3. Fallback: multiple sentences if length > 140 chars (lossless, abbreviation-safe)
  if (trimmed.length > 140) {
    const DOT_PLACEHOLDER = '\uE000';
    const protectedText = trimmed
      .replace(/\b(e\.g|i\.e|etc|vs|mr|mrs|ms|dr|prof|st|fig|no|p|pp)\./gi, (m) =>
        m.replace(/\./g, DOT_PLACEHOLDER)
      )
      .replace(/(\d)\.(\d)/g, `$1${DOT_PLACEHOLDER}$2`);

    const sentences = protectedText
      .split(/(?<=[.!?]["')\]»”’]?)\s+(?=[A-Z0-9*"'‘“(])/)
      .map(s => s.replace(/\uE000/g, '.').trim())
      .filter(Boolean);

    if (sentences.length > 1) {
      return sentences.length > 3
        ? [...sentences.slice(0, 2), sentences.slice(2).join(' ')]
        : sentences;
    }
  }

  return [trimmed];
};

const getDefaultExpandedKey = (qcList: QuestionCoachingItem[]): string | null => {
  if (!qcList || qcList.length === 0) return null;
  const parseQNum = (qStr: string | number) => {
    const num = parseInt(String(qStr).replace(/\D/g, ''), 10);
    return isNaN(num) ? 999 : num;
  };
  const sorted = [...qcList].sort((a, b) => parseQNum(a.q) - parseQNum(b.q));

  // 1. Find the first extended question (> 4 maxMarks) that lost marks
  const firstExtendedLost = sorted.find(
    qc => (qc.maxMarks ?? 0) > 4 && (qc.awardedMarks ?? 0) < (qc.maxMarks ?? 0)
  );
  if (firstExtendedLost) return String(firstExtendedLost.q);

  // 2. Fallback: first question of any mark value where marks were lost
  const firstLost = sorted.find(
    qc => (qc.maxMarks ?? 0) > 0 && (qc.awardedMarks ?? 0) < (qc.maxMarks ?? 0)
  );
  if (firstLost) return String(firstLost.q);

  // 3. Fallback: first question in qcList
  if (sorted.length > 0) return String(sorted[0].q);
  return null;
};

const getCardPreviewText = (
  qc: QuestionCoachingItem,
  focusNextList: Array<{ q?: string; text: string }> = []
): string => {
  const normQ = String(qc.q).replace(/^Q/i, '').trim().toLowerCase();
  const matchFocus = focusNextList.find(f => f.q && String(f.q).replace(/^Q/i, '').trim().toLowerCase() === normQ);
  if (matchFocus && matchFocus.text) {
    return matchFocus.text;
  }
  const rawGap = qc.coaching?.nextLevelGap || qc.coaching?.rationale || '';
  const clean = rawGap.replace(/\*\*/g, '').replace(/\|/g, '•').trim();
  return clean.length > 60 ? clean.slice(0, 60) + '...' : clean;
};

// Formats the rubric stamp into a clean, compact pill text (desktop vs. mobile)
const formatRubricBadge = (
  stamp: string | undefined,
  awarded: number | undefined,
  max: number | undefined,
  isMobile: boolean
): string => {
  const aw = awarded ?? 0;
  const mx = max ?? 0;
  const markPart = mx > 0 ? `${aw}/${mx}` : '';

  if (!stamp) return markPart ? (isMobile ? markPart : `${markPart} marks`) : '';

  // Clean outer brackets and extra whitespaces
  let clean = stamp.replace(/^\[\s*|\s*\]$/g, '').trim();

  // Strip parentheses content like "(Clear, relevant)"
  clean = clean.replace(/\s*\([^)]*\)/g, '').trim();

  // Check if contains pipe separator: "Point-Based | 3/4 marks" or "Level 3 | 9/12 marks"
  if (clean.includes('|')) {
    const [tier, marks] = clean.split(/\s*\|\s*/).map(s => s.trim());
    const cleanMarks = marks ? marks.replace(/\s+marks?/i, '').trim() : markPart;
    if (isMobile) {
      let shortTier = tier;
      if (/^point-based/i.test(tier)) shortTier = 'Pt';
      else if (/^level\s*(\d+)/i.test(tier)) {
        const m = tier.match(/^level\s*(\d+)/i);
        shortTier = m ? `L${m[1]}` : tier;
      }
      return cleanMarks ? `${shortTier} • ${cleanMarks}` : shortTier;
    }
    return cleanMarks ? `${tier} • ${cleanMarks}` : tier;
  }

  // Dual AO pattern: "AO5: 16/24 (L3) + AO6: 12/16 (L3) = 28/40"
  if (/AO5.*AO6/i.test(clean)) {
    if (isMobile) {
      return markPart ? `AO5+6 • ${markPart}` : 'AO5+6';
    }
    return markPart ? `AO5+AO6 • ${markPart}` : 'AO5+AO6';
  }

  // Remove trailing "marks" and replace | with •
  clean = clean.replace(/\s+marks?/i, '').replace(/\s*\|\s*/g, ' • ');

  if (isMobile) {
    clean = clean.replace(/^point-based/i, 'Pt').replace(/^level\s*(\d+)/i, 'L$1');
  }

  return clean;
};

// Aligns badge color with top question ribbon (full mark = green, mid = yellow, low = red)
const getStampScoreColor = (
  awarded: number | undefined,
  max: number | undefined
): 'green' | 'yellow' | 'red' | 'neutral' => {
  if (max === undefined || max === null || max <= 0 || awarded === undefined || awarded === null) {
    return 'neutral';
  }
  if (awarded >= max) return 'green';
  if (awarded === 0) return 'red';
  return 'yellow';
};

// Soft pastel sector colors (adapts via opacity to both light & dark mode)
const SECTOR_COLORS = [
  '#f59e0b', // Amber
  '#3b82f6', // Blue
  '#ec4899', // Pink
  '#10b981', // Emerald
  '#f97316', // Orange
  '#8b5cf6', // Violet
  '#06b6d4', // Cyan
  '#eab308'  // Yellow
];

const GCSE_MATHS_CANONICAL_AXES = [
  'Number',
  'Algebra',
  'Ratio & Proportion',
  'Geometry',
  'Probability',
  'Statistics'
];

const ALEVEL_MATHS_FALLBACK_AXES = [
  'Algebra & Functions',
  'Coordinate Geometry',
  'Sequences & Series',
  'Trigonometry',
  'Calculus',
  'Proof & Vectors'
];

const FRONTEND_RADAR_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'your', 'about',
  'what', 'work', 'out', 'find', 'show', 'give', 'write', 'down', 'total', 'mark', 'marks',
  'question', 'using', 'must', 'state', 'explain', 'describe', 'calculate', 'value', 'number',
  'of', 'in', 'on', 'to', 'by', 'as', 'at', 'is', 'are', 'or', 'an', 'a', 'ao1', 'ao2', 'ao3', 'ao4', 'ao5', 'ao6'
]);

const FRONTEND_RADAR_DOMAIN_KEYWORDS: Array<{ axisPattern: RegExp; textPattern: RegExp }> = [
  {
    axisPattern: /\b(ratio|proportion|rate|scaling|recipe|exchange|compound)\b/i,
    textPattern: /\b(ratio|proportion|ingredient|biscuit|recipe|scale\s+factor|speed|distance|density|pressure|force|area|newtons|exchange\s+rate|best\s+buy|share\s+in|direct(?:ly)?\s+proportional|inverse(?:ly)?\s+proportional|unit\s+price)\b/i
  },
  {
    axisPattern: /\b(probability|chance|tree|venn|set)\b/i,
    textPattern: /\b(probability|probabilit|tree\s+diagram|venn|random|bag|counter|dice|coin|spinner|likely|certain|impossible|mutually\s+exclusive|independent|universal\s+set|complement|intersection|union|outcomes?)\b/i
  },
  {
    axisPattern: /\b(statistics?|data|chart|graph|average|correlation|distribution|hypothesis|regression)\b/i,
    textPattern: /\b(mean|median|mode|range|frequency\s+polygon|scatter\s+graph|histogram|bar\s+chart|pie\s+chart|stem\s+and\s+leaf|box\s+plot|cumulative|interquartile|outlier|correlation|line\s+of\s+best\s+fit|table|rainfall|survey|sample|distribution|binomial|normal|hypothesis|regression|standard\s+deviation)\b/i
  },
  {
    axisPattern: /\b(geometry|shape|measure|angle|trigonomet|vector|circle|coordinate|bearing|transformation)\b/i,
    textPattern: /\b(angle|acute|obtuse|reflex|triangle|circle|radius|diameter|circumference|chord|tangent|cube|cuboid|cylinder|prism|cone|sphere|surface\s+area|volume|perimeter|area|cm\^2|cm\^3|midpoint|coordinates?|plot\s+the\s+point|reflection|rotation|translation|enlargement|bearing|parallel|perpendicular|polygon|pythagoras|sin|cos|tan|trigonomet|vector|congruent|similar|locus|constructions?)\b/i
  },
  {
    axisPattern: /\b(algebra|equation|expression|formula|sequence|function|graph|inequalit|quadrat|simultaneous|indices)\b/i,
    textPattern: /\b(simplify|factorise|factorize|expand|solve|formula|expression|equation|simultaneous|quadratic|linear|nth\s+term|arithmetic\s+sequence|geometric\s+sequence|inequalit|subject\s+of|substitute|substitution|gradient|intercept|y\s*=|graphs?\s+to\s+solve|rearrange|function|inverse\s+function|composite)\b/i
  },
  {
    axisPattern: /\b(number|arithmetic|fraction|decimal|percent|indices|standard\s+form|estimation|factor|multiple|prime|surd|bound)\b/i,
    textPattern: /\b(decimal|percent|percentage|fraction|mixed\s+number|factors?\s+of|multiple|prime|hcf|lcm|estimate|round(?:ed|ing)?|significant\s+figure|sig\s+fig|smallest|largest|order|negative|add|subtract|multiply|divide|sum|product|quotient|indices|power|4\^|square\s+root|cube\s+root|standard\s+form|surd|bounds?|special\s+offer|price|money|£|pence|tickets?\s+sold)\b/i
  },
  {
    axisPattern: /\b(calculus|differentiat|integrat)\b/i,
    textPattern: /\b(differentiat|dy\/dx|derivative|stationary\s+point|turning\s+point|tangent|normal\s+to|integrat|∫|area\s+under|trapezium\s+rule)\b/i
  },
  {
    axisPattern: /\b(kinematics|mechanics|force|motion|moment|newton)\b/i,
    textPattern: /\b(velocity|acceleration|displacement|suvat|projectile|particle|friction|tension|pulley|newton|equilibrium|moment|pivot|impulse|momentum|mass|weight)\b/i
  },
  {
    axisPattern: /\b(cell|organ|biology|bioenerget|enzyme|transport|infection|ecology|genetics|homeostasis)\b/i,
    textPattern: /\b(cell|membrane|nucleus|mitochondria|ribosome|enzyme|substrate|osmosis|diffusion|active\s+transport|mitosis|photosynthesis|respiration|xylem|phloem|artery|vein|pathogen|antibody|vaccine|ecosystem|food\s+web|allele|dna|hormone|insulin|neuron)\b/i
  },
  {
    axisPattern: /\b(atom|bond|mole|quant|rate|equilib|organic|acid|alkali|electro|periodic|energ)\b/i,
    textPattern: /\b(atom|proton|neutron|electron|isotope|ionic|covalent|metallic|mole|molar|titration|ph|acid|alkali|neutralis|electrolysis|exothermic|endothermic|catalyst|equilibrium|alkane|alkene|polymer|fractional\s+distillation|halogens?|noble\s+gas)\b/i
  },
  {
    axisPattern: /\b(energy|circuit|electric|wave|magnet|radioact|nuclear|matter|thermal)\b/i,
    textPattern: /\b(kinetic|potential|joule|watt|voltage|current|resistance|ohm|series|parallel|wavelength|frequency|amplitude|refraction|reflection|magnetic|motor|transformer|alpha|beta|gamma|half-life|density|specific\s+heat)\b/i
  }
];

function tokenizeFrontendRadarText(raw: string): string[] {
  return String(raw || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(tok => tok.length >= 2 && !FRONTEND_RADAR_STOPWORDS.has(tok));
}

function classifyFrontendQuestionAxis(
  text: string,
  axesList: string[],
  counts: Map<string, number>
): string {
  const combinedLower = text.toLowerCase();
  const textTokens = new Set(tokenizeFrontendRadarText(text));

  let bestAxis: string | undefined;
  let bestScore = 0;

  for (const axis of axesList) {
    let score = 0;
    const axisTokens = tokenizeFrontendRadarText(axis);
    for (const tok of axisTokens) {
      if (textTokens.has(tok)) {
        score += 3;
      } else if (tok.length >= 4 && combinedLower.includes(tok.slice(0, Math.min(tok.length, 5)))) {
        score += 1;
      }
    }

    for (const rule of FRONTEND_RADAR_DOMAIN_KEYWORDS) {
      if (rule.axisPattern.test(axis)) {
        const globalRe = new RegExp(rule.textPattern.source, 'gi');
        const matches = text.match(globalRe);
        if (matches) {
          score += Math.min(matches.length, 4) * 2;
        }
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestAxis = axis;
    }
  }

  if (bestAxis && bestScore > 0) return bestAxis;

  // Balanced tie-break: fewest questions assigned so far
  let leastAxis = axesList[0];
  let leastCount = Infinity;
  for (const axis of axesList) {
    const c = counts.get(axis) ?? 0;
    if (c < leastCount) {
      leastCount = c;
      leastAxis = axis;
    }
  }
  return leastAxis;
}

/**
 * Repairs legacy Firestore-persisted `radar` arrays where the old backend prompt
 * omitted full-mark questions (e.g. session `sub-1797765630779-x6s4xd` storing only
 * 6/22 marks on a 54/80 GCSE Maths paper).
 */
function repairIncompleteLegacyRadar(
  radar: RadarPoint[] | undefined,
  score: SummaryV2Payload['score'] | undefined,
  examInfo: SummaryV2Payload['examInfo'],
  level: string | undefined,
  markingContext: any,
  questionBreakdown: SummaryV2Payload['questionBreakdown'],
  detectedQuestion: any
): RadarPoint[] {
  if (!Array.isArray(radar) || radar.length < 3) return radar || [];
  const totalMarks = Number(score?.totalMarks || 0);
  if (totalMarks <= 0) return radar;

  // Never alter strict English AO radars
  if (radar.some(r => /^AO\d\b/i.test(String(r.axis || '').trim()))) return radar;

  const assessedTotal = radar
    .filter(r => r.assessed)
    .reduce((sum, r) => sum + (Number(r.total) || 0), 0);

  // Only repair when saved radar covers < 75% of the paper's total marks
  if (!(assessedTotal > 0 && assessedTotal < totalMarks * 0.75)) {
    return radar;
  }

  // Gather question records with text for deterministic classification
  type RepairQ = { q: string; awarded: number; total: number; text: string };
  const gathered: RepairQ[] = [];

  const ctxResults = markingContext?.questionResults;
  if (Array.isArray(ctxResults) && ctxResults.length > 0) {
    ctxResults.forEach((qr: any, idx: number) => {
      const q = String(qr.number ?? qr.questionNumber ?? qr.q ?? idx + 1).replace(/^Q/i, '').trim();
      const awarded = Number(qr.earnedMarks ?? qr.score?.awardedMarks ?? qr.marks ?? 0);
      const total = Number(qr.totalMarks ?? qr.score?.totalMarks ?? 0);
      const text = [
        qr.databaseQuestionText,
        qr.text,
        qr.questionText,
        qr.extractedQuestionText,
        qr.scheme
      ]
        .filter(Boolean)
        .join(' ');
      if (total > 0) {
        gathered.push({ q, awarded, total, text });
      }
    });
  } else if (Array.isArray(questionBreakdown) && questionBreakdown.length > 0) {
    const paperTextMap = new Map<string, string>();
    const papers = detectedQuestion?.examPapers;
    if (Array.isArray(papers)) {
      papers.forEach((p: any) => {
        (p.questions || []).forEach((pq: any) => {
          const pqNum = String(pq.questionNumber ?? pq.number ?? pq.q ?? '').replace(/^Q/i, '').trim();
          const pqText = [pq.questionText, pq.text, pq.markingScheme].filter(Boolean).join(' ');
          if (pqNum && pqText) {
            paperTextMap.set(pqNum.toLowerCase(), pqText);
          }
        });
      });
    }
    questionBreakdown.forEach((qb) => {
      const q = String(qb.q || '').replace(/^Q/i, '').trim();
      const total = Number(qb.total || 0);
      if (total <= 0) return;
      const text = [paperTextMap.get(q.toLowerCase()), qb.feedback].filter(Boolean).join(' ');
      gathered.push({ q, awarded: Number(qb.awarded || 0), total, text });
    });
  }

  const gatheredTotal = gathered.reduce((s, q) => s + q.total, 0);
  if (gathered.length === 0 || gatheredTotal < totalMarks * 0.8) {
    return radar;
  }

  // Choose canonical axes for Maths or preserve dynamic axes for other subjects
  const subjText = `${examInfo?.subject || ''} ${examInfo?.examCode || ''}`;
  const isALevel = String(level || '').toUpperCase() === 'ALEVEL';
  const existingAxes = radar.map(r => String(r.axis || '').trim()).filter(Boolean);
  const canonicalGcseLower = new Set(GCSE_MATHS_CANONICAL_AXES.map(a => a.toLowerCase()));
  const existingAreGcseMathsSubset = existingAxes.length >= 3 && existingAxes.every(a => canonicalGcseLower.has(a.toLowerCase()));
  const isMaths = /\bmath|1ma1|8300|j560|4ma1|0580|9ma0|8ma0|7357\b/i.test(subjText) || existingAreGcseMathsSubset;

  const axesList = isMaths
    ? (isALevel
        ? (existingAxes.length >= 4 ? existingAxes : ALEVEL_MATHS_FALLBACK_AXES)
        : GCSE_MATHS_CANONICAL_AXES)
    : existingAxes;

  if (axesList.length < 3) return radar;

  const totals = new Map<string, { awarded: number; total: number }>();
  const counts = new Map<string, number>();
  axesList.forEach((axis) => {
    totals.set(axis, { awarded: 0, total: 0 });
    counts.set(axis, 0);
  });

  gathered.forEach((item) => {
    const targetAxis = classifyFrontendQuestionAxis(item.text, axesList, counts);
    const stat = totals.get(targetAxis)!;
    stat.awarded += item.awarded;
    stat.total += item.total;
    counts.set(targetAxis, (counts.get(targetAxis) || 0) + 1);
  });

  const overallPct = Math.round((Number(score?.awardedMarks || 0) / totalMarks) * 100);
  const provisionalPct = Math.min(75, Math.max(40, overallPct || 50));

  const rebuilt: RadarPoint[] = axesList.map((axis) => {
    const stat = totals.get(axis)!;
    const assessed = stat.total > 0;
    return {
      axis,
      awarded: stat.awarded,
      total: stat.total,
      assessed,
      score: assessed ? Math.min(100, Math.max(0, Math.round((stat.awarded / stat.total) * 100))) : provisionalPct
    };
  });

  const assessedOnly = rebuilt.filter(r => r.assessed);
  return assessedOnly.length >= 3 ? assessedOnly : rebuilt;
}

function getMasteryTier(score: number, assessed: boolean): 'tier-high' | 'tier-mid' | 'tier-low' | 'tier-provisional' {
  if (!assessed) return 'tier-provisional';
  if (score >= 75) return 'tier-high';
  if (score >= 50) return 'tier-mid';
  return 'tier-low';
}

function wrapAxisLabel(label: string, maxChars = 13): [string, string] {
  const clean = String(label || '').trim().replace(/\s+/g, ' ');
  if (!clean) return ['', ''];
  if (clean.length <= maxChars) return [clean, ''];

  const words = clean.split(' ');
  if (words.length === 1) {
    return [clean.length > maxChars + 4 ? `${clean.slice(0, maxChars + 2).trimEnd()}…` : clean, ''];
  }

  // Group trailing/leading '&' naturally with neighboring word when possible
  let bestSplit = 1;
  let bestScore = Infinity;
  for (let i = 1; i < words.length; i++) {
    if (words[i] === '&') continue; // Prefer keeping '&' at the end of line 1 or start of line 2 cleanly
    const l1 = words.slice(0, i).join(' ');
    const l2 = words.slice(i).join(' ');
    const imbalance = Math.abs(l1.length - l2.length);
    const overflow = Math.max(0, l1.length - maxChars) + Math.max(0, l2.length - maxChars);
    const score = overflow * 4 + imbalance;
    if (score < bestScore) {
      bestScore = score;
      bestSplit = i;
    }
  }

  const line1 = words.slice(0, bestSplit).join(' ');
  const line2Raw = words.slice(bestSplit).join(' ');
  const line2 = line2Raw.length > maxChars + 5
    ? `${line2Raw.slice(0, maxChars + 3).trimEnd()}…`
    : line2Raw;
  return [line1, line2];
}

const TopicRadarChart: React.FC<{ data: RadarPoint[] }> = ({ data }) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const gradientId = `tmua-radar-grad-${useId().replace(/:/g, '')}`;

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateWidth = (w: number) => {
      if (w > 0) setContainerWidth(Math.round(w));
    };
    updateWidth(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateWidth(entry.contentRect.width);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const normalizedData = useMemo(() => {
    return data.map((d) => {
      const score = d.assessed && d.total > 0
        ? Math.min(100, Math.max(0, Math.round((d.awarded / d.total) * 100)))
        : Math.min(100, Math.max(0, Math.round(d.score || 0)));
      const tier = getMasteryTier(score, d.assessed);
      return { ...d, score, tier };
    });
  }, [data]);

  const isCompactRadar = containerWidth > 0 && containerWidth < 440;
  const width = isCompactRadar ? 220 : 380;
  const height = isCompactRadar ? 220 : 304;
  const cx = width / 2;
  const cy = height / 2;
  const radius = isCompactRadar ? 82 : 104;
  const levels = [0.25, 0.5, 0.75, 1.0];
  const n = normalizedData.length || 6;

  const getPoint = (index: number, ratio: number) => {
    // Start at top (-90 deg)
    const angle = (Math.PI * 2 * index) / n - Math.PI / 2;
    return {
      x: cx + radius * ratio * Math.cos(angle),
      y: cy + radius * ratio * Math.sin(angle),
      angle
    };
  };

  // Sector background wedges
  const sectorPaths = useMemo(() => {
    return normalizedData.map((_, i) => {
      const nextI = (i + 1) % n;
      const p1 = getPoint(i, 1);
      const p2 = getPoint(nextI, 1);
      return {
        d: `M ${cx} ${cy} L ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)} Z`,
        color: SECTOR_COLORS[i % SECTOR_COLORS.length]
      };
    });
  }, [normalizedData, n, cx, cy, radius]);

  // Data polygon & label anchor points
  const dataPoints = useMemo(() => {
    return normalizedData.map((d, i) => {
      const ratio = Math.max(0.06, Math.min(1, d.score / 100));
      const pt = getPoint(i, ratio);
      const [line1, line2] = wrapAxisLabel(d.axis, 13);
      const angle = pt.angle;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      const labelRx = radius + 14;
      let labelRy = radius + 16;
      if (sin < -0.75) {
        labelRy = line2 ? radius + 24 : radius + 18;
      } else if (sin > 0.75) {
        labelRy = line2 ? radius + 19 : radius + 16;
      }

      const labelX = cx + labelRx * cos;
      const labelY = cy + labelRy * sin;
      const badgePt = getPoint(i, 97 / radius);

      return {
        ...pt,
        labelX,
        labelY,
        badgeX: badgePt.x,
        badgeY: badgePt.y,
        line1,
        line2,
        color: SECTOR_COLORS[i % SECTOR_COLORS.length],
        item: d
      };
    });
  }, [normalizedData, n, cx, cy, radius]);

  const polygonPointsStr = dataPoints.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const hasProvisional = normalizedData.some(d => !d.assessed);

  const toggleActive = (idx: number) => {
    setActiveIndex((prev) => (prev === idx ? null : idx));
  };

  return (
    <div
      ref={wrapperRef}
      className={`tmua-radar-wrapper ${isCompactRadar ? 'is-compact' : ''}`}
      onMouseLeave={() => setActiveIndex(null)}
    >
      <div className="tmua-radar-header">
        <div className="tmua-section-label">MASTERY BY TOPIC</div>
        <div className="tmua-radar-legend">
          <span className="legend-item">
            <span className="legend-dot solid" /> Assessed
          </span>
          {hasProvisional && (
            <span className="legend-item">
              <span className="legend-dot hollow" /> Provisional
            </span>
          )}
        </div>
      </div>

      <div className={`tmua-radar-body ${isCompactRadar ? 'is-compact' : ''}`}>
        <div className="tmua-radar-chart-pane">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className={`tmua-radar-svg ${isCompactRadar ? 'is-compact' : ''}`}
            role="img"
            aria-label="Mastery by topic radar chart"
          >
            <defs>
              <radialGradient id={gradientId} cx="50%" cy="50%" r="55%">
                <stop offset="0%" className="tmua-radar-grad-inner" />
                <stop offset="100%" className="tmua-radar-grad-outer" />
              </radialGradient>
            </defs>

            {/* Subtle colored sector wedges */}
            {sectorPaths.map((s, idx) => (
              <path
                key={idx}
                d={s.d}
                fill={s.color}
                className={`tmua-radar-sector ${activeIndex === idx ? 'is-active' : ''}`}
              />
            ))}

            {/* Concentric web polygons */}
            {levels.map((lvl, lIdx) => {
              const pts = normalizedData.map((_, i) => {
                const p = getPoint(i, lvl);
                return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
              }).join(' ');
              return (
                <polygon
                  key={lIdx}
                  points={pts}
                  fill="none"
                  className={`tmua-radar-grid-ring ${lvl === 1 ? 'outer' : ''}`}
                />
              );
            })}

            {/* Axis spokes */}
            {normalizedData.map((_, i) => {
              const end = getPoint(i, 1);
              return (
                <line
                  key={i}
                  x1={cx}
                  y1={cy}
                  x2={end.x.toFixed(1)}
                  y2={end.y.toFixed(1)}
                  className={`tmua-radar-spoke ${activeIndex === i ? 'is-active' : ''}`}
                />
              );
            })}

            {/* Subtle 50% and 100% scale ticks along the top spoke (full mode only) */}
            {!isCompactRadar && (
              <>
                <text
                  x={cx + 5}
                  y={cy - radius * 0.5 + 3}
                  className="tmua-radar-scale-tick"
                >
                  50%
                </text>
                <text
                  x={cx + 5}
                  y={cy - radius + 8}
                  className="tmua-radar-scale-tick"
                >
                  100%
                </text>
              </>
            )}

            {/* Filled Mastery Polygon */}
            <polygon
              points={polygonPointsStr}
              fill={`url(#${gradientId})`}
              className={`tmua-radar-area ${hasProvisional ? 'has-provisional' : ''}`}
            />

            {/* Vertex Dots (Solid for assessed, Hollow for provisional) */}
            {dataPoints.map((p, i) => {
              const isActive = activeIndex === i;
              return (
                <g
                  key={i}
                  className="tmua-radar-vertex-group"
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => toggleActive(i)}
                >
                  {isActive && (
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={isCompactRadar ? 9 : 10}
                      fill={p.color}
                      opacity={0.25}
                    />
                  )}
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={isActive ? (isCompactRadar ? 4.8 : 5.5) : (p.item.assessed ? 4.2 : 3.6)}
                    className={`${p.item.assessed ? 'tmua-dot-solid' : 'tmua-dot-hollow'} ${isActive ? 'is-active' : ''}`}
                    style={p.item.assessed && isActive ? { fill: p.color } : undefined}
                  >
                    <title>
                      {p.item.axis}: {p.item.assessed ? `${p.item.awarded}/${p.item.total} (${p.item.score}%)` : 'Not assessed in this upload (provisional)'}
                    </title>
                  </circle>
                </g>
              );
            })}

            {/* Labels (Full mode) OR Numbered Badges (Compact mobile left-right mode) */}
            {isCompactRadar ? (
              dataPoints.map((p, i) => {
                const isActive = activeIndex === i;
                return (
                  <g
                    key={i}
                    className="tmua-radar-badge-group"
                    onMouseEnter={() => setActiveIndex(i)}
                    onClick={() => toggleActive(i)}
                  >
                    <circle
                      cx={p.badgeX}
                      cy={p.badgeY}
                      r={isActive ? 11 : 10}
                      fill={p.color}
                      className={`tmua-radar-badge-circle ${isActive ? 'is-active' : ''}`}
                    />
                    <text
                      x={p.badgeX}
                      y={p.badgeY + 0.5}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      className="tmua-radar-badge-text"
                    >
                      {i + 1}
                    </text>
                  </g>
                );
              })
            ) : (
              dataPoints.map((p, i) => {
                const cos = Math.cos(p.angle);
                const sin = Math.sin(p.angle);
                const textAnchor = cos > 0.25 ? 'start' : cos < -0.25 ? 'end' : 'middle';
                const isActive = activeIndex === i;
                const firstDy = p.line2
                  ? (sin > 0.65 ? '-0.5em' : sin < -0.65 ? '-1.0em' : '-0.75em')
                  : (sin < -0.65 ? '-0.4em' : '-0.15em');

                return (
                  <text
                    key={i}
                    x={p.labelX}
                    y={p.labelY}
                    textAnchor={textAnchor}
                    dominantBaseline="middle"
                    className={`tmua-radar-label ${p.item.assessed ? 'assessed' : 'provisional'} ${isActive ? 'is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(i)}
                    onClick={() => toggleActive(i)}
                  >
                    <tspan x={p.labelX} dy={firstDy}>{p.line1}</tspan>
                    {p.line2 && <tspan x={p.labelX} dy="1.15em">{p.line2}</tspan>}
                    <tspan
                      x={p.labelX}
                      dy="1.22em"
                      className={`tmua-radar-pct ${p.item.tier}`}
                    >
                      {p.item.assessed ? `${p.item.score}%` : 'Est.'}
                    </tspan>
                  </text>
                );
              })
            )}
          </svg>
        </div>

        {/* Synchronized Topic Breakdown Pane */}
        <div className="tmua-radar-breakdown" role="list" aria-label="Topic scores breakdown">
          {dataPoints.map((p, i) => {
            const isActive = activeIndex === i;
            return (
              <div
                key={i}
                role="listitem"
                tabIndex={0}
                className={`tmua-radar-row ${p.item.tier} ${isActive ? 'active' : ''}`}
                title={
                  p.item.assessed
                    ? `${p.item.axis}: ${p.item.awarded}/${p.item.total} (${p.item.score}%)`
                    : `${p.item.axis}: Provisional estimate`
                }
                onMouseEnter={() => setActiveIndex(i)}
                onFocus={() => setActiveIndex(i)}
                onBlur={() => setActiveIndex(null)}
                onClick={() => toggleActive(i)}
              >
                <div className="tmua-radar-row-top">
                  <div className="tmua-radar-row-label-group">
                    {isCompactRadar ? (
                      <span
                        className="tmua-radar-index-badge"
                        style={{ backgroundColor: p.color }}
                      >
                        {i + 1}
                      </span>
                    ) : (
                      <span
                        className="tmua-radar-topic-dot"
                        style={{ backgroundColor: p.color }}
                      />
                    )}
                    <span className="tmua-radar-topic-name">{p.item.axis}</span>
                  </div>
                  <div className="tmua-radar-row-scores">
                    {p.item.assessed && p.item.total > 0 && (
                      <span className="tmua-radar-topic-marks">
                        {p.item.awarded}/{p.item.total}
                      </span>
                    )}
                    <span className={`tmua-radar-topic-pct ${p.item.tier}`}>
                      {p.item.assessed ? `${p.item.score}%` : 'Est.'}
                    </span>
                  </div>
                </div>
                <div className="tmua-radar-bar-track" aria-hidden="true">
                  <div
                    className={`tmua-radar-bar-fill ${p.item.tier}`}
                    style={{ width: `${Math.max(p.item.assessed ? 3 : 0, Math.min(100, p.item.score))}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export const PerformanceSummaryPanel: React.FC<PerformanceSummaryPanelProps> = ({
  rawSummary,
  MarkdownMathRenderer,
  detectedQuestion,
  markingContext,
  onQuestionClick,
  activeQuestionId: propActiveQuestionId,
  compactHeroMode = false,
  sessionId,
  messageId
}) => {
  const [showSchemeModal, setShowSchemeModal] = useState(false);
  const [isHandwritingExpanded, setIsHandwritingExpanded] = useState(false);
  const [rewriteStates, setRewriteStates] = useState<
    Record<string, { loading?: boolean; error?: string; data?: { originalQuote: string; upgradedVersion: string; explanation?: string } }>
  >({});

  const handleGenerateRewrite = async (qc: QuestionCoachingItem, cardKey: string) => {
    setRewriteStates(prev => ({ ...prev, [cardKey]: { loading: true } }));
    try {
      const resp = await apiClient.post('/api/marking/upgrade-rewrite', {
        questionText: qc.coachingContext?.questionText || '',
        studentWork: qc.coachingContext?.studentWork || '',
        nextLevelGap: qc.coaching?.nextLevelGap || '',
        rationale: qc.coaching?.rationale || '',
        subject: qc.coachingContext?.subject || activeV2?.examInfo?.subject || '',
        maxMarks: qc.maxMarks,
        awardedMarks: qc.awardedMarks,
        sessionId,
        messageId,
        questionNumber: qc.q
      });
      const data = resp?.data?.upgradeRewrite;
      if (data?.originalQuote && data?.upgradedVersion) {
        setRewriteStates(prev => ({ ...prev, [cardKey]: { loading: false, data } }));
      } else {
        setRewriteStates(prev => ({ ...prev, [cardKey]: { loading: false, error: 'Could not generate rewrite right now.' } }));
      }
    } catch {
      setRewriteStates(prev => ({ ...prev, [cardKey]: { loading: false, error: 'Could not generate rewrite right now.' } }));
    }
  };
  let contextActiveQuestionId: string | null = null;
  try {
    const markingPage = useMarkingPage();
    contextActiveQuestionId = markingPage?.activeQuestionId || null;
  } catch (_) {
    // Safe fallback if rendered outside MarkingPageProvider
  }
  const effectiveActiveQuestionId = propActiveQuestionId ?? contextActiveQuestionId;

  const parsedV2 = useMemo<SummaryV2Payload | null>(() => {
    if (!rawSummary || typeof rawSummary !== 'string') return null;
    const trimmed = rawSummary.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj._type === 'AI_SUMMARY_V2') {
        return obj as SummaryV2Payload;
      }
    } catch (_) {}
    return null;
  }, [rawSummary]);

  const [selectedPaperTab, setSelectedPaperTab] = useState<number>(0);

  const summaryTabs = useMemo(() => {
    if (!parsedV2?.paperSummaries || parsedV2.paperSummaries.length <= 1) return [];
    if (parsedV2.hasCombinedOverview === false) {
      return parsedV2.paperSummaries.map(p => ({
        label: p.label,
        payload: p.summary
      }));
    }
    const overallGradeTag = parsedV2.grading?.grade && parsedV2.grading.grade !== 'N/A'
      ? ` (${parsedV2.grading.grade})`
      : '';
    return [
      {
        label: `Overall: ${parsedV2.score.awardedMarks}/${parsedV2.score.totalMarks}${overallGradeTag}`,
        payload: parsedV2
      },
      ...parsedV2.paperSummaries.map(p => ({
        label: p.label,
        payload: p.summary
      }))
    ];
  }, [parsedV2]);

  const activeV2 = useMemo<SummaryV2Payload | null>(() => {
    if (!parsedV2) return null;
    if (summaryTabs.length > 0) {
      const safeIdx = Math.min(selectedPaperTab, summaryTabs.length - 1);
      return summaryTabs[safeIdx]?.payload || parsedV2;
    }
    return parsedV2;
  }, [parsedV2, summaryTabs, selectedPaperTab]);

  // Collect mark scheme entries:
  // 1) Official / user-uploaded per-question markingScheme text when available (never leaking internal prompts)
  // 2) Fallback for non-official / General Mark Scheme multi-question papers (2+ Qs)
  const isInternalPromptText = (text: string): boolean =>
    /\[GENERIC_[A-Z_]+\]|\[INSTRUCTION\]|CHIEF EXAMINER|RAW OCR BLOCKS|\[SUB-QUESTION BUDGETS\]/i.test(text);

  const { items: schemeQuestions, hasCriteria: hasSchemeCriteria } = useMemo<{
    items: Array<{ q: string; marks?: number; awarded?: number; scheme: string; paperTitle?: string }>;
    hasCriteria: boolean;
  }>(() => {
    const papers = detectedQuestion?.examPapers;
    const withSchemeText: Array<{ q: string; marks?: number; awarded?: number; scheme: string; paperTitle?: string }> = [];
    if (Array.isArray(papers)) {
      papers.forEach((p: any) => {
        (p.questions || []).forEach((q: any, idx: number) => {
          const schemeText = typeof q?.markingScheme === 'string' ? q.markingScheme.trim() : '';
          if (schemeText && !isInternalPromptText(schemeText)) {
            const rawNum = q.questionNumber ?? q.number ?? q.q ?? String(idx + 1);
            withSchemeText.push({
              q: String(rawNum).replace(/^Q/i, '').trim() || String(idx + 1),
              marks: Number(q.marks) || 0,
              scheme: schemeText,
              paperTitle: p.paperTitle || [p.examBoard, p.examCode, p.examSeries].filter(Boolean).join(' ')
            });
          }
        });
      });
    }
    if (withSchemeText.length > 0) {
      return { items: withSchemeText, hasCriteria: true };
    }

    // Fallback for non-official / General Mark Scheme multi-question papers (e.g. 51 / 112)
    const breakdown = activeV2?.questionBreakdown;
    if (Array.isArray(breakdown) && breakdown.length >= 2) {
      return {
        items: breakdown.map((qb, idx) => ({
          q: String(qb.q || idx + 1).replace(/^Q/i, '').trim() || String(idx + 1),
          marks: Number(qb.total) || 0,
          awarded: Number(qb.awarded) || 0,
          scheme: ''
        })),
        hasCriteria: false
      };
    }

    const ctxResults = markingContext?.questionResults;
    if (Array.isArray(ctxResults) && ctxResults.length >= 2) {
      let anyRealScheme = false;
      const mapped = ctxResults.map((qr: any, idx: number) => {
        const rawNum = qr.number ?? qr.questionNumber ?? qr.q ?? String(idx + 1);
        const cleanNum = String(rawNum).replace(/^Q/i, '').trim() || String(idx + 1);
        const rawScheme = typeof qr.scheme === 'string' ? qr.scheme.trim() : '';
        const safeScheme = rawScheme && qr.hasScheme !== false && !isInternalPromptText(rawScheme) ? rawScheme : '';
        if (safeScheme) anyRealScheme = true;
        return {
          q: cleanNum,
          marks: Number(qr.totalMarks ?? qr.score?.totalMarks ?? 0),
          awarded: Number(qr.earnedMarks ?? qr.score?.awardedMarks ?? qr.marks ?? 0),
          scheme: safeScheme
        };
      });
      return { items: mapped, hasCriteria: anyRealScheme };
    }

    if (Array.isArray(papers)) {
      const fallbackQs: Array<{ q: string; marks?: number; scheme: string }> = [];
      papers.forEach((p: any) => {
        (p.questions || []).forEach((q: any, idx: number) => {
          const rawNum = q.questionNumber ?? q.number ?? q.q ?? String(idx + 1);
          fallbackQs.push({
            q: String(rawNum).replace(/^Q/i, '').trim() || String(idx + 1),
            marks: Number(q.marks) || 0,
            scheme: ''
          });
        });
      });
      if (fallbackQs.length >= 2) {
        return { items: fallbackQs, hasCriteria: false };
      }
    }

    return { items: [], hasCriteria: false };
  }, [detectedQuestion, activeV2, markingContext]);

  // Sort grade boundaries descending (highest grade 9 / A* on the left, matching original database table)
  const sortedBoundariesDesc = useMemo(() => {
    if (!activeV2?.grading?.boundaries) return [];
    return Object.entries(activeV2.grading.boundaries)
      .map(([g, mark]) => ({ grade: g, mark: Number(mark) }))
      .filter(b => !isNaN(b.mark))
      .sort((a, b) => b.mark - a.mark);
  }, [activeV2]);

  // Strategy 1 Initial Default (Single-Expand Accordion)
  const [expandedQuestionKey, setExpandedQuestionKey] = useState<string | null>(() =>
    getDefaultExpandedKey(activeV2?.questionCoaching || [])
  );

  useEffect(() => {
    if (activeV2?.questionCoaching && activeV2.questionCoaching.length > 0) {
      setExpandedQuestionKey(prev => prev ?? getDefaultExpandedKey(activeV2.questionCoaching!));
    }
  }, [activeV2]);

  // Sync When User Clicks Top QUESTION BREAKDOWN Ribbon or Focus Next Chips
  useEffect(() => {
    if (!effectiveActiveQuestionId || !activeV2?.questionCoaching) return;
    const normActive = String(effectiveActiveQuestionId).replace(/^Q/i, '').trim().toLowerCase();
    const match = activeV2.questionCoaching.find(
      qc => String(qc.q).replace(/^Q/i, '').trim().toLowerCase() === normActive
    );
    if (match) {
      setExpandedQuestionKey(String(match.q));
    }
  }, [effectiveActiveQuestionId, activeV2]);

  const effectiveRadar = useMemo(() => {
    if (!activeV2) return [];
    return repairIncompleteLegacyRadar(
      activeV2.radar,
      activeV2.score,
      activeV2.examInfo,
      activeV2.level,
      markingContext,
      activeV2.questionBreakdown,
      detectedQuestion
    );
  }, [activeV2, markingContext, detectedQuestion]);

  // Fallback for legacy markdown sessions
  if (!activeV2) {
    return (
      <div className="ai-performance-summary">
        <div className="ai-performance-summary-content">
          <MarkdownMathRenderer
            content={rawSummary}
            className="chat-message-renderer"
            options={{ throwOnError: false, errorColor: '#cc0000' }}
          />
        </div>
        <hr className="summary-separator" />
      </div>
    );
  }

  const {
    examInfo,
    markingSource,
    questionBreakdown,
    score,
    grading,
    radar,
    mastered,
    focusNext,
    headline,
    tooDenseWarning,
    questionCoaching,
    handwriting,
    photoQuality
  } = activeV2;

  const showHandwritingCard = Boolean(handwriting && !handwriting.isTyped);
  const handwritingIssues = Array.isArray(handwriting?.issues) ? handwriting!.issues : [];
  const hasHandwritingDetails = Boolean(
    showHandwritingCard &&
    handwriting &&
    (handwritingIssues.length > 0 || (handwriting.rating !== 'clear' && handwriting.tip))
  );
  const showPhotoQualitySubline = Boolean(photoQuality && !photoQuality.isDigitalPdf);
  const photoQualityIssues = Array.isArray(photoQuality?.issues) ? photoQuality!.issues : [];
  const hasPhotoQualityIssues = Boolean(
    showPhotoQualitySubline &&
    photoQuality &&
    (photoQuality.rating !== 'good' || photoQualityIssues.length > 0)
  );
  const hasClarityCardDetails = Boolean(hasHandwritingDetails || hasPhotoQualityIssues);
  const showClarityCard = Boolean(showHandwritingCard || hasPhotoQualityIssues);

  const toggleHandwritingPanel = () => {
    if (!hasClarityCardDetails) return;
    setIsHandwritingExpanded(prev => {
      const next = !prev;
      if (next) {
        engagementTracker.recordHandwritingPanelOpen();
      }
      return next;
    });
  };

  const hasRecognizedExamInfo = Boolean(
    examInfo &&
    !examInfo.isModified &&
    examInfo.examBoard &&
    !/^(unknown|n\/a)$/i.test(String(examInfo.examBoard)) &&
    sanitizePaperCodeForDisplay(examInfo.examCode) &&
    !/^(generic question|unknown|n\/a)$/i.test(sanitizePaperCodeForDisplay(examInfo.examCode))
  );
  const isGeneralEstimatedOnly =
    grading?.boundariesSource === 'estimated' &&
    !hasRecognizedExamInfo &&
    (!markingSource?.type || markingSource.type === 'general');
  const isPastPaperWithBoundaries = sortedBoundariesDesc.length > 0 && !isGeneralEstimatedOnly;
  const maxBoundaryMark = sortedBoundariesDesc[0]?.mark || 0;
  const isPartialPaper =
    (isPastPaperWithBoundaries && score.totalMarks > 0 && score.totalMarks < maxBoundaryMark * 0.65) ||
    grading?.grade === 'Partial Paper';
  const isFullMarksOverall = score.totalMarks > 0 && score.awardedMarks >= score.totalMarks;

  // 3-tier adaptive layout: Compact (1 Q) | Standard (2-5 Qs or partial) | Full (6+ Qs or full paper)
  const summaryTier: 'compact' | 'standard' | 'full' =
    score.questionsTotal <= 1 && (!isPastPaperWithBoundaries || isPartialPaper)
      ? 'compact'
      : (score.questionsTotal <= 5 && (!isPastPaperWithBoundaries || isPartialPaper))
        ? 'standard'
        : 'full';

  // Only show Radar Chart when >= 3 distinct axes are actually assessed (prevents fake 5-provisional hexagons)
  const assessedRadarCount = effectiveRadar.filter(r => r.assessed).length;
  const showRadarChart = summaryTier !== 'compact' && effectiveRadar.length >= 3 && assessedRadarCount >= 3;

  // Resolve marking source provenance badge:
  // - `label`: full exam meta for modal & tooltip (e.g. "CIE Biology 0610/41 (May/June 2026)")
  // - `shortLabel`: compact identifier for the single-line header pill (e.g. "CIE 0610/41")
  const resolvedSource = (() => {
    const cleanCode = sanitizePaperCodeForDisplay(examInfo?.examCode);
    const shortSubj = shortenSubjectForDisplay(examInfo?.subject);
    const seriesStr = examInfo?.examSeries && !/^(n\/a|unknown|general)$/i.test(examInfo.examSeries)
      ? ` (${examInfo.examSeries})`
      : '';
    const formattedExamMeta = [examInfo?.examBoard, shortSubj, cleanCode]
      .filter(v => v && !/^(unknown|n\/a|generic question)$/i.test(String(v)))
      .join(' ');
    const compactExamMeta = [examInfo?.examBoard, cleanCode]
      .filter(v => v && !/^(unknown|n\/a|generic question)$/i.test(String(v)))
      .join(' ');

    if (markingSource?.type) {
      if (markingSource.type === 'official' && formattedExamMeta) {
        return {
          ...markingSource,
          label: `${formattedExamMeta}${seriesStr}`.trim(),
          shortLabel: compactExamMeta || formattedExamMeta
        };
      }
      if (markingSource.type === 'modified' && formattedExamMeta) {
        return {
          ...markingSource,
          label: formattedExamMeta,
          shortLabel: compactExamMeta || formattedExamMeta
        };
      }
      return {
        ...markingSource,
        shortLabel: markingSource.fileName || markingSource.label || ''
      };
    }
    if (examInfo?.isModified) {
      return {
        type: 'modified' as const,
        label: formattedExamMeta || 'Official Scheme',
        shortLabel: compactExamMeta || 'Official Scheme'
      };
    }
    if (
      examInfo?.examBoard &&
      !/^(unknown|n\/a)$/i.test(examInfo.examBoard) &&
      cleanCode &&
      !/^(generic question|unknown|n\/a)$/i.test(cleanCode)
    ) {
      return {
        type: 'official' as const,
        label: `${formattedExamMeta}${seriesStr}`.trim(),
        shortLabel: compactExamMeta || formattedExamMeta
      };
    }
    return {
      type: 'general' as const,
      label: 'General Mark Scheme',
      shortLabel: 'General Scheme'
    };
  })();

  // Compute Next Grade Gap for full papers (replaces duplicate Grade Achieved / Predicted Grade boxes)
  const nextGradeTarget = (() => {
    if (!isPastPaperWithBoundaries || isPartialPaper) return null;
    const higherBoundaries = sortedBoundariesDesc.filter(b => b.mark > score.awardedMarks);
    if (higherBoundaries.length === 0) {
      return { isTopGrade: true, marksNeeded: 0, nextGrade: sortedBoundariesDesc[0]?.grade || '' };
    }
    const closestHigher = higherBoundaries[higherBoundaries.length - 1];
    return {
      isTopGrade: false,
      marksNeeded: closestHigher.mark - score.awardedMarks,
      nextGrade: closestHigher.grade
    };
  })();

  // Filter out filler Focus Next on 100% scores
  const visibleFocusNext = isFullMarksOverall ? [] : (focusNext || []);

  let proratedGradeStr: string | null = null;
  if (isPartialPaper && sortedBoundariesDesc.length > 0) {
    // If boundaries are already scaled to the uploaded partial total (e.g. 28 <= 33),
    // compare raw awardedMarks directly; only prorate onto fullPaperMax when boundaries
    // represent a full exam paper strictly larger than score.totalMarks (e.g. 68 > 33).
    const boundariesAlreadyScaledToUpload = score.totalMarks > 0 && maxBoundaryMark <= score.totalMarks;
    const comparableMark = boundariesAlreadyScaledToUpload
      ? score.awardedMarks
      : Math.round((score.percentage / 100) * (maxBoundaryMark > 100 ? 160 : (maxBoundaryMark > 45 ? 80 : 100)));
    const matchedBoundary = sortedBoundariesDesc.find(b => comparableMark >= b.mark);
    if (matchedBoundary) {
      proratedGradeStr = `Grade ${matchedBoundary.grade}`;
    } else if (boundariesAlreadyScaledToUpload) {
      proratedGradeStr = 'U';
    }
  }

  const rawGradeAchieved = grading?.grade || 'N/A';
  const rawPredictedGrade = grading?.predictedGrade || 'N/A';

  const gradeAchieved = isPartialPaper
    ? 'Partial Paper'
    : (rawGradeAchieved || 'N/A');

  const predictedGrade = isPartialPaper
    ? (proratedGradeStr ? `~${proratedGradeStr}` : (rawPredictedGrade && rawPredictedGrade !== 'N/A' && rawPredictedGrade.startsWith('~') ? rawPredictedGrade : 'N/A'))
    : (rawPredictedGrade || 'N/A');

  const hasAchievedGrade = gradeAchieved !== 'N/A' && gradeAchieved !== 'Partial Paper';

  const formatSummaryQuestionChip = (qStr: string): string => {
    const clean = String(qStr).replace(/^Q/i, '').trim();
    const multiMatch = clean.match(/^(P\d+)[·.\-]Q?(.+)$/i);
    if (multiMatch) {
      return `${multiMatch[1].toUpperCase()}.Q${multiMatch[2]}`;
    }
    return `Q${clean}`;
  };

  const scrollToCoachingCard = (qNum: string) => {
    const clean = String(qNum).replace(/^Q/i, '');
    const el = document.getElementById(`coaching-card-q${clean}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };

  const boundaryProvenanceText = (() => {
    if (!isPastPaperWithBoundaries) return '';
    if (grading?.boundariesSource === 'estimated') {
      const seriesText = (examInfo?.examSeries || '').trim();
      const yearMatch = seriesText.match(/\b(20\d{2})\b/);
      const seriesYear = yearMatch ? parseInt(yearMatch[1], 10) : null;
      const currentYear = new Date().getFullYear();
      const seriesLabel = seriesText ? `${seriesText} ` : '';
      if (seriesYear !== null && seriesYear < currentYear) {
        return `Estimated boundaries (official ${seriesLabel}boundaries not in database)`;
      }
      if (seriesYear !== null && seriesYear >= currentYear) {
        return `Estimated boundaries (official ${seriesLabel}boundaries not yet published)`;
      }
      return `Estimated boundaries (official boundaries not available)`;
    }
    const sourceMeta = [examInfo?.examBoard, examInfo?.examSeries].filter(Boolean).join(' ');
    return sourceMeta ? `Source: Official ${sourceMeta} Grade Boundaries` : 'Source: Official Grade Boundaries';
  })();

  const sourceLabelText =
    resolvedSource.type === 'official'
      ? 'Marked with Official Mark Scheme'
      : resolvedSource.type === 'user_uploaded'
        ? 'Marked with Your Mark Scheme'
        : resolvedSource.type === 'modified'
          ? 'Marked with Official Scheme (Modified)'
          : 'Marked with General Mark Scheme';

  const schemeChipCode =
    resolvedSource.type === 'user_uploaded'
      ? (resolvedSource.fileName || resolvedSource.shortLabel || '')
      : resolvedSource.type === 'general'
        ? ''
        : (resolvedSource.shortLabel || '');

  const showSchemeChip = Boolean(schemeChipCode) || schemeQuestions.length > 0;

  const headerBadgeTooltip =
    resolvedSource.type === 'official'
      ? `Marked against Official Mark Scheme: ${resolvedSource.label}${schemeQuestions.length > 0 ? ' — Click to view scheme' : ''}`
      : resolvedSource.type === 'user_uploaded'
        ? `Marked using your uploaded mark scheme: ${resolvedSource.fileName || resolvedSource.label}${schemeQuestions.length > 0 ? ' — Click to view scheme' : ''}`
        : resolvedSource.type === 'modified'
          ? `Marked against official scheme adapted for modified questions (${resolvedSource.label})`
          : 'Marked with AI General Mark Scheme';

  const appliedInstructions = activeV2?.appliedInstructions || parsedV2?.appliedInstructions;

  // Nano Banana Compact Hero Lead-In for 1–3 image non-essay Science / Maths quick checks
  if (compactHeroMode && (!questionCoaching || questionCoaching.length === 0)) {
    const pct = score.percentage ?? (score.totalMarks > 0 ? Math.round((score.awardedMarks / score.totalMarks) * 100) : 0);
    const pillTone = pct >= 99 ? 'full' : pct >= 60 ? 'partial' : 'low';
    const hasUncovered = Array.isArray(resolvedSource.uncoveredQuestions) && resolvedSource.uncoveredQuestions.length > 0;
    return (
      <div className="banana-lead-in">
        <span className={`banana-lead-score tone-${pillTone}`}>
          {score.awardedMarks}/{score.totalMarks}
          <span className="banana-lead-pct"> · {pct}%</span>
        </span>
        <span className="banana-lead-text">
          {headline || (pct >= 99 ? 'Full marks achieved.' : 'Review the marked steps below.')}
        </span>
        {resolvedSource.type !== 'general' && schemeChipCode && (
          <span className="banana-lead-source" title={headerBadgeTooltip}>
            {schemeChipCode}
          </span>
        )}
        {appliedInstructions?.summary && (
          <span
            className="banana-lead-source"
            title={appliedInstructions.raw || appliedInstructions.summary}
          >
            {appliedInstructions.summary}
          </span>
        )}
        {hasUncovered && (
          <span
            className="banana-lead-source"
            style={{ color: '#fbbf24' }}
            title={`Not in uploaded scheme (graded with AI marking scheme): ${resolvedSource.uncoveredQuestions!.map(q => `Q${q}`).join(', ')}`}
          >
            {resolvedSource.uncoveredQuestions!.map(q => `Q${q}`).join(', ')}: AI marking scheme
          </span>
        )}
      </div>
    );
  }

  return (
    <div className={`tmua-summary-card tier-${summaryTier}`}>
      {/* Single-Line Split Header (desktop/split) / Clean 2-Line Stack (mobile ≤480px) */}
      <div className="tmua-summary-header">
        <div className="tmua-summary-title">
          <Sparkles size={15} className="tmua-sparkle-icon" />
          <span className="summary-title-desktop">AI PERFORMANCE SUMMARY</span>
          <span className="summary-title-compact">SUMMARY</span>
        </div>

        <div className="tmua-header-provenance">
          <span
            className={`tmua-source-label source-${resolvedSource.type}`}
            title={headerBadgeTooltip}
          >
            {resolvedSource.type === 'user_uploaded'
              ? <FileCheck2 size={13} className="tmua-source-icon" />
              : resolvedSource.type !== 'general'
                ? <ShieldCheck size={13} className="tmua-source-icon" />
                : null}
            <span className="tmua-source-label-text">{sourceLabelText}</span>
          </span>

          {showSchemeChip && (
            schemeQuestions.length > 0 ? (
              <button
                type="button"
                className="tmua-scheme-chip clickable"
                onClick={() => {
                  engagementTracker.recordMarkSchemeModalOpen();
                  setShowSchemeModal(true);
                }}
                title={headerBadgeTooltip}
                aria-label={`View mark scheme${schemeChipCode ? ` for ${schemeChipCode}` : ''}`}
              >
                <span className="tmua-scheme-chip-code">{schemeChipCode || 'Breakdown'}</span>
                <ChevronRight size={12} className="tmua-scheme-chip-chevron" />
              </button>
            ) : (
              <span className="tmua-scheme-chip" title={headerBadgeTooltip}>
                <span className="tmua-scheme-chip-code">{schemeChipCode}</span>
              </span>
            )
          )}
        </div>
      </div>

      {/* Marking Basis Trust Strip: Applied Instructions & Partial Uploaded Scheme Disclosure */}
      {(appliedInstructions?.summary || (Array.isArray(resolvedSource.uncoveredQuestions) && resolvedSource.uncoveredQuestions.length > 0)) && (
        <div
          className="tmua-marking-basis-strip"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '6px 10px',
            marginTop: '6px',
            padding: '5px 10px',
            borderRadius: '8px',
            background: 'rgba(255, 255, 255, 0.04)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            fontSize: '11.5px',
            color: 'var(--text-secondary, #cbd5e1)'
          }}
        >
          {appliedInstructions?.summary && (
            <span title={appliedInstructions.raw || appliedInstructions.summary}>
              <strong style={{ color: 'var(--text-primary, #f1f5f9)' }}>Instructions:</strong>{' '}
              {appliedInstructions.summary}
            </span>
          )}
          {Array.isArray(resolvedSource.uncoveredQuestions) && resolvedSource.uncoveredQuestions.length > 0 && (
            <span style={{ color: '#fbbf24' }}>
              Note: {resolvedSource.uncoveredQuestions.map(q => `Q${q}`).join(', ')} not in uploaded scheme (graded with AI marking scheme)
            </span>
          )}
        </div>
      )}

      {/* Multi-Paper / Multi-Subject Switcher Pill Bar */}
      {summaryTabs.length > 1 && (
        <div
          className="tmua-paper-switcher"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            marginBottom: '12px'
          }}
        >
          {summaryTabs.map((tab, idx) => {
            const isTabActive = idx === selectedPaperTab;
            return (
              <button
                key={idx}
                type="button"
                onClick={() => setSelectedPaperTab(idx)}
                className={`tmua-pill ${isTabActive ? 'strong' : ''}`}
                style={{
                  cursor: 'pointer',
                  border: isTabActive ? '1px solid var(--primary-color, #3b82f6)' : '1px solid rgba(148, 163, 184, 0.3)',
                  fontWeight: isTabActive ? 600 : 500,
                  padding: '5px 12px'
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {tooDenseWarning && (
        <div className="tmua-warning-banner">
          <AlertTriangle size={15} />
          <span>Some dense pages required manual review and were skipped.</span>
        </div>
      )}

      {/* Main Body: 2-Column only when Radar has >=3 real assessed axes; otherwise full-width clean layout */}
      <div className={`tmua-summary-grid ${showRadarChart ? '' : 'single-column'}`}>
        <div className="tmua-left-col">
          {/* Hero Metric, Progress Bar & Official Past Paper Grade Boundary Table */}
          <div className="tmua-hero-box">
            <div className="tmua-hero-top">
              <div className="tmua-hero-score-group">
                <span
                  className="tmua-hero-Raw tmua-score-fraction"
                  aria-label={`${score.awardedMarks} out of ${score.totalMarks} marks`}
                >
                  <span className="tmua-fraction-num">{score.awardedMarks}</span>
                  <span className="tmua-fraction-bar" aria-hidden="true" />
                  <span className="tmua-fraction-den">{score.totalMarks}</span>
                </span>
                <span className="tmua-hero-pct">{score.percentage}%</span>
              </div>
              <div className="tmua-hero-badges">
                {isFullMarksOverall && !isPastPaperWithBoundaries && (
                  <span className="tmua-full-marks-pill">
                    <CheckCircle2 size={13} />
                    <span>Full Marks</span>
                  </span>
                )}
                {isPastPaperWithBoundaries && (gradeAchieved === 'Partial Paper' || hasAchievedGrade) && (
                  <div
                    className={`tmua-grade-badge ${!hasAchievedGrade ? 'na' : ''}`}
                    title={
                      gradeAchieved === 'U'
                        ? `Unclassified (below Grade ${sortedBoundariesDesc[sortedBoundariesDesc.length - 1]?.grade ?? '1'} boundary)`
                        : undefined
                    }
                  >
                    {gradeAchieved === 'Partial Paper' ? (
                      <span className="tmua-grade-fallback">
                        <span className="pill-text-desktop">Partial Paper</span>
                        <span className="pill-text-mobile">Partial</span>
                      </span>
                    ) : (
                      <>
                        <span className="tmua-grade-label">Grade</span>
                        <span className="tmua-grade-value">{gradeAchieved}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {headline && <p className="tmua-headline-text">{headline}</p>}

            {/* Linear Progress Bar */}
            <div className="tmua-track-container">
              <div className="tmua-track-bar">
                <div
                  className="tmua-track-fill"
                  style={{ width: `${Math.min(100, Math.max(0, score.percentage))}%` }}
                />
                <div
                  className="tmua-track-thumb"
                  style={{ left: `${Math.min(100, Math.max(0, score.percentage))}%` }}
                  title={`${score.awardedMarks}/${score.totalMarks} (${score.percentage}%)`}
                />
              </div>
              {summaryTier !== 'compact' && (
                <div className="tmua-Scale-labels">
                  <span>0%</span>
                  <span>25%</span>
                  <span>50%</span>
                  <span>75%</span>
                  <span>100%</span>
                </div>
              )}
            </div>

            {/* Official Past Paper Grade Boundary Table (shown on Full tier / full papers with boundaries) */}
            {isPastPaperWithBoundaries && summaryTier === 'full' && (
              <div className="tmua-grade-table-wrapper">
                <table className="tmua-grade-table">
                  <tbody>
                    <tr>
                      <th>Grade</th>
                      {sortedBoundariesDesc.map((b) => {
                        const isMatch = hasAchievedGrade && String(gradeAchieved) === String(b.grade);
                        return (
                          <td key={b.grade} className={isMatch ? 'highlighted-grade' : ''}>
                            {b.grade}
                          </td>
                        );
                      })}
                    </tr>
                    <tr>
                      <th>Mark Required</th>
                      {sortedBoundariesDesc.map((b) => {
                        const isMatch = hasAchievedGrade && String(gradeAchieved) === String(b.grade);
                        return (
                          <td key={b.grade} className={isMatch ? 'highlighted-grade' : ''}>
                            {b.mark}
                          </td>
                        );
                      })}
                    </tr>
                  </tbody>
                </table>
                {boundaryProvenanceText && (
                  <div className={`tmua-boundary-caption ${grading?.boundariesSource === 'estimated' ? 'estimated' : 'official'}`}>
                    {boundaryProvenanceText}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Standard Tier (2-5 Qs): Compact clickable Question Score Pills */}
          {summaryTier === 'standard' && Array.isArray(questionBreakdown) && questionBreakdown.length > 1 && (
            <div className="tmua-question-pills-row">
              {questionBreakdown.map((qb, idx) => {
                const isFull = qb.total > 0 && qb.awarded >= qb.total;
                const isZero = qb.total > 0 && qb.awarded === 0;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={`tmua-q-pill ${isFull ? 'full' : isZero ? 'zero' : 'partial'}`}
                    onClick={() => {
                      const cleanQ = String(qb.q).replace(/^Q/i, '');
                      setExpandedQuestionKey(String(qb.q));
                      onQuestionClick?.(cleanQ);
                      scrollToCoachingCard(cleanQ);
                    }}
                    title={`Jump to Q${qb.q}`}
                  >
                    <span className="q-pill-num">{formatSummaryQuestionChip(qb.q)}</span>
                    <span className="q-pill-score">{qb.awarded}/{qb.total}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Full Tier KPI Row: 3 distinct, non-duplicate stats (no more 4x repeated Grade!) */}
          {summaryTier === 'full' && (
            <div className="tmua-stat-pills-row">
              <div className="tmua-stat-card">
                <div className="tmua-stat-value">
                  <span
                    className="tmua-stat-fraction"
                    aria-label={`${score.questionsFullMarks} out of ${score.questionsTotal}`}
                  >
                    <span className="tmua-stat-fraction-num">{score.questionsFullMarks}</span>
                    <span className="tmua-stat-fraction-bar" aria-hidden="true" />
                    <span className="tmua-stat-fraction-den">{score.questionsTotal}</span>
                  </span>
                </div>
                <div className="tmua-stat-label">Full marks questions</div>
              </div>

              {nextGradeTarget ? (
                <div className="tmua-stat-card">
                  <div className="tmua-stat-value">
                    {nextGradeTarget.isTopGrade ? 'Top' : `+${nextGradeTarget.marksNeeded}`}
                  </div>
                  <div className="tmua-stat-label">
                    {nextGradeTarget.isTopGrade
                      ? 'Highest grade band'
                      : `Marks to Grade ${nextGradeTarget.nextGrade}`}
                  </div>
                </div>
              ) : isPartialPaper && predictedGrade !== 'N/A' ? (
                <div className="tmua-stat-card">
                  <div className="tmua-stat-value">{predictedGrade}</div>
                  <div className="tmua-stat-label">Predicted Grade</div>
                </div>
              ) : (
                <div className="tmua-stat-card">
                  <div className="tmua-stat-value">
                    <span
                      className="tmua-stat-fraction"
                      aria-label={`${score.questionsAttempted} out of ${score.questionsTotal}`}
                    >
                      <span className="tmua-stat-fraction-num">{score.questionsAttempted}</span>
                      <span className="tmua-stat-fraction-bar" aria-hidden="true" />
                      <span className="tmua-stat-fraction-den">{score.questionsTotal}</span>
                    </span>
                  </div>
                  <div className="tmua-stat-label">Questions attempted</div>
                </div>
              )}

              {showClarityCard ? (
                hasClarityCardDetails ? (
                  <button
                    type="button"
                    className={`tmua-stat-card tmua-stat-card-clickable rating-${showHandwritingCard && handwriting ? handwriting.rating : 'clear'} ${isHandwritingExpanded ? 'expanded' : ''}`}
                    onClick={toggleHandwritingPanel}
                    aria-expanded={isHandwritingExpanded}
                    title={
                      (showHandwritingCard && handwriting?.tip) ||
                      photoQuality?.tip ||
                      'Click to view clarity details'
                    }
                  >
                    {showHandwritingCard && handwriting ? (
                      <>
                        <div className={`tmua-stat-value rating-${handwriting.rating}`}>
                          {handwriting.label}
                        </div>
                        <div className="tmua-stat-label">Handwriting clarity</div>
                      </>
                    ) : (
                      <>
                        <div className={`tmua-stat-value pq-${photoQuality?.rating || 'fair'}`}>
                          {photoQuality?.label || 'Fair'}
                        </div>
                        <div className="tmua-stat-label">Photo quality</div>
                      </>
                    )}
                    {showPhotoQualitySubline && photoQuality && showHandwritingCard && (
                      <div className={`tmua-stat-photo-subline pq-${photoQuality.rating}`}>
                        <span className="tmua-stat-photo-dot" aria-hidden="true" />
                        <span>
                          Photo: {photoQuality.label}
                          {photoQuality.affectedPageCount > 0 ? ` (${photoQuality.affectedPageCount}p)` : ''}
                        </span>
                      </div>
                    )}
                    <div className="tmua-stat-action-cue">
                      <span>
                        {handwritingIssues.length > 0 && handwriting
                          ? handwriting.rating === 'clear'
                            ? `${handwritingIssues.length} exam ${handwritingIssues.length === 1 ? 'tip' : 'tips'}`
                            : `${handwritingIssues.length} ${handwritingIssues.length === 1 ? 'note' : 'notes'}`
                          : hasPhotoQualityIssues
                            ? 'Photo tip'
                            : 'View tip'}
                      </span>
                      {isHandwritingExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    </div>
                  </button>
                ) : (
                  <div
                    className={`tmua-stat-card rating-${handwriting?.rating || 'clear'}`}
                    title={handwriting?.tip || 'Clean, legible handwriting'}
                  >
                    <div className={`tmua-stat-value rating-${handwriting?.rating || 'clear'}`}>
                      {handwriting?.label || 'Clear'}
                    </div>
                    <div className="tmua-stat-label">Handwriting clarity</div>
                    {showPhotoQualitySubline && photoQuality && (
                      <div className={`tmua-stat-photo-subline pq-${photoQuality.rating}`}>
                        <span className="tmua-stat-photo-dot" aria-hidden="true" />
                        <span>
                          Photo: {photoQuality.label}
                          {photoQuality.affectedPageCount > 0 ? ` (${photoQuality.affectedPageCount}p)` : ''}
                        </span>
                      </div>
                    )}
                  </div>
                )
              ) : (
                <div className="tmua-stat-card">
                  <div className="tmua-stat-value">
                    {score.questionsAttempted < score.questionsTotal
                      ? `${score.questionsTotal - score.questionsAttempted}`
                      : `${score.percentage}%`}
                  </div>
                  <div className="tmua-stat-label">
                    {score.questionsAttempted < score.questionsTotal ? 'Unattempted' : 'Overall accuracy'}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Compact / Standard Tier Handwriting & Photo Quality Strip */}
          {summaryTier !== 'full' && hasClarityCardDetails && (
            <button
              type="button"
              className={`tmua-handwriting-strip rating-${hasHandwritingDetails && handwriting ? handwriting.rating : 'fair'} ${isHandwritingExpanded ? 'expanded' : ''}`}
              onClick={toggleHandwritingPanel}
              aria-expanded={isHandwritingExpanded}
            >
              <span className="tmua-hw-strip-left">
                {hasHandwritingDetails && handwriting ? <Pencil size={13} /> : <Camera size={13} />}
                <span className="tmua-hw-strip-title">
                  {hasHandwritingDetails && handwriting
                    ? `Handwriting: ${handwriting.label}`
                    : `Photo: ${photoQuality?.label || 'Fair'}`}
                </span>
                {(hasHandwritingDetails && handwriting?.tip) ? (
                  <span className="tmua-hw-strip-tip">— {handwriting.tip}</span>
                ) : photoQuality?.tip ? (
                  <span className="tmua-hw-strip-tip">— {photoQuality.tip}</span>
                ) : null}
              </span>
              <span className="tmua-hw-strip-toggle">
                {isHandwritingExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </span>
            </button>
          )}

          {/* Expandable Handwriting & Photo Quality Details Drawer */}
          {isHandwritingExpanded && hasClarityCardDetails && (
            <div className={`tmua-handwriting-drawer rating-${hasHandwritingDetails && handwriting ? handwriting.rating : (photoQuality?.rating === 'poor' ? 'needs_care' : 'fair')}`}>
              {hasHandwritingDetails && handwriting && (
                <>
                  <div className="tmua-hw-drawer-header">
                    <div className="tmua-hw-drawer-title">
                      <Pencil size={13} />
                      <span>Handwriting Review</span>
                      <span className={`tmua-hw-rating-pill rating-${handwriting.rating}`}>
                        {handwriting.label}
                      </span>
                    </div>
                    {handwriting.tip && (
                      <p className="tmua-hw-drawer-tip">{handwriting.tip}</p>
                    )}
                    {handwritingIssues.length > 0 && (
                      <p className="tmua-hw-drawer-subnote">
                        Real exam papers are scanned in greyscale before marking — fixing these prevents losing marks you earned.
                      </p>
                    )}
                  </div>

              {handwritingIssues.length > 0 && (
                <div className="tmua-hw-issue-list">
                  {handwritingIssues.map((issue, idx) => {
                    const cleanMainQ = String(issue.q).replace(/^Q/i, '').trim();
                    const displayQ = String(issue.subQ || issue.q).replace(/^Q/i, '').trim();
                    const categoryLabel = issue.category ? HANDWRITING_CATEGORY_LABELS[issue.category] : undefined;
                    const hasMismatch = Boolean(
                      issue.intendedText &&
                      issue.ocrText &&
                      issue.intendedText.trim().toLowerCase() !== issue.ocrText.trim().toLowerCase()
                    );
                    return (
                      <div key={idx} className="tmua-hw-issue-item">
                        <div className="tmua-hw-issue-top">
                          <div className="tmua-hw-issue-left">
                            <span className="tmua-hw-issue-q">{formatSummaryQuestionChip(displayQ)}</span>
                            {categoryLabel && (
                              <span className={`tmua-hw-category-pill severity-${issue.severity || 'warn'}`}>
                                {categoryLabel}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="tmua-insight-chip mastered tmua-hw-jump-btn"
                            onClick={() => {
                              engagementTracker.recordHandwritingQuestionJump();
                              setExpandedQuestionKey(cleanMainQ);
                              onQuestionClick?.(cleanMainQ, issue.pageIndex);
                              scrollToCoachingCard(cleanMainQ);
                            }}
                          >
                            <span>View on paper</span>
                            <ArrowRight size={11} />
                          </button>
                        </div>

                        {issue.cropDataUrl && (
                          <div className="tmua-hw-crop-preview">
                            <img
                              src={issue.cropDataUrl}
                              alt={`Handwriting excerpt from ${formatSummaryQuestionChip(displayQ)}`}
                              className="tmua-hw-crop-img"
                              loading="lazy"
                            />
                          </div>
                        )}

                        {hasMismatch ? (
                          <div className="tmua-hw-mismatch-row">
                            <span className="tmua-hw-ocr-label">Looked like</span>
                            {(() => {
                              const mathText = formatHandwritingSnippetForMath(issue.ocrText);
                              return mathText ? (
                                <span className="tmua-hw-code tmua-hw-code-math ocr">
                                  <MarkdownMathRenderer
                                    content={mathText}
                                    className="tmua-hw-math-renderer"
                                    options={{ throwOnError: false, errorColor: '#cc0000' }}
                                  />
                                </span>
                              ) : (
                                <code className="tmua-hw-code ocr">{issue.ocrText}</code>
                              );
                            })()}
                            <span className="tmua-hw-arrow">→</span>
                            <span className="tmua-hw-ocr-label">Intended</span>
                            {(() => {
                              const mathText = formatHandwritingSnippetForMath(issue.intendedText || '');
                              return mathText ? (
                                <span className="tmua-hw-code tmua-hw-code-math intended">
                                  <MarkdownMathRenderer
                                    content={mathText}
                                    className="tmua-hw-math-renderer"
                                    options={{ throwOnError: false, errorColor: '#cc0000' }}
                                  />
                                </span>
                              ) : (
                                <code className="tmua-hw-code intended">{issue.intendedText}</code>
                              );
                            })()}
                          </div>
                        ) : issue.ocrText ? (
                          <div className="tmua-hw-mismatch-row">
                            <span className="tmua-hw-ocr-label">
                              {issue.category === 'faint_or_cramped' ? 'Excerpt' : 'Hard to read'}
                            </span>
                            {(() => {
                              const mathText = formatHandwritingSnippetForMath(issue.ocrText);
                              return mathText ? (
                                <span className="tmua-hw-code tmua-hw-code-math ocr">
                                  <MarkdownMathRenderer
                                    content={mathText}
                                    className="tmua-hw-math-renderer"
                                    options={{ throwOnError: false, errorColor: '#cc0000' }}
                                  />
                                </span>
                              ) : (
                                <code className="tmua-hw-code ocr">{issue.ocrText}</code>
                              );
                            })()}
                          </div>
                        ) : null}

                        {issue.note && (
                          <div className="tmua-hw-issue-note">{issue.note}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
                </>
              )}

              {hasPhotoQualityIssues && photoQuality && (
                <div className={`tmua-photo-drawer-section ${hasHandwritingDetails ? 'with-divider' : ''}`}>
                  <div className="tmua-hw-drawer-header">
                    <div className="tmua-hw-drawer-title">
                      <Camera size={13} />
                      <span>Photo & Scan Quality</span>
                      <span className={`tmua-hw-rating-pill pq-${photoQuality.rating}`}>
                        {photoQuality.label}
                      </span>
                    </div>
                    {photoQuality.tip && (
                      <p className="tmua-hw-drawer-tip">{photoQuality.tip}</p>
                    )}
                  </div>

                  {photoQualityIssues.length > 0 && (
                    <div className="tmua-photo-page-list">
                      {photoQualityIssues.map((pIssue, idx) => {
                        const firstQ = pIssue.questions?.[0] || '';
                        return (
                          <div key={idx} className="tmua-photo-page-item">
                            <div className="tmua-photo-page-meta">
                              <span className="tmua-hw-issue-q">
                                Page {pIssue.pageNumber}
                                {pIssue.questions && pIssue.questions.length > 0
                                  ? ` · ${pIssue.questions.map(q => formatSummaryQuestionChip(q)).join(', ')}`
                                  : ''}
                              </span>
                              <div className="tmua-photo-page-chips">
                                {pIssue.reasons.map((reason) => (
                                  <span key={reason} className={`tmua-hw-category-pill pq-reason-${photoQuality.rating}`}>
                                    {PHOTO_QUALITY_REASON_LABELS[reason] || reason}
                                  </span>
                                ))}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="tmua-insight-chip mastered tmua-hw-jump-btn"
                              onClick={() => onQuestionClick?.(firstQ, pIssue.pageIndex)}
                            >
                              <span>View page</span>
                              <ArrowRight size={11} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Marks to Recover & Strengths removed in favor of Nano Banana Marked Pages filmstrip filter pills ($0 LLM cost) */}
        </div>

        {/* RIGHT COLUMN: Radar Chart (only rendered when >=3 axes are truly assessed) */}
        {showRadarChart && (
          <div className="tmua-right-col">
            <TopicRadarChart data={effectiveRadar} />
          </div>
        )}
      </div>

      {/* 1-Click View Mark Scheme Modal (Instant, Zero-LLM-Cost Proof) */}
      {showSchemeModal && (
        <div
          className="tmua-scheme-modal-backdrop"
          onClick={() => setShowSchemeModal(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Mark Scheme Used"
        >
          <div className="tmua-scheme-modal" onClick={(e) => e.stopPropagation()}>
            <div className="tmua-scheme-modal-header">
              <div className="tmua-scheme-modal-title">
                <BookOpen size={16} />
                <span>Mark Scheme Used</span>
                <span className={`tmua-source-badge source-${resolvedSource.type}`}>
                  {resolvedSource.label || 'Official Mark Scheme'}
                </span>
              </div>
              <button
                type="button"
                className="tmua-scheme-modal-close"
                onClick={() => setShowSchemeModal(false)}
                aria-label="Close mark scheme modal"
              >
                <X size={16} />
              </button>
            </div>
            {schemeQuestions.length >= 2 && (() => {
              const breakdownMap = new Map<string, { awarded: number; total: number }>();
              (questionBreakdown || []).forEach(qb => {
                const key = String(qb.q || '').replace(/^Q/i, '').trim().toLowerCase();
                if (key) breakdownMap.set(key, { awarded: Number(qb.awarded) || 0, total: Number(qb.total) || 0 });
              });
              (markingContext?.questionResults || []).forEach((qr: any, idx: number) => {
                const key = String(qr.number ?? qr.questionNumber ?? idx + 1).replace(/^Q/i, '').trim().toLowerCase();
                if (key && !breakdownMap.has(key)) {
                  breakdownMap.set(key, {
                    awarded: Number(qr.earnedMarks ?? qr.score?.awardedMarks ?? qr.marks ?? 0),
                    total: Number(qr.totalMarks ?? qr.score?.totalMarks ?? 0)
                  });
                }
              });

              const resolvedRows = schemeQuestions.map(sq => {
                const key = String(sq.q || '').replace(/^Q/i, '').trim().toLowerCase();
                const fallback = breakdownMap.get(key);
                const max = (typeof sq.marks === 'number' && sq.marks > 0) ? sq.marks : (fallback?.total ?? 0);
                const awarded = typeof sq.awarded === 'number' ? sq.awarded : fallback?.awarded;
                return { max, awarded };
              });
              const hasScoredRow = resolvedRows.some(r => typeof r.awarded === 'number');
              const sumMax = resolvedRows.reduce((acc, r) => acc + r.max, 0);
              const maxTotalMarks =
                score.totalMarks > 0 && sumMax > score.totalMarks
                  ? score.totalMarks
                  : (sumMax > 0 ? sumMax : (score.totalMarks || 0));
              const sumAwarded = resolvedRows.reduce((acc, r) => acc + (typeof r.awarded === 'number' ? r.awarded : 0), 0);
              const totalAwardedMarks = hasScoredRow ? (sumAwarded || score.awardedMarks || 0) : 0;

              return (
                <div className="tmua-scheme-overview-bar">
                  <div className="tmua-scheme-overview-wrapper">
                    <table className="tmua-scheme-overview-table">
                      <tbody>
                        <tr>
                          <th>Question</th>
                          {schemeQuestions.map((sq, idx) => (
                            <td key={idx}>
                              {hasSchemeCriteria ? (
                                <button
                                  type="button"
                                  className="tmua-scheme-jump-btn"
                                  onClick={() => {
                                    const el = document.getElementById(`scheme-modal-q-${idx}`);
                                    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                                  }}
                                  title={`Jump to ${formatSummaryQuestionChip(sq.q)}`}
                                >
                                  {formatSummaryQuestionChip(sq.q)}
                                </button>
                              ) : (
                                <span className="tmua-scheme-q-cell">{formatSummaryQuestionChip(sq.q)}</span>
                              )}
                            </td>
                          ))}
                          <td className="tmua-scheme-total-col">Total</td>
                        </tr>
                        {hasScoredRow && (
                          <tr>
                            <th>Scored</th>
                            {resolvedRows.map((r, idx) => {
                              const hasVal = typeof r.awarded === 'number';
                              const scoreClass = !hasVal || r.max <= 0
                                ? ''
                                : r.awarded! >= r.max
                                  ? 'tmua-scheme-score-full'
                                  : r.awarded! === 0
                                    ? 'tmua-scheme-score-zero'
                                    : 'tmua-scheme-score-partial';
                              return (
                                <td key={idx} className={scoreClass}>
                                  {hasVal ? r.awarded : '–'}
                                </td>
                              );
                            })}
                            <td className="tmua-scheme-total-col">{totalAwardedMarks}</td>
                          </tr>
                        )}
                        <tr>
                          <th>{hasScoredRow ? 'Max' : 'Marks'}</th>
                          {resolvedRows.map((r, idx) => (
                            <td key={idx} className={hasScoredRow ? 'tmua-scheme-max-cell' : undefined}>
                              {r.max > 0 ? r.max : '–'}
                            </td>
                          ))}
                          <td className="tmua-scheme-total-col">{maxTotalMarks > 0 ? maxTotalMarks : '–'}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
            <div className="tmua-scheme-modal-body">
              {!hasSchemeCriteria ? (
                <div className="tmua-scheme-general-note">
                  Marked using the AI General Mark Scheme — no official or custom mark scheme was attached for this paper. Attach an official past paper or upload a mark scheme to inspect exact mark points and level descriptors.
                </div>
              ) : schemeQuestions.map((sq, idx) => (
                <div key={idx} id={`scheme-modal-q-${idx}`} className="tmua-scheme-item">
                  <div className="tmua-scheme-item-header">
                    <span className="tmua-scheme-q-label">
                      {formatSummaryQuestionChip(sq.q)}
                    </span>
                    {typeof sq.marks === 'number' && sq.marks > 0 && (
                      <span className="tmua-scheme-q-marks">
                        {sq.marks} {sq.marks === 1 ? 'mark' : 'marks'}
                      </span>
                    )}
                  </div>
                  <div className="tmua-scheme-item-content">
                    {(() => {
                      const blocks = parseMarkSchemeBlocks(sq.scheme);
                      const hasStructuredPoints = blocks.some(b => b.kind === 'point' || b.kind === 'subpart' || b.kind === 'section');
                      if (!hasStructuredPoints) {
                        return (
                          <MarkdownMathRenderer
                            content={sq.scheme}
                            className="chat-message-renderer"
                            options={{ throwOnError: false, errorColor: '#cc0000' }}
                          />
                        );
                      }
                      return (
                        <div className="tmua-scheme-points-list">
                          {blocks.map((block, bIdx) => {
                            if (block.kind === 'subpart') {
                              return (
                                <div key={bIdx} className="tmua-scheme-subpart-header">
                                  <span>{block.label}</span>
                                  {block.marks && <span className="tmua-scheme-subpart-marks">{block.marks}</span>}
                                </div>
                              );
                            }
                            if (block.kind === 'section') {
                              return (
                                <div key={bIdx} className="tmua-scheme-subpart-header" style={{ fontSize: '0.72rem', opacity: 0.85, marginTop: '6px' }}>
                                  <span>{block.label}</span>
                                </div>
                              );
                            }
                            if (block.kind === 'point') {
                              return (
                                <div key={bIdx} className="tmua-scheme-point-row">
                                  <div className="tmua-scheme-point-body">
                                    <MarkdownMathRenderer
                                      content={block.body}
                                      className="chat-message-renderer"
                                      options={{ throwOnError: false, errorColor: '#cc0000' }}
                                    />
                                  </div>
                                  <span className="tmua-scheme-point-code">{block.code}</span>
                                </div>
                              );
                            }
                            return (
                              <div key={bIdx} className="tmua-scheme-text-block">
                                <MarkdownMathRenderer
                                  content={block.body}
                                  className="chat-message-renderer"
                                  options={{ throwOnError: false, errorColor: '#cc0000' }}
                                />
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 3-Part Examiner Coaching Block for Level-of-Response Questions */}
      {questionCoaching && questionCoaching.length > 0 && (
        <div className="tmua-coaching-section">
          <div className="tmua-section-label">
            EXAMINER LEVEL &amp; GRADE-BOOSTING COACHING
          </div>
          {questionCoaching.map((qc, idx) => {
            const cardKey = String(qc.q || idx);
            const isCardExpanded = expandedQuestionKey === cardKey;
            const cleanQ = String(qc.q).replace(/^Q/i, '');
            const cardId = `coaching-card-q${cleanQ}`;
            const scoreColor = getStampScoreColor(qc.awardedMarks, qc.maxMarks);

            const handleCardHeaderClick = () => {
              if (isCardExpanded) {
                setExpandedQuestionKey(null);
              } else {
                setExpandedQuestionKey(cardKey);
                onQuestionClick?.(cleanQ);
                scrollToCoachingCard(cleanQ);
              }
            };

            const previewText = getCardPreviewText(qc, focusNext);

            return (
              <div
                key={idx}
                id={cardId}
                className={`coaching-card ${isCardExpanded ? 'expanded' : ''}`}
              >
                <div
                  className="coaching-card-header"
                  onClick={handleCardHeaderClick}
                >
                  <div className="coaching-card-header-left">
                    {isCardExpanded ? (
                      <ChevronUp size={16} className="coaching-card-chevron" />
                    ) : (
                      <ChevronDown size={16} className="coaching-card-chevron" />
                    )}
                    <span className="coaching-card-q-title">
                      {/^P\d+[·.\-]/i.test(String(qc.q || ''))
                        ? formatSummaryQuestionChip(String(qc.q))
                        : `Question ${qc.q}`}
                    </span>
                    {!isCardExpanded && (
                      <span className="coaching-card-preview" title={previewText}>
                        — {previewText}
                      </span>
                    )}
                  </div>
                  <span className={`coaching-stamp-badge score-${scoreColor}`}>
                    <span className="badge-text-desktop">
                      {formatRubricBadge(qc.rubricStamp, qc.awardedMarks, qc.maxMarks, false)}
                    </span>
                    <span className="badge-text-mobile">
                      {formatRubricBadge(qc.rubricStamp, qc.awardedMarks, qc.maxMarks, true)}
                    </span>
                  </span>
                </div>

                {isCardExpanded && (
                  <div className="coaching-card-body">
                    {Array.isArray(qc.aoBreakdown) && qc.aoBreakdown.length > 0 && (
                      <div className="coaching-ao-breakdown-row">
                        {qc.aoBreakdown.map((aoItem, aoIdx) => (
                          <span key={aoIdx} className="coaching-ao-pill">
                            <strong>{aoItem.ao}</strong>
                            <span className="coaching-ao-pill-score">
                              {aoItem.awardedMarks}/{aoItem.maxMarks}
                            </span>
                            {aoItem.level ? (
                              <span className="coaching-ao-pill-level">L{aoItem.level}</span>
                            ) : null}
                          </span>
                        ))}
                      </div>
                    )}
                    {/* 2-Column Grid */}
                    <div className="coaching-grid">
                      {/* Left Box (✅ What Worked) */}
                      <div className="coaching-box coaching-what-worked">
                        <div className="coaching-box-header what-worked">
                          <span>✅</span>
                          <span>What Worked</span>
                        </div>
                        {qc.coaching?.rationale ? (
                          <ul className="coaching-bullet-list">
                            {parseCoachingBullets(qc.coaching.rationale).map((bullet, bIdx) => (
                              <li key={bIdx}>
                                <MarkdownMathRenderer
                                  content={bullet}
                                  className="coaching-bullet-math"
                                  options={{ throwOnError: false, errorColor: '#cc0000' }}
                                />
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="coaching-empty-note">No rationale provided.</span>
                        )}
                      </div>

                      {/* Right Box (🎯 How to Reach Next Level) */}
                      <div className="coaching-box coaching-next-level">
                        <div className="coaching-box-header next-level">
                          <span>🎯</span>
                          <span>How to Reach Next Level</span>
                        </div>
                        {qc.coaching?.nextLevelGap ? (
                          <ul className="coaching-bullet-list">
                            {parseCoachingBullets(qc.coaching.nextLevelGap).map((bullet, bIdx) => (
                              <li key={bIdx}>
                                <MarkdownMathRenderer
                                  content={bullet}
                                  className="coaching-bullet-math"
                                  options={{ throwOnError: false, errorColor: '#cc0000' }}
                                />
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="coaching-empty-note">Full marks achieved.</span>
                        )}
                      </div>
                    </div>

                    {/* Grade 9 Upgrade Rewrite Box (cached from old sessions OR generated on-demand via lite endpoint) */}
                    {(() => {
                      const localRewrite = rewriteStates[cardKey];
                      const activeRewrite =
                        (qc.coaching?.upgradeRewrite?.originalQuote && qc.coaching?.upgradeRewrite?.upgradedVersion
                          ? qc.coaching.upgradeRewrite
                          : localRewrite?.data) || null;
                      const canRequestRewrite = (qc.maxMarks ? qc.maxMarks > 4 : true) && qc.awardedMarks < qc.maxMarks;

                      if (activeRewrite) {
                        return (
                          <div className="coaching-rewrite-box">
                            <div className="coaching-rewrite-title">
                              Grade 9 Analytical Upgrade Rewrite
                            </div>
                            <div>
                              <span className="coaching-rewrite-label user-line">Your Line: </span>
                              <em className="coaching-rewrite-quote">&ldquo;{activeRewrite.originalQuote}&rdquo;</em>
                            </div>
                            <div>
                              <span className="coaching-rewrite-label upgrade">Grade 9 Upgrade: </span>
                              <span>
                                &ldquo;{renderBoldText(activeRewrite.upgradedVersion, true)}&rdquo;
                              </span>
                            </div>
                            {activeRewrite.explanation && (
                              <div className="coaching-rewrite-explanation">
                                💡 <strong>Why this scores higher: </strong>
                                <MarkdownMathRenderer
                                  content={activeRewrite.explanation}
                                  className="coaching-inline-math"
                                  options={{ throwOnError: false, errorColor: '#cc0000' }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      }

                      if (!canRequestRewrite) return null;

                      return (
                        <div className="coaching-rewrite-cta-wrap">
                          <button
                            type="button"
                            className="coaching-rewrite-btn"
                            disabled={Boolean(localRewrite?.loading)}
                            onClick={() => handleGenerateRewrite(qc, cardKey)}
                          >
                            {localRewrite?.loading ? (
                              <Loader2 size={14} className="coaching-rewrite-spinner" />
                            ) : (
                              <Sparkles size={14} />
                            )}
                            <span>
                              {localRewrite?.loading
                                ? 'Generating Grade 9 Rewrite…'
                                : 'Generate Grade 9 Upgrade Rewrite'}
                            </span>
                          </button>
                          {localRewrite?.error && (
                            <span className="coaching-rewrite-error">{localRewrite.error}</span>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default PerformanceSummaryPanel;
