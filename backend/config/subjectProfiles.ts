/**
 * Subject Profile Registry & Declarative Strategy Pattern
 * Routes pipeline behavior between Point-Based subjects (Mathematics)
 * and Level-of-Response subjects (GCSE English Language & English Literature)
 * with zero regressions on existing Maths workflows.
 */

import { inferSubjectFromCode } from '../domain/curriculum/index.js';

export type SubjectKey = 'MATHS' | 'ENGLISH_LANGUAGE' | 'ENGLISH_LITERATURE' | 'UNIVERSAL_BYOMS';

export type GradingParadigm = 'POINT_BASED' | 'LEVEL_OF_RESPONSE';

export type SubjectFamily = 'QUANTITATIVE' | 'SCIENCE_DATA' | 'HUMANITIES_ESSAY' | 'ENGLISH_WRITING' | 'GENERAL';

export interface SubjectCalibrationPack {
  subjectKey: string;
  radarAxes: string[];
  promptAddendum: string;
}

const SUBJECT_CALIBRATION_PACKS: Record<string, SubjectCalibrationPack> = {
  ECONOMICS: {
    subjectKey: 'ECONOMICS',
    radarAxes: [
      'Knowledge & Definitions',
      'Application & Context',
      'Analysis & Chains of Reasoning',
      'Evaluation & Judgement',
      'Diagrams & Quantitative Skills',
    ],
    promptAddendum: `### ECONOMICS CALIBRATION PACK (CURRICULUM-ADAPTIVE, WORLDWIDE)
- **Universal Economic Precision (all boards):** Verify diagram axes, equilibrium labels, shifts vs movements along curves, fixed vs variable cost shifts (fixed costs shift AC/ATC only, NOT MC), shaded profit/welfare areas, and game-theory payoff matrix symmetry/Nash equilibrium. Enforce printed/board level caps when a required diagram or model is absent or flawed. Flag classic precision errors: monopoly vs monopsony (labour markets), revenue vs profit, price vs cost, real vs nominal, short-run vs long-run, and contestability (low sunk costs, not just firm count).
- **Curriculum-Adaptive Scoring (Generic Mode only):** Match the authentic curriculum in \`[DOCUMENT CONTEXT]\` — use point-based FRQ/calculation steps for AP, HKDSE quantitative, or university mathematical derivations; use AO1–AO4 markbands for IB essays; use KAA + Evaluation levels for UK A-Level/IAL essays (never force UK essay bands onto AP or mathematical papers).`,
  },
  PHYSICS: {
    subjectKey: 'PHYSICS',
    radarAxes: [
      'Knowledge & Concepts',
      'Calculations & Equations',
      'Diagrams & Vectors',
      'Data & Graphs',
      'Experimental & Practical Skills',
    ],
    promptAddendum: `### PHYSICS CALIBRATION PACK (CURRICULUM-ADAPTIVE, WORLDWIDE)
- **Visual Vector, Force & Circuit Precision:** For vector diagrams, verify tip-to-tail addition strictly — the resultant \`R\` points from the **free tail of the first vector** to the **free tip of the last vector** (NOT a closed loop around the triangle). Check free-body arrow origins/directions, ray arrowheads, and circuit polarity (ammeter in series, voltmeter in parallel).
- **Graphs, Units & "Show That" Rigour:** Read graph axis scale multipliers carefully (e.g. \`10⁻⁴ m²\`, \`10⁻³ m s⁻¹\`) before computing gradients or areas — never re-square an already-squared axis (like \`d²\`). On "Show that" questions verify an unrounded intermediate value to at least 1 extra significant figure before rounding. Never silently auto-correct wrong or missing SI units (e.g. \`N\`, \`J\`, \`Pa s\`, \`m s⁻¹\` vs \`m s⁻²\`).`,
  },
};

/**
 * Returns an optional lightweight, composable calibration pack for high-volume subjects
 * (e.g. Economics) without forking the universal marking pipeline.
 */
export function resolveSubjectCalibrationPack(
  subjectName?: string,
  _qualification?: string,
  _examBoard?: string,
  paperCode?: string
): SubjectCalibrationPack | null {
  const canonical = normalizeCanonicalSubjectKey(subjectName, paperCode);
  if (!canonical) return null;
  return SUBJECT_CALIBRATION_PACKS[canonical] || null;
}

export type OcrStrategy = 'MATHPIX_LATEX' | 'VISION_VERBATIM';

export type QuestionScoringType = 'POINT_BASED' | 'SINGLE_AO_LOR' | 'DUAL_AO_LOR';

export interface AOBreakdownItem {
  ao: string;                 // e.g. 'AO1', 'AO2', 'AO4', 'AO5', 'AO6'
  radarAxis?: string;         // e.g. 'AO5 Content & Org', 'AO6 Technical SPaG'
  level?: number;             // e.g. 1, 2, 3, 4
  levelLabel?: string;        // e.g. 'Level 3 (Clear, relevant)'
  awardedMarks: number;
  maxMarks: number;
}

export interface RubricCoachingBlock {
  rationale: string;          // Why this Level was awarded (quoting the student)
  nextLevelGap: string;       // Concrete advice on how to move from Level N -> Level N+1
  upgradeRewrite?: {
    originalQuote: string;    // Verbatim sentence/paragraph from student's work
    upgradedVersion: string;  // Rewritten to Level 4 (Perceptive, detailed) standard
    explanation?: string;     // Brief note on what changed (e.g. zoom-in on connotations)
  };
}

export interface RubricEvaluation {
  scoringType: QuestionScoringType;
  awardedLevel?: number;
  levelLabel?: string;
  awardedMarks: number;
  maxMarks: number;
  rubricStamp: string;        // e.g. "[Level 3 (Clear, relevant) | 6/8 marks]" or "[AO5: 16/24 (L3) + AO6: 12/16 (L3) = 28/40]"
  aoBreakdown: AOBreakdownItem[];
  coaching?: RubricCoachingBlock;
}

export interface SubjectProfile {
  key: SubjectKey;
  displayName: string;
  paradigm: GradingParadigm;
  ocrStrategy: OcrStrategy;
  assessmentObjectives: string[];
  radarAxes: string[];
  overflowBoilerplatePatterns: RegExp[];
}

const COMMON_ENGLISH_OVERFLOW_PATTERNS: RegExp[] = [
  /continues?\s+on\s+(the\s+)?next\s+page/i,
  /answer\s+space\s+continues/i,
  /turn\s+over\s+for\s+(the\s+)?next\s+question/i,
  /extra\s+space\s+(for\s+question|if\s+required)/i,
  /additional\s+page,?\s+if\s+required/i,
  /there\s+are\s+no\s+questions\s+printed\s+on\s+this\s+page/i,
  /if\s+you\s+need\s+extra\s+space\s+for\s+your\s+answer/i,
  /write\s+the\s+question\s+number\s+in\s+the\s+(left-hand\s+)?margin/i,
  /do\s+not\s+write\s+outside\s+the\s+box/i
];

export const ENGLISH_LANGUAGE_P1_RADAR_AXES = [
  'AO1 Retrieval',
  'AO2 Language',
  'AO2 Structure',
  'AO4 Evaluation',
  'AO5 Content & Org',
  'AO6 Technical SPaG'
];

export const ENGLISH_LANGUAGE_P2_RADAR_AXES = [
  'AO1 Retrieval',
  'AO1 Synthesis',
  'AO2 Language',
  'AO3 Comparison',
  'AO5 Content & Org',
  'AO6 Technical SPaG'
];

