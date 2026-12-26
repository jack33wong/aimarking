/**
 * Declarative Curriculum, Exam Board & Subject Registry
 *
 * Supported Scope:
 *   - Built-in Official Mark Schemes & Grade Boundaries:
 *       * GCSE & A-Level Mathematics (Pearson Edexcel, AQA, OCR, WJEC, Eduqas)
 *       * GCSE / IGCSE English Language (AQA, Pearson Edexcel, OCR, WJEC Eduqas, CIE)
 *   - Dynamic BYOMS + Auto Catalog Scope:
 *       * IGCSE, IAL, O Level, SQA National 5, IB (SL/HL TZ1/TZ2), and AP® STEM FRQs
 *       * All academic STEM, Computer Science, Economics, Business, Humanities & Literature subjects
 */

export type CanonicalBoardName =
  | 'Pearson Edexcel'
  | 'AQA'
  | 'OCR'
  | 'WJEC'
  | 'WJEC Eduqas'
  | 'CIE'
  | 'OxfordAQA'
  | 'CCEA'
  | 'SQA'
  | 'IB'
  | 'College Board';

export type CanonicalQualification =
  | 'GCSE'
  | 'IGCSE'
  | 'A-Level'
  | 'IAL'
  | 'AS-Level'
  | 'International AS'
  | 'O Level'
  | 'National 5'
  | 'Level 3'
  | 'IB'
  | 'AP';

interface PaperCodeRule {
  pattern: RegExp;
  board: CanonicalBoardName;
  subject?: string;
  qualification?: CanonicalQualification;
  builtInOfficialSupport?: boolean;
}

/**
 * Declarative table of paper-code families across UK & International exam boards.
 * Adding a new syllabus/board is a single declarative entry here instead of editing 6 services.
 */
