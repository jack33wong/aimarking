/**
 * Shared filter extraction, normalization, and filtering utilities
 * for the Admin Page tabs:
 *  - Exam Papers ('json')
 *  - Marking Schemes ('marking')
 *  - Grade Boundaries ('boundaries')
 *  - Examiner Reports ('reports')
 */

const INVALID_VALUE_REGEX = /^(all|n\/a|na|none|null|undefined|unknown|custom)$/i;

const QUALIFICATION_ORDER = [
  'GCSE',
  'IGCSE',
  'A-Level',
  'IAL',
  'AS-Level',
  'International AS',
  'O Level',
  'National 5',
  'Level 3',
  'IB',
  'AP'
];

const isEnglishRecord = (str) => {
  const lower = (str || '').toLowerCase();
  return (
    lower.includes('english') ||
    lower.includes('8700') ||
    lower.includes('8702') ||
    lower.includes('1en0') ||
    lower.includes('1et0') ||
    lower.includes('4ea1') ||
    lower.includes('4et1') ||
    lower.includes('j351') ||
    lower.includes('j352') ||
    lower.includes('c700') ||
    lower.includes('c720') ||
    lower.includes('eng ')
  );
};

const isMathsRecord = (str) => {
  const lower = (str || '').toLowerCase();
  return (
    lower.includes('math') ||
    lower.includes('1ma1') ||
    lower.includes('4ma1') ||
    lower.includes('9ma0') ||
    lower.includes('8300') ||
    lower.includes('7357') ||
    lower.includes('j560') ||
    lower.includes('h240')
  );
};

/**
 * Normalize exam board string to a canonical display label.
 */
export const normalizeAdminBoard = (board) => {
  if (!board || typeof board !== 'string') return '';
  const trimmed = board.trim().replace(/\s+/g, ' ');
  if (!trimmed || INVALID_VALUE_REGEX.test(trimmed)) return '';

  const lower = trimmed.toLowerCase();
  if (lower.includes('edexcel') || lower === 'pearson') return 'Pearson Edexcel';
  if (lower.includes('aqa')) return 'AQA';
  if (lower.includes('ocr')) return 'OCR';
  if (lower.includes('eduqas') && lower.includes('wjec')) return 'WJEC Eduqas';
  if (lower.includes('wjec')) return 'WJEC';
  if (lower.includes('eduqas')) return 'Eduqas';
  if (lower === 'cie' || lower.includes('cambridge')) return 'CIE';
  if (lower === 'ccea') return 'CCEA';
  if (lower === 'sqa' || lower.includes('scottish qualifications')) return 'SQA';
  if (lower === 'ib' || lower === 'ibo' || lower.includes('international baccalaureate')) return 'IB';
  if (lower.includes('college board') || lower === 'ap' || lower.includes('advanced placement')) return 'College Board';

  return trimmed;
};

/**
 * Normalize qualification string to a canonical display label.
 * Checks more specific labels (IGCSE, IAL, AS-Level) before broader ones (GCSE, A-Level).
 */
export const normalizeAdminQualification = (rawQual) => {
  if (!rawQual || typeof rawQual !== 'string') return '';
  const trimmed = rawQual.trim().replace(/\s+/g, ' ');
  if (!trimmed || INVALID_VALUE_REGEX.test(trimmed)) return '';

  const lower = trimmed.toLowerCase();
  if (/\b(?:international\s+a[- ]?level|ial)\b/i.test(lower)) return 'IAL';
  if (/\b(?:international\s+as(?:\s+level)?|ias)\b/i.test(lower)) return 'International AS';
  if (/\b(?:international\s+gcse|igcse)\b/i.test(lower)) return 'IGCSE';
  if (/\b(?:gce\s+)?as[- ]?level\b/i.test(lower)) return 'AS-Level';
  if (/\b(?:gce\s+)?a[- ]?level\b|\balevel\b/i.test(lower)) return 'A-Level';
  if (/\b(?:gce\s+)?o[- ]?level\b|\bolevel\b/i.test(lower)) return 'O Level';
  if (/\b(?:national\s*5|nat\s*5)\b/i.test(lower)) return 'National 5';
  if (/\b(?:level\s*3|core\s+maths|mathematical\s+studies)\b/i.test(lower)) return 'Level 3';
  if (/\b(?:ib\s*diploma|ibdp|international\s+baccalaureate|ib)\b/i.test(lower)) return 'IB';
  if (/\b(?:advanced\s+placement|ap)\b/i.test(lower)) return 'AP';
  if (/\bgcse\b/i.test(lower)) return 'GCSE';

  return trimmed;
};