export function isPaper2EnglishLanguage(hints?: any): boolean {
  if (!hints) return false;
  const str = typeof hints === 'string'
    ? hints
    : [hints.examCode, hints.paperCode, hints.paperTitle, hints.subject, hints.qualification, hints.customText].filter(Boolean).join(' ');
  if (/8700\/?2|1EN0\/?0?2|J351\/?0?2|Paper\s*2|writers['’]?\s+viewpoints|transactional\s+writing|exploring\s+effects/i.test(str)) {
    return true;
  }
  if (typeof hints === 'object') {
    if (hints.isPaper2) return true;
    if (Array.isArray(hints.radarAxes) && hints.radarAxes.some((a: string) => /AO3|Synthesis/i.test(a))) {
      return true;
    }
    if (Array.isArray(hints.questions)) {
      const hasAo3 = hints.questions.some((q: any) => {
        const aos = q.assessmentObjectives || q.assessment_objectives || q.rubricEvaluation?.aoBreakdown?.map((a: any) => a.ao) || [];
        return Array.isArray(aos) && aos.some((a: string) => /AO3/i.test(String(a)));
      });
      if (hasAo3) return true;
    }
  }
  return false;
}

export function getEnglishLanguageRadarAxes(hints?: any): string[] {
  return isPaper2EnglishLanguage(hints) ? ENGLISH_LANGUAGE_P2_RADAR_AXES : ENGLISH_LANGUAGE_P1_RADAR_AXES;
}

export const SUBJECT_PROFILES: Record<SubjectKey, SubjectProfile> = {
  MATHS: {
    key: 'MATHS',
    displayName: 'Mathematics',
    paradigm: 'POINT_BASED',
    ocrStrategy: 'MATHPIX_LATEX',
    assessmentObjectives: ['AO1', 'AO2', 'AO3'],
    radarAxes: [
      'Number',
      'Algebra',
      'Ratio & Proportion',
      'Geometry',
      'Probability',
      'Statistics'
    ],
    overflowBoilerplatePatterns: [
      /continues?\s+on\s+(the\s+)?next\s+page/i,
      /answer\s+space\s+continues/i,
      /turn\s+over\s+for\s+(the\s+)?next\s+question/i
    ]
  },

  ENGLISH_LANGUAGE: {
    key: 'ENGLISH_LANGUAGE',
    displayName: 'GCSE English Language',
    paradigm: 'LEVEL_OF_RESPONSE',
    ocrStrategy: 'VISION_VERBATIM',
    assessmentObjectives: ['AO1', 'AO2', 'AO3', 'AO4', 'AO5', 'AO6'],
    radarAxes: ENGLISH_LANGUAGE_P1_RADAR_AXES,
    overflowBoilerplatePatterns: COMMON_ENGLISH_OVERFLOW_PATTERNS
  },

  ENGLISH_LITERATURE: {
    key: 'ENGLISH_LITERATURE',
    displayName: 'GCSE English Literature',
    paradigm: 'LEVEL_OF_RESPONSE',
    ocrStrategy: 'VISION_VERBATIM',
    assessmentObjectives: ['AO1', 'AO2', 'AO3', 'AO4'],
    radarAxes: [
      'AO1 Critical Response',
      'AO1 Quotations',
      'AO2 Language & Form',
      'AO2 Structure',
      'AO3 Context',
      'AO4 SPaG'
    ],
    overflowBoilerplatePatterns: COMMON_ENGLISH_OVERFLOW_PATTERNS
  },

  UNIVERSAL_BYOMS: {
    key: 'UNIVERSAL_BYOMS',
    displayName: 'Universal Subject (Custom Mark Scheme)',
    paradigm: 'POINT_BASED',
    ocrStrategy: 'VISION_VERBATIM',
    assessmentObjectives: ['AO1', 'AO2', 'AO3'],
    radarAxes: [
      'AO1 Knowledge & Recall',
      'AO2 Application & Calculation',
      'AO3 Analysis & Evaluation',
      'Scientific / Subject Terminology',
      'Data, Tables & Diagrams',
      'Extended Response'
    ],
    overflowBoilerplatePatterns: COMMON_ENGLISH_OVERFLOW_PATTERNS
  }
};

export interface SubjectResolutionHints {
  detectedSubject?: string;
  subject?: string;
  qualification?: string;
  paperCode?: string;
  paperTitle?: string;
  customText?: string;
  fileNames?: string[];
  rawTextHint?: string;
}

/**
 * Inverted zero-Mathpix default OCR strategy helper.
 * Returns `true` (`VISION_VERBATIM`, Google Cloud Vision, $0 Mathpix) for all prose/essay/code/humanities
 * and unlisted subjects worldwide, while keeping quantitative/symbolic STEM subjects strictly on `MATHPIX_LATEX`.
 * Combined Science Biology components (e.g. AQA 8464/B/1F, Edexcel 1SC0/1B) use `VISION_VERBATIM`.
 */
const EQUATION_STEM_REGEX =
  /\b(math|maths|mathematics|further\s+maths?|pure\s+maths?|additional\s+maths?|statistics|mechanics|calculus|precalculus|physics|astrophysics|chemistry|biochemistry|chemical\s+engineering|combined\s+science|trilogy|synergy|engineering|electronics)\b/i;

const PLACEHOLDER_OR_FILENAME_SUBJECT_REGEX =
  /^(?:general|unknown|custom|other|none|n\/a|non[- ]?academic|universal\s+subject.*)$/i;

export function isVisionVerbatimSubject(label: string, context?: string): boolean {
  const cleanLabel = (label || '').trim();
  const full = [cleanLabel, context || ''].filter(Boolean).join(' ').trim();
  if (!full) return false;

  // Combined Science Biology components (e.g. AQA 8464/B/1F, Edexcel 1SC0/1B) are prose-heavy -> Vision Verbatim
  if (
    /\b8464\s*[\/\-_]\s*b\b/i.test(full) ||
    /\b1sc0\s*[\/\-_]\s*[12]b\b/i.test(full) ||
    /\b(?:biology\s+paper|combined\s+science[\s\S]{0,40}biology)\b/i.test(full)
  ) {
    return true;
  }

  // Quantitative / symbolic STEM subjects remain on Mathpix LaTeX by default
  if (EQUATION_STEM_REGEX.test(full)) {
    return false;
  }

  // Inverted worldwide default: any non-placeholder, non-filename academic subject label defaults to VISION_VERBATIM
  const looksLikeFilename = /\.(?:pdf|png|jpe?g|webp|heic|docx?)$/i.test(cleanLabel);
  if (
    cleanLabel &&
    !looksLikeFilename &&
    !PLACEHOLDER_OR_FILENAME_SUBJECT_REGEX.test(cleanLabel) &&
    /\p{L}{2,}/u.test(cleanLabel)
  ) {
    return true;
  }

  // When label is empty, try inferring subject from exam code in context first (legacy/no-LLM fallback)
  if (!cleanLabel && context) {
    const inferred = inferSubjectFromCode(context);
    if (inferred) {
      return isVisionVerbatimSubject(inferred);
    }
    return /\b(religious|religion|theology|philosophy|ethics|history|sociology|politics|law|classics|classical|drama|media\s+studies|film|art\s+history|biology|computer\s+science|computing|ict|geography|economics|business|psychology|citizenship|physical\s+education|food\s+preparation)\b/i.test(context);
  }

  return false;
}

/**
 * LLM-first SubjectProfile resolver for worldwide exams.
 * Order of precedence:
 *   1. Explicit LLM-detected English Literature / English Language (or custom label naming them)
 *   2. Any explicit non-Maths LLM academic subject -> UNIVERSAL_BYOMS (never overridden by Maths code regexes)
 *   3. Explicit LLM-detected Maths
 *   4. Fallback ONLY when LLM subject is empty -> inferSubjectFromCode(paperCode/fileNames), then text patterns
 *   5. Safe default -> SUBJECT_PROFILES.MATHS only when zero non-Maths signal exists
 */
export function resolveSubjectProfile(hints: SubjectResolutionHints = {}): SubjectProfile {
  const explicitKey = (hints.detectedSubject || '').trim().toUpperCase();
  const customLabel = (hints.subject || '').trim();
  const isValidCustomLabel = Boolean(
    customLabel && !PLACEHOLDER_OR_FILENAME_SUBJECT_REGEX.test(customLabel)
  );
  const labelAndContext = [customLabel, hints.paperCode || '', hints.paperTitle || '', hints.customText || '']
    .filter(Boolean)
    .join(' ');

  // 1. Explicit LLM English Literature / English Language
  // Guard: unambiguous Edexcel IAL Maths paper codes (WMA14/01, WME01/01, WST02/01, etc.)
  // override noisy cover-page ENGLISH_LANGUAGE votes.
  const codeAndFileContext = [hints.paperCode || '', hints.paperTitle || '', ...(hints.fileNames || [])]
    .filter(Boolean)
    .join(' ');
  if (
    explicitKey === 'ENGLISH_LANGUAGE' &&
    /(?<![A-Za-z0-9])W(?:MA|ME|ST|FM|DM)\d{2}(?:[\/_-]\d{2}[A-Z]?)?(?![A-Za-z0-9])/i.test(codeAndFileContext)
  ) {
    return SUBJECT_PROFILES.MATHS;
  }
  if (explicitKey === 'ENGLISH_LITERATURE') return SUBJECT_PROFILES.ENGLISH_LITERATURE;
  if (explicitKey === 'ENGLISH_LANGUAGE') return SUBJECT_PROFILES.ENGLISH_LANGUAGE;

  // 2. Explicit non-Maths academic label from LLM (handles UNIVERSAL_BYOMS / UNSUPPORTED_SUBJECT or explicit subject name)
  if (
    explicitKey === 'UNIVERSAL_BYOMS' ||
    explicitKey === 'UNSUPPORTED_SUBJECT' ||
    (explicitKey !== 'MATHS' &&
      explicitKey !== 'MATHEMATICS' &&
      isValidCustomLabel &&
      !/^(mathematics|maths)$/i.test(customLabel))
  ) {
    if (/english\s+literature|literature\s+in\s+english/i.test(labelAndContext)) {
      return SUBJECT_PROFILES.ENGLISH_LITERATURE;
    }
    if (/english\s+language/i.test(labelAndContext)) {
      return SUBJECT_PROFILES.ENGLISH_LANGUAGE;
    }
    if (isValidCustomLabel && /^(?:(?:pure|further|additional|applied|core)\s+)?(?:mathematics|maths?|statistics|mechanics)$/i.test(customLabel)) {
      return SUBJECT_PROFILES.MATHS;
    }
    if (isValidCustomLabel) {
      const calPack = resolveSubjectCalibrationPack(customLabel, hints.qualification, undefined, hints.paperCode);
      return {
        ...SUBJECT_PROFILES.UNIVERSAL_BYOMS,
        displayName: customLabel,
        ...(calPack ? { radarAxes: calPack.radarAxes } : {}),
        ocrStrategy: isVisionVerbatimSubject(customLabel, labelAndContext) ? 'VISION_VERBATIM' : 'MATHPIX_LATEX'
      };
    }
    if (/\b(8702|1et0|4et1|j352|c720)\b/i.test(labelAndContext)) {
      return SUBJECT_PROFILES.ENGLISH_LITERATURE;
    }
    return {
      ...SUBJECT_PROFILES.UNIVERSAL_BYOMS,
      ocrStrategy: isVisionVerbatimSubject('', labelAndContext) ? 'VISION_VERBATIM' : 'MATHPIX_LATEX'
    };
  }

  // 3. Explicit LLM Maths
  if (explicitKey === 'MATHS' || explicitKey === 'MATHEMATICS') return SUBJECT_PROFILES.MATHS;

  // 4. Fallback ONLY when LLM did not provide an explicit subject:
  //    Try inferSubjectFromCode on paperCode (then fileNames if paperCode is absent)
  const MATHS_CODE_REGEX = /(?:^|[^a-z0-9])(1MA1|8300|9MA0|8MA0|J560|H240|H230|7357|7356|9709|0580|0606|4MA1|4MB1|WMA1[1-4]|WMA0[1-3]|WME0[1-3]|WST0[1-3]|WFM0[1-3]|WDM11|WDM01)(?:[^a-z0-9]|$)/i;
  const EXPLICIT_NON_MATHS_CODE_REGEX = /(?:^|[^a-z0-9])(8700|8702|1EN0|1ET0|4EA1|4EB1|4ET1|0500|0522|0990|J351|J352|C700|C720|8461|8462|8463|8464|1BI0|1CH0|1PH0|1SC0|4BI1|4CH1|4PH1)(?:[^a-z0-9]|$)/i;

  const contentCodeSource = [hints.paperCode || '', hints.paperTitle || ''].filter(Boolean).join(' ');
  if (contentCodeSource) {
    const inferredFromContent = inferSubjectFromCode(contentCodeSource);
    if (inferredFromContent) {
      if (/english\s+literature/i.test(inferredFromContent)) return SUBJECT_PROFILES.ENGLISH_LITERATURE;
      if (/english\s+language/i.test(inferredFromContent)) return SUBJECT_PROFILES.ENGLISH_LANGUAGE;
      if (/\b(math|maths|mathematics|further\s+maths?|pure\s+maths?|statistics|mechanics)\b/i.test(inferredFromContent)) {
        return SUBJECT_PROFILES.MATHS;
      }
      return {
        ...SUBJECT_PROFILES.UNIVERSAL_BYOMS,
        displayName: inferredFromContent,
        ocrStrategy: isVisionVerbatimSubject(inferredFromContent, contentCodeSource) ? 'VISION_VERBATIM' : 'MATHPIX_LATEX'
      };
    }
    if (MATHS_CODE_REGEX.test(contentCodeSource)) {
      return SUBJECT_PROFILES.MATHS;
    }
  }

  const hasExplicitNonMathsContentCode = Boolean(contentCodeSource && EXPLICIT_NON_MATHS_CODE_REGEX.test(contentCodeSource));
  if (!hasExplicitNonMathsContentCode) {
    const fileNameCodeSource = (hints.fileNames || []).filter(Boolean).join(' ');
    if (fileNameCodeSource && MATHS_CODE_REGEX.test(fileNameCodeSource)) {
      return SUBJECT_PROFILES.MATHS;
    }
  }

  const combined = [
    hints.paperCode || '',
    hints.subject || '',
    hints.qualification || '',
    hints.paperTitle || '',
    hints.customText || '',
    ...(hints.fileNames || []),
    hints.rawTextHint || ''
  ]
    .join(' | ')
    .toLowerCase();

  if (!combined.trim()) {
    return SUBJECT_PROFILES.MATHS;
  }

  // 4a. Check UK GCSE / IGCSE English Literature paper codes & titles
  if (
    /\b(8702|1et0|4et1|j352|c720)\b/i.test(combined) ||
    /english\s+literature/i.test(combined) ||
    /\b(macbeth|romeo\s+and\s+juliet|the\s+tempest|merchant\s+of\s+venice|much\s+ado|julius\s+caesar|christmas\s+carol|jekyll\s+and\s+hyde|sign\s+of\s+four|great\s+expectations|jane\s+eyre|frankenstein|pride\s+and\s+prejudice|inspector\s+calls|blood\s+brothers|lord\s+of\s+the\s+flies|animal\s+farm|power\s+and\s+conflict|love\s+and\s+relationships|unseen\s+poetry)\b/i.test(combined)
  ) {
    return SUBJECT_PROFILES.ENGLISH_LITERATURE;
  }

  // 4b. Check UK GCSE / IGCSE English Language paper codes, titles, and task prompts
  if (
    /\b(8700|1en0|4ea1|4eb1|0500|0522|0990|j351|c700)\b/i.test(combined) ||
    /english\s+language/i.test(combined) ||
    /communicating\s+information\s+and\s+ideas/i.test(combined) ||
    /exploring\s+effects\s+and\s+impact/i.test(combined) ||
    /explorations\s+in\s+creative\s+reading\s+and\s+writing/i.test(combined) ||
    /writers['’]?\s+viewpoints\s+and\s+perspectives/i.test(combined) ||
    /how\s+(does|has)\s+the\s+writer\s+(use|used|structured)\s+(language|structure)/i.test(combined) ||
    /(to\s+what\s+extent|how\s+far)\s+do\s+you\s+agree[\s\S]{0,120}(writer|methods|reader|statement)/i.test(combined) ||
    /evaluate\s+how\s+the\s+writer/i.test(combined) ||
    /write\s+an?\s+(description|story|narrative|speech|letter|article|leaflet|essay|report|review)(?:[\s.,:;!?]+(?:of|about|arguing|explaining|persuading|describing|to|for|with|set|based|in\s+which|your|as\s+suggested\s+by)|\s*$)/i.test(combined) ||
    /\b(list\s+four\s+things|source\s+a\s+and\s+source\s+b|compare\s+how\s+the\s+writers)\b/i.test(combined) ||
    /\b(ao1|ao2|ao3|ao4|ao5|ao6)\b[\s\S]{0,80}\b(level\s+[1-4]|perceptive|spag|technical\s+accuracy)\b/i.test(combined)
  ) {
    return SUBJECT_PROFILES.ENGLISH_LANGUAGE;
  }

  // 4c. Check explicit non-Maths, non-English-Language subjects
  const subjectText = `${hints.subject || ''} ${hints.paperTitle || ''} ${hints.paperCode || ''}`.toLowerCase();
  if (
    !/\b(math|mathematics|further\s+maths|statistics)\b/i.test(subjectText) &&
    /\b(biology|chemistry|physics|combined\s+science|trilogy|synergy|geography|history|computer\s+science|business|economics|religious\s+studies|psychology|sociology|citizenship|media\s+studies|physical\s+education|design\s+and\s+technology|food\s+preparation|engineering|accounting)\b/i.test(combined)
  ) {
    return {
      ...SUBJECT_PROFILES.UNIVERSAL_BYOMS,
      ...(isValidCustomLabel && !/^(mathematics|maths)$/i.test(customLabel) ? { displayName: customLabel } : {}),
      ocrStrategy: isVisionVerbatimSubject(customLabel || combined, combined) ? 'VISION_VERBATIM' : 'MATHPIX_LATEX'
    };
  }

  return SUBJECT_PROFILES.MATHS;
}

// ─── SUBJECT GATE (DB question detection pool filter) ───────────────────────────────────────

/** Subject keys that the DB-detection subject gate is allowed to enforce. */
export type GateableSubjectKey = 'MATHS' | 'ENGLISH_LANGUAGE' | 'ENGLISH_LITERATURE' | (string & {});

/** Coarse subject family of a DB exam paper ('OTHER' = a known non-Maths/non-English subject). */
export type PaperSubjectKey = 'MATHS' | 'ENGLISH_LANGUAGE' | 'ENGLISH_LITERATURE' | 'OTHER';

const PLACEHOLDER_CANONICAL_SUBJECTS = new Set([
  'UNSUPPORTED_SUBJECT',
  'UNIVERSAL_BYOMS',
  'GENERAL',
  'UNKNOWN',
  'OTHER',
  'NON_ACADEMIC',
  'CUSTOM',
  'N/A',
  'NA',
  'NONE',
  'UNIVERSAL_SUBJECT_CUSTOM_MARK_SCHEME'
]);

/**
 * Normalizes any worldwide academic subject name (and optional paper code) into a canonical
 * uppercase token (e.g. 'ECONOMICS', 'GEOGRAPHY', 'BIOLOGY', 'CHEMISTRY', 'COMPUTER_SCIENCE').
 * Returns null for empty or placeholder values.
 */
export function normalizeCanonicalSubjectKey(raw?: string | null, paperCode?: string | null): string | null {
  const fromRaw = String(raw || '').trim();
  const inferred = !fromRaw || PLACEHOLDER_CANONICAL_SUBJECTS.has(fromRaw.toUpperCase().replace(/[^A-Z0-9]+/g, '_'))
    ? (paperCode ? inferSubjectFromCode(paperCode) || '' : '')
    : '';
  const candidate = [fromRaw, inferred]
    .map(s => s.trim())
    .find(s => s && !PLACEHOLDER_CANONICAL_SUBJECTS.has(s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '')));
  if (!candidate) return null;

  const lower = candidate.toLowerCase();
  if (/english\s*lit/.test(lower)) return 'ENGLISH_LITERATURE';
  if (/english\s*lang|^english$/.test(lower)) return 'ENGLISH_LANGUAGE';
  if (/\b(math|maths|mathematics|further\s+maths?|pure\s+maths?|additional\s+maths?|statistics|mechanics)\b/.test(lower)) return 'MATHS';
  if (/\b(combined\s+science|trilogy|synergy)\b/.test(lower)) return 'COMBINED_SCIENCE';
  if (/\b(biology|biochemistry|biological)\b/.test(lower)) return 'BIOLOGY';
  if (/\b(chemistry|chemical)\b/.test(lower)) return 'CHEMISTRY';
  if (/\b(physics|astrophysics)\b/.test(lower)) return 'PHYSICS';
  if (/\bgeography\b/.test(lower)) return 'GEOGRAPHY';
  if (/\b(economics|macroeconomics|microeconomics)\b/.test(lower)) return 'ECONOMICS';
  if (/\bhistory\b/.test(lower)) return 'HISTORY';
  if (/\b(computer\s+science|computing|ict|informatics)\b/.test(lower)) return 'COMPUTER_SCIENCE';
  if (/\bbusiness\b/.test(lower)) return 'BUSINESS';
  if (/\bpsychology\b/.test(lower)) return 'PSYCHOLOGY';
  if (/\bsociology\b/.test(lower)) return 'SOCIOLOGY';
  if (/\b(religious|theology|philosophy|ethics)\b/.test(lower)) return 'RELIGIOUS_STUDIES';
  if (/\b(law|legal)\b/.test(lower)) return 'LAW';
  if (/\b(politics|government)\b/.test(lower)) return 'POLITICS';
  if (/\baccounting\b/.test(lower)) return 'ACCOUNTING';
  if (/\b(design\s*(?:and|&)\s*technology)\b/.test(lower)) return 'DESIGN_TECHNOLOGY';
  if (/\b(physical\s+education|sports?\s+science)\b/.test(lower)) return 'PHYSICAL_EDUCATION';
  if (/\b(environmental\s+science|environmental\s+management)\b/.test(lower)) return 'ENVIRONMENTAL_SCIENCE';

  const normalized = candidate
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized || normalized.length < 3 || PLACEHOLDER_CANONICAL_SUBJECTS.has(normalized)) return null;
  if (/UNIVERSAL_SUBJECT/.test(normalized)) return null;
  return normalized;
}