const PAPER_CODE_RULES: PaperCodeRule[] = [
  // Pearson Edexcel GCSE & A-Level Maths (Built-in official)
  { pattern: /^1MA1\b/i, board: 'Pearson Edexcel', subject: 'Mathematics', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^9MA0\b/i, board: 'Pearson Edexcel', subject: 'Mathematics', qualification: 'A-Level', builtInOfficialSupport: true },
  { pattern: /^8MA0\b/i, board: 'Pearson Edexcel', subject: 'Mathematics', qualification: 'AS-Level', builtInOfficialSupport: true },
  { pattern: /^(?:9FM0|8FM0)\b/i, board: 'Pearson Edexcel', subject: 'Further Mathematics', qualification: 'A-Level', builtInOfficialSupport: true },
  { pattern: /^7MC0\b/i, board: 'Pearson Edexcel', subject: 'Mathematics', qualification: 'Level 3', builtInOfficialSupport: true },

  // Pearson Edexcel IGCSE & IAL Maths
  { pattern: /^(?:4MA1|4MB1|4PM1)\b/i, board: 'Pearson Edexcel', subject: 'Mathematics', qualification: 'IGCSE', builtInOfficialSupport: true },
  { pattern: /^(?:WMA1[1-4]|WMA0[1-3]|WME0[1-3]|WST0[1-3]|WFM0[1-3]|WDM11|WDM01)\b/i, board: 'Pearson Edexcel', subject: 'Mathematics', qualification: 'IAL', builtInOfficialSupport: true },

  // Pearson Edexcel GCSE & IGCSE English Language / Literature
  { pattern: /^1EN0\b/i, board: 'Pearson Edexcel', subject: 'English Language', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^(?:4EA1|4EB1)\b/i, board: 'Pearson Edexcel', subject: 'English Language', qualification: 'IGCSE', builtInOfficialSupport: true },
  { pattern: /^1ET0\b/i, board: 'Pearson Edexcel', subject: 'English Literature', qualification: 'GCSE' },
  { pattern: /^4ET1\b/i, board: 'Pearson Edexcel', subject: 'English Literature', qualification: 'IGCSE' },

  // Pearson Edexcel Sciences, CS, Economics & Business (GCSE / IGCSE / A-Level / IAL)
  { pattern: /^1BI0\b/i, board: 'Pearson Edexcel', subject: 'Biology', qualification: 'GCSE' },
  { pattern: /^1CH0\b/i, board: 'Pearson Edexcel', subject: 'Chemistry', qualification: 'GCSE' },
  { pattern: /^1PH0\b/i, board: 'Pearson Edexcel', subject: 'Physics', qualification: 'GCSE' },
  { pattern: /^1SC0\b/i, board: 'Pearson Edexcel', subject: 'Combined Science', qualification: 'GCSE' },
  { pattern: /^1CP2\b/i, board: 'Pearson Edexcel', subject: 'Computer Science', qualification: 'GCSE' },
  { pattern: /^4BI1\b/i, board: 'Pearson Edexcel', subject: 'Biology', qualification: 'IGCSE' },
  { pattern: /^4CH1\b/i, board: 'Pearson Edexcel', subject: 'Chemistry', qualification: 'IGCSE' },
  { pattern: /^4PH1\b/i, board: 'Pearson Edexcel', subject: 'Physics', qualification: 'IGCSE' },
  { pattern: /^4CP0\b/i, board: 'Pearson Edexcel', subject: 'Computer Science', qualification: 'IGCSE' },
  { pattern: /^9BI0\b/i, board: 'Pearson Edexcel', subject: 'Biology', qualification: 'A-Level' },
  { pattern: /^9CH0\b/i, board: 'Pearson Edexcel', subject: 'Chemistry', qualification: 'A-Level' },
  { pattern: /^9PH0\b/i, board: 'Pearson Edexcel', subject: 'Physics', qualification: 'A-Level' },
  { pattern: /^WBI1[1-6]\b/i, board: 'Pearson Edexcel', subject: 'Biology', qualification: 'IAL' },
  { pattern: /^WCH1[1-6]\b/i, board: 'Pearson Edexcel', subject: 'Chemistry', qualification: 'IAL' },
  { pattern: /^WPH1[1-6]\b/i, board: 'Pearson Edexcel', subject: 'Physics', qualification: 'IAL' },
  { pattern: /^WEC1[1-4]\b/i, board: 'Pearson Edexcel', subject: 'Economics', qualification: 'IAL' },
  { pattern: /^WBS1[1-4]\b/i, board: 'Pearson Edexcel', subject: 'Business', qualification: 'IAL' },

  // AQA GCSE & A-Level
  { pattern: /^8300\b/i, board: 'AQA', subject: 'Mathematics', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^7357\b/i, board: 'AQA', subject: 'Mathematics', qualification: 'A-Level', builtInOfficialSupport: true },
  { pattern: /^7356\b/i, board: 'AQA', subject: 'Mathematics', qualification: 'AS-Level', builtInOfficialSupport: true },
  { pattern: /^7367\b/i, board: 'AQA', subject: 'Further Mathematics', qualification: 'A-Level', builtInOfficialSupport: true },
  { pattern: /^1350\b/i, board: 'AQA', subject: 'Mathematics', qualification: 'Level 3', builtInOfficialSupport: true },
  { pattern: /^8700\b/i, board: 'AQA', subject: 'English Language', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^8702\b/i, board: 'AQA', subject: 'English Literature', qualification: 'GCSE' },
  { pattern: /^8461\b/i, board: 'AQA', subject: 'Biology', qualification: 'GCSE' },
  { pattern: /^8462\b/i, board: 'AQA', subject: 'Chemistry', qualification: 'GCSE' },
  { pattern: /^8463\b/i, board: 'AQA', subject: 'Physics', qualification: 'GCSE' },
  { pattern: /^8464\b/i, board: 'AQA', subject: 'Combined Science: Trilogy', qualification: 'GCSE' },
  { pattern: /^8525\b/i, board: 'AQA', subject: 'Computer Science', qualification: 'GCSE' },
  { pattern: /^7402\b/i, board: 'AQA', subject: 'Biology', qualification: 'A-Level' },
  { pattern: /^7405\b/i, board: 'AQA', subject: 'Chemistry', qualification: 'A-Level' },
  { pattern: /^7408\b/i, board: 'AQA', subject: 'Physics', qualification: 'A-Level' },
  { pattern: /^7517\b/i, board: 'AQA', subject: 'Computer Science', qualification: 'A-Level' },

  // OCR GCSE & A-Level
  { pattern: /^J560\b/i, board: 'OCR', subject: 'Mathematics', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^(?:H240|H640)\b/i, board: 'OCR', subject: 'Mathematics', qualification: 'A-Level', builtInOfficialSupport: true },
  { pattern: /^(?:H230|H630)\b/i, board: 'OCR', subject: 'Mathematics', qualification: 'AS-Level', builtInOfficialSupport: true },
  { pattern: /^J351\b/i, board: 'OCR', subject: 'English Language', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^J352\b/i, board: 'OCR', subject: 'English Literature', qualification: 'GCSE' },
  { pattern: /^J247\b/i, board: 'OCR', subject: 'Biology', qualification: 'GCSE' },
  { pattern: /^J248\b/i, board: 'OCR', subject: 'Chemistry', qualification: 'GCSE' },
  { pattern: /^J249\b/i, board: 'OCR', subject: 'Physics', qualification: 'GCSE' },
  { pattern: /^J250\b/i, board: 'OCR', subject: 'Combined Science', qualification: 'GCSE' },
  { pattern: /^J277\b/i, board: 'OCR', subject: 'Computer Science', qualification: 'GCSE' },
  { pattern: /^H420\b/i, board: 'OCR', subject: 'Biology', qualification: 'A-Level' },
  { pattern: /^H432\b/i, board: 'OCR', subject: 'Chemistry', qualification: 'A-Level' },
  { pattern: /^H556\b/i, board: 'OCR', subject: 'Physics', qualification: 'A-Level' },
  { pattern: /^H446\b/i, board: 'OCR', subject: 'Computer Science', qualification: 'A-Level' },

  // WJEC & Eduqas
  { pattern: /^C300\b/i, board: 'WJEC Eduqas', subject: 'Mathematics', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^C700\b/i, board: 'WJEC Eduqas', subject: 'English Language', qualification: 'GCSE', builtInOfficialSupport: true },
  { pattern: /^C720\b/i, board: 'WJEC Eduqas', subject: 'English Literature', qualification: 'GCSE' },
  { pattern: /^C\d{3}[A-Z]\d{2}-\d$/i, board: 'WJEC Eduqas', qualification: 'GCSE' },
  { pattern: /^[A-Z0-9]\d{3}[A-Z]\d{2}-\d$/i, board: 'WJEC', qualification: 'GCSE' },

  // Cambridge International (CIE) IGCSE, O Level & IAL
  { pattern: /^(?:0580|0606|0980)\b/i, board: 'CIE', subject: 'Mathematics', qualification: 'IGCSE', builtInOfficialSupport: true },
  { pattern: /^4024\b/i, board: 'CIE', subject: 'Mathematics', qualification: 'O Level', builtInOfficialSupport: true },
  { pattern: /^(?:9709|9231)\b/i, board: 'CIE', subject: 'Mathematics', qualification: 'IAL', builtInOfficialSupport: true },
  { pattern: /^(?:0500|0522|0990)\b/i, board: 'CIE', subject: 'English Language', qualification: 'IGCSE', builtInOfficialSupport: true },
  { pattern: /^1123\b/i, board: 'CIE', subject: 'English Language', qualification: 'O Level' },
  { pattern: /^(?:0478|0984)\b/i, board: 'CIE', subject: 'Computer Science', qualification: 'IGCSE' },
  { pattern: /^2210\b/i, board: 'CIE', subject: 'Computer Science', qualification: 'O Level' },
  { pattern: /^9618\b/i, board: 'CIE', subject: 'Computer Science', qualification: 'IAL' },
  { pattern: /^(?:0610|0970)\b/i, board: 'CIE', subject: 'Biology', qualification: 'IGCSE' },
  { pattern: /^5090\b/i, board: 'CIE', subject: 'Biology', qualification: 'O Level' },
  { pattern: /^9700\b/i, board: 'CIE', subject: 'Biology', qualification: 'IAL' },
  { pattern: /^(?:0620|0971)\b/i, board: 'CIE', subject: 'Chemistry', qualification: 'IGCSE' },
  { pattern: /^5070\b/i, board: 'CIE', subject: 'Chemistry', qualification: 'O Level' },
  { pattern: /^9701\b/i, board: 'CIE', subject: 'Chemistry', qualification: 'IAL' },
  { pattern: /^(?:0625|0972)\b/i, board: 'CIE', subject: 'Physics', qualification: 'IGCSE' },
  { pattern: /^5054\b/i, board: 'CIE', subject: 'Physics', qualification: 'O Level' },
  { pattern: /^9702\b/i, board: 'CIE', subject: 'Physics', qualification: 'IAL' },
  { pattern: /^0455\b/i, board: 'CIE', subject: 'Economics', qualification: 'IGCSE' },
  { pattern: /^2281\b/i, board: 'CIE', subject: 'Economics', qualification: 'O Level' },
  { pattern: /^9708\b/i, board: 'CIE', subject: 'Economics', qualification: 'IAL' },

  // SQA National 5 (X8xx/75 codes)
  { pattern: /^X847\/75\b/i, board: 'SQA', subject: 'Mathematics', qualification: 'National 5' },
  { pattern: /^X857\/75\b/i, board: 'SQA', subject: 'Physics', qualification: 'National 5' },
  { pattern: /^X813\/75\b/i, board: 'SQA', subject: 'Chemistry', qualification: 'National 5' },
  { pattern: /^X807\/75\b/i, board: 'SQA', subject: 'Biology', qualification: 'National 5' },
  { pattern: /^X816\/75\b/i, board: 'SQA', subject: 'Computer Science', qualification: 'National 5' },
  { pattern: /^X8\d{2}\/75\b/i, board: 'SQA', qualification: 'National 5' },
];