/**
 * Normalize subject name for consistent display and deduplication.
 */
export const normalizeAdminSubject = (subj) => {
  if (!subj || typeof subj !== 'string') return '';
  const trimmed = subj.trim().replace(/\s+/g, ' ');
  if (!trimmed || INVALID_VALUE_REGEX.test(trimmed)) return '';

  const lower = trimmed.toLowerCase();
  if (lower === 'maths' || lower === 'math') return 'Mathematics';
  if (lower === 'eng') return 'English';

  if (trimmed === trimmed.toUpperCase() && trimmed.length > 3) {
    return lower.replace(/\b\w/g, (c) => c.toUpperCase());
  }

  return trimmed;
};

/**
 * Extract canonical { board, qualifications, subjects } metadata from an entry
 * for any of the 4 admin tabs.
 */
export const extractEntryFilterMeta = (entry, tabType) => {
  if (!entry || typeof entry !== 'object') {
    return { board: '', qualifications: [], subjects: [] };
  }

  if (tabType === 'boundaries') {
    const board = normalizeAdminBoard(entry.exam_board || entry.examBoard || entry.board || '');

    const qualSet = new Set();
    const topQual = normalizeAdminQualification(entry.qualification || '');
    if (topQual) qualSet.add(topQual);

    const subjSet = new Set();
    const topSubj = normalizeAdminSubject(entry.subject || '');
    if (topSubj) subjSet.add(topSubj);

    if (Array.isArray(entry.subjects)) {
      entry.subjects.forEach((s) => {
        if (!s || typeof s !== 'object') return;
        const subName = normalizeAdminSubject(s.name || '');
        if (subName) subjSet.add(subName);
        const subQual = normalizeAdminQualification(s.level || s.qualification || '');
        if (subQual) qualSet.add(subQual);
      });
    }

    return {
      board,
      qualifications: Array.from(qualSet),
      subjects: Array.from(subjSet)
    };
  }

  let meta = {};
  if (tabType === 'json') {
    const examData = entry.data || entry;
    meta = examData.exam || examData.metadata || {};
  } else if (tabType === 'marking') {
    meta = entry.examDetails || entry.markingSchemeData?.examDetails || entry.metadata || entry.exam || {};
  } else if (tabType === 'reports') {
    meta = entry.examDetails || entry.metadata || entry.exam || {};
  } else {
    const examData = entry.data || entry;
    meta = examData.exam || examData.metadata || entry.examDetails || entry.markingSchemeData?.examDetails || {};
  }

  const board = normalizeAdminBoard(meta.board || meta.exam_board || meta.examBoard || entry.exam_board || '');

  const rawQual = meta.qualification || entry.qualification || '';
  let qual = normalizeAdminQualification(rawQual);
  if (!qual && typeof meta.subject === 'string') {
    const inferred = normalizeAdminQualification(meta.subject);
    if (QUALIFICATION_ORDER.includes(inferred)) {
      qual = inferred;
    }
  }

  const subjSet = new Set();
  const directSubject = normalizeAdminSubject(meta.subject || entry.subject || '');
  if (directSubject) {
    subjSet.add(directSubject);
  } else {
    const code = meta.code || meta.exam_code || meta.paperCode || '';
    const title = meta.paper_title || meta.paper || '';
    const info = `${code} ${title}`.trim();
    if (isEnglishRecord(info)) {
      subjSet.add('English');
    } else if (isMathsRecord(info)) {
      subjSet.add('Mathematics');
    }
  }

  return {
    board,
    qualifications: qual ? [qual] : [],
    subjects: Array.from(subjSet)
  };
};