/**
 * Resolves a DB exam paper's canonical worldwide subject token (e.g. 'ECONOMICS', 'BIOLOGY', 'MATHS').
 * Returns null if the subject cannot be determined.
 */
export function resolveCanonicalPaperSubject(meta: {
  subject?: string | null;
  qualification?: string | null;
  exam_code?: string | null;
  code?: string | null;
  paperCode?: string | null;
  paper_title?: string | null;
  paperTitle?: string | null;
} | null | undefined): string | null {
  if (!meta) return null;
  const code = String(meta.exam_code || meta.code || meta.paperCode || '');
  const bySubject = normalizeCanonicalSubjectKey(meta.subject, code);
  if (bySubject) return bySubject;
  const byTitle = normalizeCanonicalSubjectKey(meta.paper_title || meta.paperTitle, code);
  if (byTitle) return byTitle;
  return normalizeCanonicalSubjectKey('', code);
}

export interface SubjectGate {
  /** Subject the upload is confidently identified as (only set when `confident` is true). */
  key: GateableSubjectKey | null;
  confident: boolean;
  /** Pages that EXPLICITLY reported a subject (pages with no detected_subject are NOT counted as Maths). */
  explicitVotes: number;
  /** Explicit votes for the winning subject. */
  topVotes: number;
  reason: string;
  /** Optional LLM-detected subject label for non-gateable worldwide subjects. */
  detectedSubjectName?: string;
}