/**
 * Normalizes raw exam board strings into canonical names.
 */
export function normalizeExamBoardName(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  if (/oxford\s*aqa/i.test(clean)) return 'OxfordAQA';
  if (/pearson|edexcel/i.test(clean)) return 'Pearson Edexcel';
  if (/\baqa\b/i.test(clean)) return 'AQA';
  if (/\bocr\b/i.test(clean)) return 'OCR';
  if (/eduqas/i.test(clean)) return 'WJEC Eduqas';
  if (/\bwjec\b/i.test(clean)) return 'WJEC';
  if (/\b(?:cie|caie|cambridge)\b/i.test(clean)) return 'CIE';
  if (/\bsqa\b|scottish\s+qualifications/i.test(clean)) return 'SQA';
  if (/\bccea\b/i.test(clean)) return 'CCEA';
  if (/\bib\b|ibo|international\s+baccalaureate/i.test(clean)) return 'IB';
  if (/college\s+board|\bap®?\b|advanced\s+placement/i.test(clean)) return 'College Board';
  return clean;
}

/**
 * Infers official exam board from a paper component code.
 */
export function inferExamBoardFromCode(paperCode?: string | null): string | undefined {
  if (!paperCode) return undefined;
  const code = paperCode.trim().toUpperCase().replace(/_/g, '/');
  for (const rule of PAPER_CODE_RULES) {
    if (rule.pattern.test(code)) return rule.board;
  }
  return undefined;
}