const sortQualifications = (quals) => {
  return [...quals].sort((a, b) => {
    const idxA = QUALIFICATION_ORDER.indexOf(a);
    const idxB = QUALIFICATION_ORDER.indexOf(b);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b);
  });
};

const sortSubjects = (subjects) => {
  return [...subjects].sort((a, b) => {
    const aIsMath = a.toLowerCase().includes('math');
    const bIsMath = b.toLowerCase().includes('math');
    if (aIsMath && !bIsMath) return -1;
    if (!aIsMath && bIsMath) return 1;
    return a.localeCompare(b);
  });
};

/**
 * Dynamically derive available filter options from the loaded DB entries.
 * - Boards: all unique boards present in entries.
 * - Qualifications: unique qualifications present in entries (narrowed by selected examBoard when not 'All').
 * - Subjects: unique subjects present in entries (narrowed by selected examBoard & qualification when not 'All').
 */
export const deriveAdminFilterOptions = (
  entries = [],
  tabType = 'json',
  { examBoard = 'All', qualification = 'All' } = {}
) => {
  const boardSet = new Set();
  const qualSet = new Set();
  const subjectSet = new Set();

  const normalizedBoardFilter = examBoard && examBoard !== 'All' ? normalizeAdminBoard(examBoard) : '';
  const normalizedQualFilter = qualification && qualification !== 'All' ? normalizeAdminQualification(qualification) : '';

  entries.forEach((entry) => {
    const meta = extractEntryFilterMeta(entry, tabType);

    if (meta.board) {
      boardSet.add(meta.board);
    }

    const matchesBoard = !normalizedBoardFilter || meta.board === normalizedBoardFilter;
    if (matchesBoard) {
      meta.qualifications.forEach((q) => qualSet.add(q));
    }

    const matchesQual =
      !normalizedQualFilter ||
      meta.qualifications.some((q) => q === normalizedQualFilter);

    if (matchesBoard && matchesQual) {
      meta.subjects.forEach((s) => subjectSet.add(s));
    }
  });

  return {
    boards: ['All', ...Array.from(boardSet).sort((a, b) => a.localeCompare(b))],
    qualifications: ['All', ...sortQualifications(Array.from(qualSet))],
    subjects: ['All', ...sortSubjects(Array.from(subjectSet))]
  };
};

/**
 * Filter entries consistently across all 4 admin tabs using the selected filters.
 */
export const filterAdminEntries = (
  entries = [],
  tabType = 'json',
  { examBoard = 'All', qualification = 'All', subject = 'All' } = {}
) => {
  const normalizedBoardFilter = examBoard && examBoard !== 'All' ? normalizeAdminBoard(examBoard) : '';
  const normalizedQualFilter = qualification && qualification !== 'All' ? normalizeAdminQualification(qualification) : '';
  const normalizedSubjectFilter = subject && subject !== 'All' ? normalizeAdminSubject(subject).toLowerCase() : '';

  return entries.filter((entry) => {
    const meta = extractEntryFilterMeta(entry, tabType);

    if (normalizedBoardFilter && meta.board !== normalizedBoardFilter) {
      return false;
    }

    if (normalizedQualFilter && !meta.qualifications.includes(normalizedQualFilter)) {
      return false;
    }

    if (normalizedSubjectFilter) {
      const hasSubjectMatch = meta.subjects.some((s) => {
        const lowerS = s.toLowerCase();
        return (
          lowerS === normalizedSubjectFilter ||
          lowerS.includes(normalizedSubjectFilter) ||
          normalizedSubjectFilter.includes(lowerS)
        );
      });
      if (!hasSubjectMatch) {
        return false;
      }
    }

    return true;
  });
};