const PAPER_MATHS_CODE_REGEX = /(?:^|[^a-z0-9])(1MA1|8300|9MA0|8MA0|9FM0|8FM0|J560|H240|H230|H245|H640|Y5\d{2}|7357|7356|7367|7366|9709|9231|0580|0606|4MA1|4MB1|4PM1|WMA1[1-4]|WMA0[1-3]|WME0[1-3]|WST0[1-3]|WFM0[1-3]|WDM11|WDM01)(?:[^a-z0-9]|$)/i;
const PAPER_ENGLISH_LIT_CODE_REGEX = /(?:^|[^a-z0-9])(8702|1ET0|J352|C720)(?:[^a-z0-9]|$)/i;
const PAPER_ENGLISH_LANG_CODE_REGEX = /(?:^|[^a-z0-9])(8700|1EN0|J351|C700)(?:[^a-z0-9]|$)/i;
const PAPER_OTHER_CODE_REGEX = /(?:^|[^a-z0-9])(8461|8462|8463|8464|8465|7402|7405|7407|7408|1BI0|1CH0|1PH0|1SC0|J247|J248|J249|J250|H556|H557|H156|0625|9702|WPH1\d|WBI1\d|WCH1\d)(?:[^a-z0-9]|$)/i;
const PAPER_OTHER_SUBJECT_REGEX = /\b(combined\s+science|trilogy|synergy|biology|chemistry|physics|science|history|geography|computer\s+science|economics|business|psychology|sociology|religious\s+studies|accounting|engineering)\b/i;