/**
 * Infers canonical subject name from a paper component code when unambiguous.
 */
export function inferSubjectFromCode(paperCode?: string | null): string | undefined {
  if (!paperCode) return undefined;
  const code = paperCode.trim().toUpperCase().replace(/_/g, '/');
  for (const rule of PAPER_CODE_RULES) {
    if (rule.subject && rule.pattern.test(code)) return rule.subject;
  }
  return undefined;
}

/**
 * Infers canonical qualification from a paper component code when unambiguous.
 */
export function inferQualificationFromCode(paperCode?: string | null): CanonicalQualification | undefined {
  if (!paperCode) return undefined;
  const code = paperCode.trim().toUpperCase().replace(/_/g, '/');
  for (const rule of PAPER_CODE_RULES) {
    if (rule.qualification && rule.pattern.test(code)) return rule.qualification;
  }
  return undefined;
}

export interface CoverExamMetadata {
  examBoard?: string;
  examSeries?: string;
  subject?: string;
  paperCode?: string;
  tier?: string;
  paperNumber?: string;
  qualification?: string;
}

const NON_TIER_FOLLOWING_NOUN_REGEX =
  /^\s+(?:temperature|pressure|concentration|rate|energy|order|value|number|mass|density|frequency|level|education|yield|melting|boiling)/i;

const GCSE_TIER_SUFFIX_REGEX =
  /\b(?:1MA1|8300|8461|8462|8463|8464|J560|1BI0|1CH0|1PH0|1SC0)[\/-](?:[A-Z][\/-])?[1-6]([HF])\b/i;

const QUALIFICATION_REGEX =
  /\b(IGCSE|GCSE|IAL|International\s+A-?Level|International\s+Advanced\s+Level|International\s+AS(?:\s+Level)?|International\s+Advanced\s+Subsidiary|IAS|AS-?Level|A-?Level|O[\s-]Level|National\s*5)\b/i;

function normalizeExtractedQualification(raw: string): CanonicalQualification {
  const lower = raw.trim().toLowerCase();
  if (lower === 'igcse') return 'IGCSE';
  if (lower === 'gcse') return 'GCSE';
  if (lower === 'ial' || lower === 'ias' || /international\s+a/.test(lower)) return 'IAL';
  if (/^as/.test(lower)) return 'AS-Level';
  if (/^a/.test(lower)) return 'A-Level';
  if (/^o[\s-]level/.test(lower)) return 'O Level';
  if (/national/.test(lower)) return 'National 5';
  return 'GCSE';
}

/**
 * Extracts qualification, tier (Higher/Foundation), and paper number (e.g. "Paper 2")
 * from non-scheme geometry results while avoiding false positives from science/math prose.
 */
export function extractQualTierAndPaperNumberFromGeometry(
  geos: Array<{
    is_marking_scheme?: boolean;
    is_cover_page?: boolean;
    paper_code_hint?: string;
    visual_observations?: string;
    evidence_text_snippet?: string;
  } | null | undefined>,
  paperCode?: string
): Pick<CoverExamMetadata, 'qualification' | 'tier' | 'paperNumber'> {
  const nonScheme = (geos || []).filter((g): g is NonNullable<typeof g> => Boolean(g) && !g!.is_marking_scheme);
  const coverGeos = nonScheme.filter((g) => g.is_cover_page === true);
  const otherGeos = nonScheme.filter((g) => g.is_cover_page !== true);
  const orderedGeos = [...coverGeos, ...otherGeos];

  const getGeoText = (g: NonNullable<(typeof geos)[number]>) =>
    `${g.visual_observations || ''} ${g.evidence_text_snippet || ''}`.trim();

  // 1. Tier
  let tier: string | undefined;
  for (const g of orderedGeos) {
    const text = getGeoText(g);
    const explicitTier = text.match(/\b(Higher|Foundation)\s+Tier\b/i);
    if (explicitTier) {
      tier = explicitTier[1].charAt(0).toUpperCase() + explicitTier[1].slice(1).toLowerCase();
      break;
    }
  }
  if (!tier) {
    for (const g of coverGeos) {
      const text = getGeoText(g);
      const regex = /\b(Higher|Foundation)\b/gi;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        const trailing = text.slice(match.index + match[0].length);
        if (!NON_TIER_FOLLOWING_NOUN_REGEX.test(trailing)) {
          tier = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
          break;
        }
      }
      if (tier) break;
    }
  }
  if (!tier) {
    const codeCandidates = [paperCode, ...orderedGeos.map((g) => g.paper_code_hint)];
    for (const code of codeCandidates) {
      if (!code) continue;
      const suffixMatch = String(code).match(GCSE_TIER_SUFFIX_REGEX);
      if (suffixMatch) {
        tier = suffixMatch[1].toUpperCase() === 'H' ? 'Higher' : 'Foundation';
        break;
      }
    }
  }

  // 2. Paper number (cover pages prioritized)
  let paperNumber: string | undefined;
  for (const g of orderedGeos) {
    const text = getGeoText(g);
    const paperMatch = text.match(/\bPaper\s+([1-6][A-Z]?)\b/i);
    if (paperMatch) {
      paperNumber = `Paper ${paperMatch[1].toUpperCase()}`;
      break;
    }
  }

  // 3. Qualification (cover pages prioritized, fallback to code rule)
  let qualification: CanonicalQualification | undefined;
  for (const g of orderedGeos) {
    const text = getGeoText(g);
    const qualMatch = text.match(QUALIFICATION_REGEX);
    if (qualMatch) {
      qualification = normalizeExtractedQualification(qualMatch[1]);
      break;
    }
  }
  if (!qualification && paperCode) {
    qualification = inferQualificationFromCode(paperCode);
  }

  return {
    ...(qualification ? { qualification } : {}),
    ...(tier ? { tier } : {}),
    ...(paperNumber ? { paperNumber } : {}),
  };
}