/**
 * Maps DB exam paper metadata (subject / qualification / exam_code / paper_title) to a coarse subject family.
 * Returns null when the paper's subject cannot be determined (such papers are never filtered out).
 */
export function resolvePaperSubjectKey(meta: {
  subject?: string | null;
  qualification?: string | null;
  exam_code?: string | null;
  code?: string | null;
  paperCode?: string | null;
  paper_title?: string | null;
  paperTitle?: string | null;
} | null | undefined): PaperSubjectKey | null {
  if (!meta) return null;
  const subjectText = `${meta.subject || ''} ${meta.qualification || ''}`.toLowerCase();
  const titleText = `${meta.paper_title || ''} ${meta.paperTitle || ''}`.toLowerCase();
  const code = String(meta.exam_code || meta.code || meta.paperCode || '');

  if (/english\s*lit/.test(subjectText) || PAPER_ENGLISH_LIT_CODE_REGEX.test(code)) return 'ENGLISH_LITERATURE';
  if (/english/.test(subjectText) || PAPER_ENGLISH_LANG_CODE_REGEX.test(code)) return 'ENGLISH_LANGUAGE';
  if (/\b(math|maths|mathematics|statistics|mechanics|further\s+pure)\b/.test(subjectText) || PAPER_MATHS_CODE_REGEX.test(code)) return 'MATHS';
  if (PAPER_OTHER_CODE_REGEX.test(code)) return 'OTHER';

  const cleanSubject = String(meta.subject || '').trim();
  if (cleanSubject && !/^(general|unknown|n\/a|custom|generic question)$/i.test(cleanSubject)) return 'OTHER';

  // Fallback to paper_title when metadata.subject and exam_code are missing/generic
  if (/english\s*lit/.test(titleText)) return 'ENGLISH_LITERATURE';
  if (/english\s*lang/.test(titleText)) return 'ENGLISH_LANGUAGE';
  if (/\b(math|maths|mathematics|further\s+pure)\b/.test(titleText)) return 'MATHS';
  if (PAPER_OTHER_SUBJECT_REGEX.test(titleText)) return 'OTHER';

  return null;
}

/** True when a DB paper is allowed through the gate (unknown-subject papers always pass). */
export function isPaperAllowedBySubjectGate(paperMeta: any, gateKey: GateableSubjectKey | null | undefined): boolean {
  if (!gateKey) return true;
  if (gateKey === 'MATHS' || gateKey === 'ENGLISH_LANGUAGE' || gateKey === 'ENGLISH_LITERATURE') {
    const paperKey = resolvePaperSubjectKey(paperMeta);
    return paperKey === null || paperKey === gateKey;
  }
  const normalizedGate = normalizeCanonicalSubjectKey(gateKey);
  if (!normalizedGate) return true;
  const paperCanonical = resolveCanonicalPaperSubject(paperMeta);
  return paperCanonical === null || paperCanonical === normalizedGate;
}

/**
 * Builds a subject gate from per-page geometry votes.
 * Supports core subjects (MATHS, ENGLISH_LANGUAGE, ENGLISH_LITERATURE) and canonical worldwide
 * academic subjects (e.g. ECONOMICS, GEOGRAPHY, BIOLOGY, CHEMISTRY, COMPUTER_SCIENCE, HISTORY).
 * Confident ONLY when:
 *  - at least one non-scheme page explicitly reported a subject (no implicit MATHS default), and
 *  - the winning subject has >= 80% of explicit academic votes, and
 *  - the resolved routing profile agrees, and
 *  - no printed paper code points to a different subject.
 */
export function computeSubjectGate(params: {
  geometryResults: Array<{
    is_marking_scheme?: boolean;
    detected_subject?: string;
    detected_subject_name?: string;
    has_printed_questions?: boolean;
    has_handwriting?: boolean;
    is_cover_page?: boolean;
    is_reference_insert?: boolean;
  } | null | undefined>;
  resolvedProfileKey?: SubjectKey;
  paperCodeHint?: string | null;
  subjectNameHint?: string | null;
  hasUploadedMarkingScheme?: boolean;
}): SubjectGate {
  const notConfident = (reason: string, explicitVotes = 0, topVotes = 0): SubjectGate =>
    ({ key: null, confident: false, explicitVotes, topVotes, reason });

  if (params.hasUploadedMarkingScheme) return notConfident('uploaded marking scheme supplied');

  const counts = new Map<string, number>();
  const nameCounts = new Map<string, number>();
  let explicitVotes = 0;
  let explicitlyHandwrittenOnlyVotes = 0;
  for (const g of params.geometryResults || []) {
    if (!g || g.is_marking_scheme) continue;
    // Skip pure blank filler pages (neither printed questions nor handwriting nor cover/insert)
    // so blank lined pages inside a 28-page reference booklet never dilute explicit subject votes.
    if (
      g.has_printed_questions === false &&
      g.has_handwriting === false &&
      !g.is_cover_page &&
      !g.is_reference_insert
    ) {
      continue;
    }
    const s = String(g.detected_subject || '').trim().toUpperCase();
    if (!s || s === 'NON_ACADEMIC') continue;
    explicitVotes++;
    if (g.has_printed_questions === false && !g.is_cover_page) {
      explicitlyHandwrittenOnlyVotes++;
    }
    counts.set(s, (counts.get(s) || 0) + 1);
    if (g.detected_subject_name) {
      const cleanName = String(g.detected_subject_name).trim();
      if (cleanName) nameCounts.set(cleanName, (nameCounts.get(cleanName) || 0) + 1);
    }
  }
  if (explicitVotes === 0) return notConfident('no explicit page subject votes');
  if (!params.paperCodeHint && explicitlyHandwrittenOnlyVotes === explicitVotes) {
    return notConfident(
      'uncoded handwritten-only upload; deferring subject lock to downstream evidence',
      explicitVotes,
      0
    );
  }

  let topSubject = '';
  let topVotes = 0;
  counts.forEach((cnt, subj) => {
    if (cnt > topVotes) { topVotes = cnt; topSubject = subj; }
  });

  const coreGateable = new Set<string>(['MATHS', 'ENGLISH_LANGUAGE', 'ENGLISH_LITERATURE']);
  if (coreGateable.has(topSubject)) {
    if (topVotes / explicitVotes < 0.8) {
      return notConfident(`split vote ${topSubject} ${topVotes}/${explicitVotes}`, explicitVotes, topVotes);
    }
    if (params.resolvedProfileKey && params.resolvedProfileKey !== topSubject) {
      return notConfident(`router profile ${params.resolvedProfileKey} disagrees with page vote ${topSubject}`, explicitVotes, topVotes);
    }
    const codeKey = params.paperCodeHint ? resolvePaperSubjectKey({ exam_code: params.paperCodeHint }) : null;
    if (codeKey && codeKey !== topSubject) {
      return notConfident(`printed paper code "${params.paperCodeHint}" suggests ${codeKey}`, explicitVotes, topVotes);
    }
    return {
      key: topSubject as GateableSubjectKey,
      confident: true,
      explicitVotes,
      topVotes,
      reason: `${topVotes}/${explicitVotes} explicit page votes`
    };
  }

  // Worldwide canonical subject gate for non-Maths/English academic subjects
  let topSubjectName = '';
  let topNameVotes = 0;
  nameCounts.forEach((cnt, name) => {
    if (cnt > topNameVotes) { topNameVotes = cnt; topSubjectName = name; }
  });

  const canonicalKey =
    normalizeCanonicalSubjectKey(topSubject, params.paperCodeHint) ||
    normalizeCanonicalSubjectKey(topSubjectName, params.paperCodeHint) ||
    normalizeCanonicalSubjectKey(params.subjectNameHint, params.paperCodeHint) ||
    normalizeCanonicalSubjectKey('', params.paperCodeHint);

  if (!canonicalKey || coreGateable.has(canonicalKey)) {
    return notConfident(`top subject ${topSubject} is not gateable`, explicitVotes, topVotes);
  }
  if (topVotes / explicitVotes < 0.8) {
    return notConfident(`split vote ${topSubject} ${topVotes}/${explicitVotes}`, explicitVotes, topVotes);
  }
  if (params.resolvedProfileKey && params.resolvedProfileKey !== 'UNIVERSAL_BYOMS') {
    return notConfident(`router profile ${params.resolvedProfileKey} disagrees with page vote ${canonicalKey}`, explicitVotes, topVotes);
  }
  if (params.paperCodeHint) {
    const codeCanonical = normalizeCanonicalSubjectKey('', params.paperCodeHint);
    if (codeCanonical && codeCanonical !== canonicalKey) {
      return notConfident(`printed paper code "${params.paperCodeHint}" suggests ${codeCanonical}`, explicitVotes, topVotes);
    }
  }

  return {
    key: canonicalKey as GateableSubjectKey,
    confident: true,
    explicitVotes,
    topVotes,
    reason: `${topVotes}/${explicitVotes} explicit page votes (${canonicalKey})`,
    detectedSubjectName: topSubjectName || params.subjectNameHint || canonicalKey
  };
}