/**
 * Returns true if the paper belongs to our built-in official mark-scheme & grade-boundary tier
 * (GCSE & A-Level Mathematics and GCSE / IGCSE English Language).
 */
export function isBuiltInOfficialSupportedPaper(paperCode?: string | null, subject?: string | null): boolean {
  if (paperCode) {
    const code = paperCode.trim().toUpperCase().replace(/_/g, '/');
    const matched = PAPER_CODE_RULES.find((r) => r.pattern.test(code));
    if (matched) return Boolean(matched.builtInOfficialSupport);
  }
  if (subject) {
    const s = subject.trim().toLowerCase();
    if (/^(?:pure\s+|further\s+|applied\s+)?math(?:ematics|s)?$/i.test(s)) return true;
    if (/^english\s+language$/i.test(s)) return true;
  }
  return false;
}

/**
 * Canonicalizes exam series / sitting strings so Firestore doc slugs and narrow DB queries
 * never fragment across `"May 2025"` vs `"June 2025"` vs `"May/June 2025"` or `"Oct/Nov 2023"` vs `"November 2023"`.
 *
 * Returns both a human-readable display series AND a deterministic sitting key (`summer-2025`, `autumn-2023`, `winter-2024`, `march-2024`, `specimen`).
 */
export function canonicalizeExamSeries(rawSeries?: string | null): {
  displaySeries: string;
  canonicalSittingKey: string;
  year: string | null;
} {
  const raw = String(rawSeries || '').trim();
  if (!raw) return { displaySeries: '', canonicalSittingKey: '', year: null };

  const yearMatch = raw.match(/\b(20\d{2}|19\d{2})\b/);
  const year = yearMatch ? yearMatch[1] : null;

  if (/\bspecimen|sample|sam\b/i.test(raw)) {
    return {
      displaySeries: year ? `Specimen ${year}` : 'Specimen',
      canonicalSittingKey: year ? `specimen-${year}` : 'specimen',
      year,
    };
  }

  if (/\b(?:feb(?:ruary)?|mar(?:ch)?)\b/i.test(raw) && year) {
    return { displaySeries: `February/March ${year}`, canonicalSittingKey: `march-${year}`, year };
  }

  if (/\b(?:may\s*\/\s*jun(?:e)?|may|jun(?:e)?|summer)\b/i.test(raw) && year) {
    const display = /may\s*\/\s*jun(?:e)?/i.test(raw)
      ? `May/June ${year}`
      : /\bmay\b/i.test(raw)
        ? `May ${year}`
        : `June ${year}`;
    return { displaySeries: display, canonicalSittingKey: `summer-${year}`, year };
  }

  if (/\b(?:oct(?:ober)?\s*\/\s*nov(?:ember)?|oct(?:ober)?|nov(?:ember)?|autumn|winter\s+series)\b/i.test(raw) && year) {
    const display = /oct/i.test(raw) ? `October/November ${year}` : `November ${year}`;
    return { displaySeries: display, canonicalSittingKey: `autumn-${year}`, year };
  }

  if (/\b(?:jan(?:uary)?|winter)\b/i.test(raw) && year) {
    return { displaySeries: `January ${year}`, canonicalSittingKey: `winter-${year}`, year };
  }

  // Generic support for all remaining calendar months & academic sittings (international / university / AP / IB / regional boards)
  if (/\bapr(?:il)?\b/i.test(raw) && year) {
    return { displaySeries: `April ${year}`, canonicalSittingKey: `april-${year}`, year };
  }
  if (/\bjul(?:y)?\b/i.test(raw) && year) {
    return { displaySeries: `July ${year}`, canonicalSittingKey: `july-${year}`, year };
  }
  if (/\baug(?:ust)?\b/i.test(raw) && year) {
    return { displaySeries: `August ${year}`, canonicalSittingKey: `august-${year}`, year };
  }
  if (/\bsep(?:t|tember)?\b/i.test(raw) && year) {
    return { displaySeries: `September ${year}`, canonicalSittingKey: `september-${year}`, year };
  }
  if (/\bdec(?:ember)?\b/i.test(raw) && year) {
    return { displaySeries: `December ${year}`, canonicalSittingKey: `december-${year}`, year };
  }
  if (/\bspring\b/i.test(raw) && year) {
    return { displaySeries: `Spring ${year}`, canonicalSittingKey: `spring-${year}`, year };
  }
  const genericPeriodMatch = raw.match(/\b(series|term|session|semester)\s*([0-9a-z]+)\b/i);
  if (genericPeriodMatch && year) {
    const label = genericPeriodMatch[1].charAt(0).toUpperCase() + genericPeriodMatch[1].slice(1).toLowerCase();
    const num = genericPeriodMatch[2].toUpperCase();
    return {
      displaySeries: `${label} ${num} ${year}`,
      canonicalSittingKey: `${genericPeriodMatch[1].toLowerCase()}-${num.toLowerCase()}-${year}`,
      year,
    };
  }

  // CIE shorthand series codes like "s23", "w23", "m24" or Edexcel "2606" (YYMM)
  const cieShort = raw.match(/\b([swm])(\d{2})\b/i);
  if (cieShort) {
    const fullYear = `20${cieShort[2]}`;
    const season = cieShort[1].toLowerCase();
    if (season === 's') return { displaySeries: `May/June ${fullYear}`, canonicalSittingKey: `summer-${fullYear}`, year: fullYear };
    if (season === 'w') return { displaySeries: `October/November ${fullYear}`, canonicalSittingKey: `autumn-${fullYear}`, year: fullYear };
    if (season === 'm') return { displaySeries: `February/March ${fullYear}`, canonicalSittingKey: `march-${fullYear}`, year: fullYear };
  }

  const yymm = raw.match(/^(\d{2})(0[1-9]|1[0-2])$/);
  if (yymm) {
    const fullYear = `20${yymm[1]}`;
    const mm = yymm[2];
    if (mm === '05' || mm === '06') return { displaySeries: `June ${fullYear}`, canonicalSittingKey: `summer-${fullYear}`, year: fullYear };
    if (mm === '10' || mm === '11') return { displaySeries: `November ${fullYear}`, canonicalSittingKey: `autumn-${fullYear}`, year: fullYear };
    if (mm === '01') return { displaySeries: `January ${fullYear}`, canonicalSittingKey: `winter-${fullYear}`, year: fullYear };
    if (mm === '02' || mm === '03') return { displaySeries: `March ${fullYear}`, canonicalSittingKey: `march-${fullYear}`, year: fullYear };
    const monthNames: Record<string, [string, string]> = {
      '04': ['April', 'april'],
      '07': ['July', 'july'],
      '08': ['August', 'august'],
      '09': ['September', 'september'],
      '12': ['December', 'december'],
    };
    const mapped = monthNames[mm];
    if (mapped) {
      return { displaySeries: `${mapped[0]} ${fullYear}`, canonicalSittingKey: `${mapped[1]}-${fullYear}`, year: fullYear };
    }
  }

  return {
    displaySeries: raw,
    canonicalSittingKey: raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    year,
  };
}

/**
 * Returns true when a `canonicalSittingKey` contains an explicit sitting/month/period
 * (not empty and not just a bare 4-digit year like `"2024"`).
 */
export function hasExplicitSittingPeriod(canonicalSittingKey?: string | null): boolean {
  const key = String(canonicalSittingKey || '').trim();
  if (!key) return false;
  return !/^(?:19|20)\d{2}$/.test(key);
}

/**
 * Checks if two exam series strings refer to the same canonical sitting
 * (e.g. `"May 2025"` and `"June 2025"` and `"May/June 2025"` all map to `summer-2025`).
 */
export function areExamSeriesEquivalent(seriesA?: string | null, seriesB?: string | null): boolean {
  const a = canonicalizeExamSeries(seriesA);
  const b = canonicalizeExamSeries(seriesB);
  if (!a.canonicalSittingKey || !b.canonicalSittingKey) return false;
  return a.canonicalSittingKey === b.canonicalSittingKey;
}