/**
 * Determines whether a specific question result / scheme uses Level-of-Response (LoR) grading
 * rather than additive point-summing.
 * Note: Inside an English Language paper, Question 1 (4 marks AO1 retrieval) is point-based,
 * whereas Questions 2-5 and Literature essays are Level-of-Response.
 */
export function isLevelOfResponseQuestion(
  schemeOrTask?: any,
  profile?: SubjectProfile,
  rubricEvaluation?: RubricEvaluation | null
): boolean {
  if (rubricEvaluation) {
    return rubricEvaluation.scoringType === 'SINGLE_AO_LOR' || rubricEvaluation.scoringType === 'DUAL_AO_LOR';
  }

  const scoringType = schemeOrTask?.scoringType || schemeOrTask?.markingScheme?.scoringType;
  if (scoringType === 'SINGLE_AO_LOR' || scoringType === 'DUAL_AO_LOR') {
    return true;
  }
  if (scoringType === 'POINT_BASED') {
    return false;
  }

  if (
    schemeOrTask?.levels ||
    schemeOrTask?.markingScheme?.levels ||
    schemeOrTask?.levelDescriptors ||
    schemeOrTask?.markingScheme?.levelDescriptors
  ) {
    return true;
  }

  if (profile?.paradigm === 'LEVEL_OF_RESPONSE') {
    // Check if this is Q1 short retrieval (<= 4 marks) without LoR descriptors
    const qNum = String(schemeOrTask?.questionNumber || '').replace(/[^0-9]/g, '');
    const totalMarks = Number(schemeOrTask?.totalMarks || schemeOrTask?.markingScheme?.totalMarks || 0);
    if (profile.key === 'ENGLISH_LANGUAGE' && qNum === '1' && totalMarks > 0 && totalMarks <= 4) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Classifies any academic subject (across GCSE, IGCSE, A-Level, IAL, O Level, National 5, IB, AP)
 * into a coarse marking family so UNIVERSAL_BYOMS only injects relevant domain tie-breaker rules
 * and native mark-code conventions.
 */
export function resolveSubjectFamily(subjectName?: string, paperCode?: string): SubjectFamily {
  const haystack = `${subjectName || ''} ${paperCode || ''}`.toLowerCase();

  if (/\b(english\s*lang|english\s*lit|literature\s+in\s+english|english\s+language|english\s+literature|ap\s+english|8700|8702|1en0|1et0)\b/i.test(haystack)) {
    return 'ENGLISH_WRITING';
  }
  if (/\b(math|maths|mathematics|math\s*aa|math\s*ai|further\s*maths|additional\s*math\w*|applied\s*math\w*|numeracy|statistics|mechanics|calculus|precalculus|accounting|core\s*maths|econometrics|1ma1|8300|9ma0|0580|0606|4ma1|wma)\b/i.test(haystack)) {
    return 'QUANTITATIVE';
  }
  if (/\b(biology|biochemistry|chemistry|physics|astrophysics|combined\s*science|trilogy|synergy|science|computer\s*science|environmental|astronomy|geology|engineering|design\s*(?:and|&)\s*technology|food\s*prep\w*|physical\s*education|sports?\s*science|8461|8462|8463|8464|8465|0610|0620|0625)\b/i.test(haystack)) {
    return 'SCIENCE_DATA';
  }
  if (/\b(religious|religion|theology|philosophy|ethics|history|geography|sociology|psychology|politics|government|civics|economics|macroeconomics|microeconomics|business|law|citizenship|classics|classical|anthropology|archaeology|global\s*perspectives|drama|media|film|art\s*history|8062|8063|8145|8035|8192|8182|8132|8136)\b/i.test(haystack)) {
    return 'HUMANITIES_ESSAY';
  }

  return 'GENERAL';
}

/**
 * Returns true if a normalized scheme (standalone or composite) contains at least one
 * LEVEL_OF_RESPONSE sub-question (or standalone level descriptors) worth >= minMarks.
 */
export function hasLevelOfResponseSubQuestion(normalizedScheme: any, minMarks: number = 6): boolean {
  if (!normalizedScheme || typeof normalizedScheme !== 'object') return false;

  if (Array.isArray(normalizedScheme.levels) && normalizedScheme.levels.length > 0) {
    const total = Number(normalizedScheme.totalMarks || normalizedScheme.parentQuestionMarks || 0);
    if (total === 0 || total >= minMarks) return true;
  }

  const subMetaMap = normalizedScheme.subQuestionMetadata || {};
  const subMaxScores = normalizedScheme.subQuestionMaxScores || {};
  for (const [key, meta] of Object.entries(subMetaMap)) {
    const m: any = meta;
    if (!m || typeof m !== 'object') continue;
    const isLoR =
      String(m.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
      (Array.isArray(m.levels) && m.levels.length > 0);
    if (isLoR) {
      const subMax = Number(subMaxScores[key] ?? m.maxScore ?? m.totalMarks ?? 0);
      if (subMax === 0 || subMax >= minMarks) return true;
    }
  }

  return false;
}

/**
 * Maps an AO code (and optional question number / context) to its canonical Radar Axis name
 * for a given SubjectProfile.
 */
export function mapAoToRadarAxis(
  aoCode: string,
  profile: SubjectProfile,
  questionNumber?: string,
  questionText?: string,
  hints?: any
): string {
  const cleanAo = (aoCode || '').toUpperCase().trim();
  const qNum = String(questionNumber || '').replace(/[^0-9]/g, '');
  const qTextLower = (questionText || '').toLowerCase();
  const isP2 = isPaper2EnglishLanguage(hints) ||
    /synthesis|synthesise|comparison|compare/i.test(aoCode) ||
    /synthesis|synthesise|comparison|compare/i.test(qTextLower) ||
    (hints?.radarAxes && Array.isArray(hints.radarAxes) && hints.radarAxes.includes('AO3 Comparison'));

  if (profile.key === 'ENGLISH_LANGUAGE') {
    if (cleanAo.includes('AO5')) return 'AO5 Content & Org';
    if (cleanAo.includes('AO6')) return 'AO6 Technical SPaG';

    // Deterministic Paper 2 (8700/2, 1EN0/02) Question-to-AO mapping
    if (isP2) {
      if (qNum === '1') return 'AO1 Retrieval';
      if (qNum === '2') return 'AO1 Synthesis';
      if (qNum === '3') return 'AO2 Language';
      if (qNum === '4' || cleanAo.includes('AO3') || cleanAo.includes('AO4')) return 'AO3 Comparison';
      if (cleanAo.includes('AO1')) {
        return /synthesis|synthesise|similarit|differen|summary/i.test(qTextLower + ' ' + aoCode)
          ? 'AO1 Synthesis'
          : 'AO1 Retrieval';
      }
      if (cleanAo.includes('AO2')) return 'AO2 Language';
      return 'AO5 Content & Org';
    }

    // Paper 1 (8700/1) mapping
    if (cleanAo.includes('AO1')) return 'AO1 Retrieval';
    if (cleanAo.includes('AO2')) {
      if (qNum === '3' || /structure|structural|whole\s+of\s+the\s+source/i.test(qTextLower + ' ' + aoCode)) {
        return 'AO2 Structure';
      }
      return 'AO2 Language';
    }
    if (cleanAo.includes('AO3') || cleanAo.includes('AO4')) return 'AO4 Evaluation';

    // Fallback by question number for Paper 1
    if (qNum === '1') return 'AO1 Retrieval';
    if (qNum === '2') return 'AO2 Language';
    if (qNum === '3') return 'AO2 Structure';
    if (qNum === '4') return 'AO4 Evaluation';
    if (qNum === '5' || qNum === '6') return 'AO5 Content & Org';
    return ENGLISH_LANGUAGE_P1_RADAR_AXES[0];
  }

  if (profile.key === 'ENGLISH_LITERATURE') {
    if (cleanAo.includes('AO1')) {
      if (/quot|reference|evidence/i.test(aoCode)) return 'AO1 Quotations';
      return 'AO1 Critical Response';
    }
    if (cleanAo.includes('AO2')) {
      if (/structure/i.test(aoCode)) return 'AO2 Structure';
      return 'AO2 Language & Form';
    }
    if (cleanAo.includes('AO3')) return 'AO3 Context';
    if (cleanAo.includes('AO4')) return 'AO4 SPaG';
    return profile.radarAxes[0];
  }

  return profile.radarAxes[0];
}

export function buildUniversalEnglishRubricFallback(params: {
  subjectKey?: SubjectKey;
  questionNumber?: string;
  questionText?: string;
  studentWork?: string;
  paperCode?: string;
  board?: string;
  qualification?: string;
  totalMarks?: number;
}): string {
  const {
    subjectKey = 'ENGLISH_LANGUAGE',
    questionNumber = '1',
    questionText = '',
    studentWork = '',
    paperCode = '',
    board = '',
    qualification = '',
    totalMarks = 0
  } = params;
  const qNum = String(questionNumber).replace(/[^0-9]/g, '');
  const qLower = questionText.toLowerCase();
  const studentHeadLower = studentWork.slice(0, 300).toLowerCase();

  if (subjectKey === 'ENGLISH_LITERATURE') {
    const maxM = totalMarks > 0 ? totalMarks : 30;
    return `[UNIVERSAL GCSE ENGLISH LITERATURE LEVEL-OF-RESPONSE RUBRIC (Max ${maxM} marks)]
- Assess AO1 (Critical, exploratory response to text & task with precise references/quotations), AO2 (Analysis of writer's methods—language, form, and structure—using subject terminology), and AO3 (Understanding of relationship between ideas and historical/social/literary context). If totalMarks > 30 (e.g. 34 marks), award up to 4 marks for AO4 (Vocabulary, sentence structure, spelling, and punctuation).
- Level 4 (Top Band, ~76-100% of marks): Conceptualised, convincing, critical response; judicious references; perceptive analysis of writer's methods and context.
- Level 3 (Upper-Mid Band, ~51-75% of marks): Clear, explained response; apt references; clear explanation of writer's methods and relevant context.
- Level 2 (Lower-Mid Band, ~26-50% of marks): Some supported response; some appropriate references; some identification of writer's methods/context.
- Level 1 (Bottom Band, ~1-25% of marks): Simple, limited narrative comment; simple references.`;
  }

function computeLorBands(max: number) {
  const safeMax = Math.max(4, max);
  const l1Max = Math.max(1, Math.round(safeMax * 0.25));
  const l2Max = Math.max(l1Max + 1, Math.round(safeMax * 0.5));
  const l3Max = Math.min(safeMax - 1, Math.max(l2Max + 1, Math.round(safeMax * 0.75)));
  return {
    l1: `1-${l1Max}`,
    l2: `${l1Max + 1}-${l2Max}`,
    l3: `${l2Max + 1}-${l3Max}`,
    l4: `${l3Max + 1}-${safeMax}`
  };
}

  // Extract printed total marks from questionText if totalMarks was not supplied (e.g. "(Total for Question 7 = 45 marks)" or trailing "(4)")
  const extractedMarksFromText = (() => {
    const m =
      questionText.match(/total\s+for\s+question\s+\d+\s*(?:=|is)\s*(\d{1,3})\s*marks?/i) ||
      questionText.match(/[\[(]\s*(\d{1,3})\s*marks?\s*[\])]/i) ||
      questionText.match(/\b(?:received\s*:?\s*)?\d{1,3}\s+out\s+of\s+(\d{1,3})\b/i) ||
      questionText.trim().match(/(?:\s|^)[\[(]\s*(\d{1,2})\s*[\])]\s*$/);
    return m ? parseInt(m[1], 10) : 0;
  })();
  const resolvedTotalMarks = totalMarks > 0 ? totalMarks : extractedMarksFromText;

  const isReadingQuestion =
    /\b(look\s+at\s+lines?|lines?\s+\d+\s*[–-]\s*\d+|using\s+your\s+own\s+words|by\s+referring\s+to|in\s+the\s+passage|passage['’]s|reading\s+insert|select\s+any\s+expression|provide\s+a\s+link|how\s+does\s+the\s+writer|how\s+the\s+writer\s+makes\s+it\s+clear|summarise\s+what\s+the\s+writer)\b/i.test(qLower);

  const isSqaRuae =
    /\bSQA\b/i.test(String(board || '')) ||
    /\b(national\s*5|n5|higher|ruae)\b/i.test(String(qualification || '')) ||
    /^(?:X824|X724|C824)\b/i.test(String(paperCode || '').trim());

  // 1. Detect Creative / Transactional Writing (Section B / Q5-Q7 / 24-45 marks)
  // Guard: NEVER misclassify low-mark reading questions (e.g. SQA N5 Q5=2m, Q6=6m, Q7=4m) as 40-mark writing tasks!
  const hasWritingStudentHeading =
    /\b(transactional\s+writing|creative\s+writing|descriptive\s+writing|narrative\s+writing|guide\s+for\s+(?:teachers|staff|students|parents|teenagers)|speech\s+(?:to|for)|letter\s+to\s+the\s+editor|dear\s+(?:sir|madam|editor|headteacher))\b/i.test(
      studentHeadLower
    );
  const allowQNumWritingHeuristic =
    !isSqaRuae &&
    !isReadingQuestion &&
    (resolvedTotalMarks === 0 || resolvedTotalMarks >= 16);
  const isWritingTask =
    resolvedTotalMarks >= 24 ||
    (allowQNumWritingHeuristic && (qNum === '5' || qNum === '6' || qNum === '7')) ||
    /write\s+a\s+(description|story|narrative|speech|letter|article|leaflet|report|review|guide)/i.test(qLower) ||
    /transactional\s+writing/i.test(qLower) ||
    /content\s+and\s+organisation[\s\S]*technical\s+accuracy/i.test(qLower) ||
    /vocabulary,\s*spelling,\s*punctuation\s+and\s+grammar/i.test(qLower) ||
    (resolvedTotalMarks === 0 && !isReadingQuestion && hasWritingStudentHeading);

  if (isWritingTask) {
    // Edexcel IGCSE English Language (4EA1/01 & 4EB1/01) Section B Transactional Writing is 45 marks (27 + 18)
    const isEdexcelIgcse45MarkWriting = /^(4EA1|4EB1)\b/i.test(String(paperCode || '').trim());
    const effectiveTotal = resolvedTotalMarks >= 24 ? resolvedTotalMarks : (isEdexcelIgcse45MarkWriting ? 45 : 40);
    const ao5Max = effectiveTotal === 40 ? 24 : Math.round(effectiveTotal * 0.6);
    const ao6Max = effectiveTotal - ao5Max;
    const ao5Bands = computeLorBands(ao5Max);
    const ao6Bands = computeLorBands(ao6Max);
    return `[UNIVERSAL GCSE ENGLISH LANGUAGE WRITING RUBRIC — DUAL-AO (${effectiveTotal} Marks = AO5: ${ao5Max} marks + AO6: ${ao6Max} marks)]
1. AO5 Content & Organisation (${ao5Max} marks) — Radar Axis: "AO5 Content & Org":
   - Level 4 (Compelling, Convincing | ${ao5Bands.l4} marks): Communication is convincing and compelling; tone, style, and register assuredly matched to purpose and audience; extensive vocabulary with sustained crafting of linguistic devices; varied and inventive structural features (e.g. cyclical structure, shifts in focus/pace) with fluently linked paragraphs.
   - Level 3 (Consistent, Clear | ${ao5Bands.l3} marks): Communication is consistently clear and effective; tone/register matched to audience; increasingly sophisticated vocabulary and successful linguistic devices; coherent paragraphs with integrated discourse markers.
   - Level 2 (Some Success | ${ao5Bands.l2} marks): Communicates with some sustained success; attempts to match tone/register and vary vocabulary; some linked ideas and paragraphing.
   - Level 1 (Simple, Limited | ${ao5Bands.l1} marks): Simple communication and vocabulary; limited structural features or random paragraphing.
2. AO6 Technical Accuracy / SPaG (${ao6Max} marks) — Radar Axis: "AO6 Technical SPaG":
   - Level 4 (${ao6Bands.l4} marks): Sentence demarcation consistently secure; wide range of ambitious punctuation (colons, semicolons, dashes) and sentence forms used for effect; high accuracy in spelling including ambitious vocabulary.
   - Level 3 (${ao6Bands.l3} marks): Sentence demarcation mostly secure; range of punctuation and sentence forms used mostly with success; generally accurate spelling of complex words.
   - Level 2 (${ao6Bands.l2} marks): Some control of punctuation and sentence variety; accurate basic spelling.
   - Level 1 (${ao6Bands.l1} marks): Occasional sentence demarcation; simple range of sentence forms.`;
  }

  // 1b. Detect SQA National 5 / Higher RUAE (or explicit point-marked reading analysis / own-words questions)
  const isPointMarkedReadingCue =
    /\b(using\s+your\s+own\s+words|key\s+points?|by\s+referring\s+to\s+(?:one|two|any)|provide\s+a\s+link|select\s+any\s+expression)\b/i.test(qLower);
  if (isSqaRuae || (isReadingQuestion && resolvedTotalMarks > 0 && resolvedTotalMarks <= 10 && isPointMarkedReadingCue)) {
    const maxM = resolvedTotalMarks > 0 ? resolvedTotalMarks : 2;
    const isOwnWords = /\b(using\s+your\s+own\s+words|summarise|key\s+points?)\b/i.test(qLower);
    const isLinkQ = /\bprovide\s+a\s+link\b/i.test(qLower);
    const isConclusionQ = /\b(effective\s+conclusion|contributes\s+to\s+the\s+passage['’]s\s+effective\s+conclusion)\b/i.test(qLower);

    if (isOwnWords) {
      return `[SQA RUAE / POINT-BASED OWN-WORDS COMPREHENSION RUBRIC (${maxM} Marks — POINT_BASED)]
- Award 1 mark for each distinct, accurate point paraphrased in the candidate's own words from the specified lines (up to ${maxM} marks). Do NOT lift key phrases verbatim from the passage. Set scoringType to "POINT_BASED" and upgradeRewrite to null.`;
    }
    if (isLinkQ) {
      return `[SQA RUAE / POINT-BASED LINK QUESTION RUBRIC (${maxM} Marks — POINT_BASED)]
- Award 1 mark for quoting/referring to the part of the sentence that links back AND explaining the earlier idea in the passage it refers to, and 1 mark for quoting/referring to the part that links forward AND explaining the new idea it introduces (up to ${maxM} marks). Set scoringType to "POINT_BASED" and upgradeRewrite to null.`;
    }
    if (isConclusionQ) {
      return `[SQA RUAE / POINT-BASED EFFECTIVE CONCLUSION RUBRIC (${maxM} Marks — POINT_BASED)]
- Award 1 mark for selecting an apt expression/quotation from the specified concluding lines and 1 mark for explaining specifically how it links back to or sums up an earlier idea/image from the passage (up to ${maxM} marks). Set scoringType to "POINT_BASED" and upgradeRewrite to null.`;
    }
    return `[SQA RUAE / POINT-BASED LANGUAGE ANALYSIS RUBRIC (${maxM} Marks — POINT_BASED)]
- For each required example of language (word choice, imagery, sentence structure, tone), award 1 mark for an accurate textual reference/quotation and 1 mark for a valid analytical comment explaining its connotations or effect in context (up to ${maxM} marks). Set scoringType to "POINT_BASED" and upgradeRewrite to null.`;
  }

  // 2. Detect 4-Mark Point-Based Retrieval (Q1)
  if ((resolvedTotalMarks > 0 && resolvedTotalMarks <= 4) || (qNum === '1' && /list\s+four\s+things|choose\s+four\s+statements/i.test(qLower))) {
    const maxM = resolvedTotalMarks > 0 ? resolvedTotalMarks : 4;
    return `[UNIVERSAL GCSE ENGLISH LANGUAGE AO1 RETRIEVAL RUBRIC (${maxM} Marks — POINT_BASED)]
- Award 1 mark for each valid, accurate piece of explicit/implicit information or correct statement identified from the specified lines (up to ${maxM} marks). Set scoringType to "POINT_BASED" and upgradeRewrite to null.`;
  }

  // 3. Detect Single-AO Reading Analysis / Synthesis / Comparison / Evaluation (Q2, Q3, Q4)
  const isComparison = /compare\s+how\s+the\s+writers|both\s+texts|source\s+a\s+and\s+source\s+b/i.test(qLower);
  const isSynthesis = /summary\s+of\s+what\s+you\s+understand|similarities|differences\s+between/i.test(qLower) && totalMarks <= 10;
  const isEvaluation = /to\s+what\s+extent\s+do\s+you\s+agree|evaluate\s+how/i.test(qLower) || totalMarks >= 18;
  const isStructure = /structured\s+the\s+text|structural\s+features/i.test(qLower);

  const targetAo = isComparison ? 'AO3' : isEvaluation ? 'AO4' : isSynthesis ? 'AO1' : 'AO2';
  const targetAxis = isComparison
    ? 'AO3 Comparison'
    : isEvaluation
      ? 'AO4 Evaluation'
      : isSynthesis
        ? 'AO1 Synthesis'
        : isStructure
          ? 'AO2 Structure'
          : 'AO2 Language';
  const effectiveMarks = totalMarks > 0 ? totalMarks : (isEvaluation ? 20 : isComparison ? 16 : 8);
  const readingBands = computeLorBands(effectiveMarks);

  return `[UNIVERSAL GCSE ENGLISH LANGUAGE ${targetAo} LEVEL-OF-RESPONSE RUBRIC (${effectiveMarks} Marks — Radar Axis: "${targetAxis}")]
- Level 4 (Perceptive, Detailed | ${readingBands.l4} marks): Shows perceptive, detailed understanding; analyses subtle effects of the writer's choices/methods; selects judicious textual quotations; makes sophisticated and accurate use of subject terminology.
- Level 3 (Clear, Relevant | ${readingBands.l3} marks): Shows clear, explained understanding; explains clearly the effects of the writer's choices/methods; selects relevant textual quotations; makes clear and accurate use of subject terminology.
- Level 2 (Some, Attempts | ${readingBands.l2} marks): Shows some understanding; attempts to comment on the effect of methods; selects some appropriate textual references; some use of subject terminology.
- Level 1 (Simple, Limited | ${readingBands.l1} marks): Shows simple awareness; offers simple descriptive/narrative comment; selects simple references.`;
}
