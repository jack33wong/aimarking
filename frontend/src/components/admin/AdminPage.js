import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  FileText,
  Trash2,
  Database,
  ClipboardList,
  Search,
  Award,
  BarChart,
  RefreshCw,
  CreditCard
} from 'lucide-react';
import EventManager, { EVENT_TYPES } from '../../utils/eventManager';
import { useAuth } from '../../contexts/AuthContext';
import ApiClient from '../../services/apiClient';
import MarkdownMathRenderer from '../marking/MarkdownMathRenderer';
import AdminFilterContainer from './AdminFilterContainer';
import { filterAdminEntries, normalizeAdminSubject } from './adminFilterUtils';
import './AdminPage.css';

// Utility functions
/**
 * Robustly ensures value is an array.
 * Converts numeric-indexed objects (like Firestore sometimes creates) into actual arrays.
 */
const robustEnsureArray = (val) => {
  if (Array.isArray(val)) return val;
  if (typeof val === 'object' && val !== null) {
    const entries = Object.entries(val);
    if (entries.length === 0) return [];

    // Map over entries to preserve the key inside the object before it gets lost in values()
    const mappedEntries = entries.map(([key, v]) => {
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
        const enhancedV = { ...v };
        // 🚨 Map Key Priority: The key IS the identifier in Map-based structures.
        // We MUST prioritize it to avoid stale properties inside the object from causing mismatches.
        enhancedV.number = key;
        return [key, enhancedV];
      }
      return [key, v];
    });
    
    // Check if keys are predominantly numeric strings (for sorting)
    const numericKeys = mappedEntries.filter(([key]) => !isNaN(parseInt(key)));
    if (numericKeys.length > 0) {
      return mappedEntries
        .sort(([a], [b]) => {
          const numA = parseInt(a);
          const numB = parseInt(b);
          if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
          return a.localeCompare(b);
        })
        .map(([_, v]) => v);
    }
    // Final fallback: just use values
    return mappedEntries.map(([_, v]) => v);
  }
  // NEW: Don't turn primitives into empty arrays; wrap them or return as is if appropriate.
  // For safety in normalization, return the value as an array of one if it's not null/undefined.
  return (val !== null && val !== undefined) ? [val] : [];
};

const formatDate = (dateString) => {
  if (!dateString) return 'N/A';
  try {
    const date = new Date(dateString);
    return date.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (error) {
    console.error('Error formatting date:', error);
    return 'Invalid Date';
  }
};

/**
 * Checks if an exam paper was newly created within 7 days plus the created day (0 to 7 calendar days old).
 */
const isRecentExamPaper = (entry) => {
  if (!entry) return false;
  const rawDate =
    entry.createdAt ||
    entry.uploadedAt ||
    entry.persistenceAudit?.persistedAt ||
    entry.data?.createdAt ||
    entry.data?.uploadedAt ||
    entry.metadata?.createdAt ||
    entry.exam?.createdAt;
  if (!rawDate) return false;

  try {
    const createdDate = new Date(rawDate);
    if (isNaN(createdDate.getTime())) return false;

    const now = new Date();
    // Normalize to start of day (midnight) to evaluate calendar days: created day (day 0) + 7 days
    const startOfCreatedDay = new Date(createdDate.getFullYear(), createdDate.getMonth(), createdDate.getDate()).getTime();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const diffDays = Math.floor((startOfToday - startOfCreatedDay) / (1000 * 60 * 60 * 24));

    return diffDays >= 0 && diffDays <= 7;
  } catch (error) {
    return false;
  }
};

const formatMode = (mode) => {
  if (!mode) return 'Unknown';
  // Capitalize first letter and handle hyphenated modes
  return mode.charAt(0).toUpperCase() + mode.slice(1).replace(/-/g, ' ');
};

const formatActiveReadingTime = (seconds) => {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
};

const getEngagementDisplayStats = (eng) => {
  if (!eng) return null;
  const totalPages = Math.max(1, Number(eng.totalPages) || 1);
  const dwellKeys = Object.keys(eng.pageDwellSec || {});
  const readPages = Math.min(totalPages, Number(eng.uniquePagesViewed) || 0);
  const openedPages = Math.min(
    totalPages,
    Math.max(readPages, Number(eng.pagesOpened) || dwellKeys.length || 0)
  );
  const openedPct = eng.openedCoveragePct ?? Math.min(100, Math.round((openedPages / totalPages) * 100));
  const readPct = eng.coveragePct ?? Math.min(100, Math.round((readPages / totalPages) * 100));
  const lastSessionTotalPages = Number(eng.lastSessionTotalPages) || totalPages;

  let lastPage = Number(eng.lastPageViewed) > 0 ? Math.round(Number(eng.lastPageViewed)) : 0;
  if (!lastPage && dwellKeys.length > 0) {
    let maxSession = 0;
    const sessionPages = [];
    const plainPages = [];
    dwellKeys.forEach((k) => {
      const multiMatch = /^S(\d+)\.p(\d+)$/.exec(k);
      if (multiMatch) {
        const sIdx = parseInt(multiMatch[1], 10);
        const pNum = parseInt(multiMatch[2], 10);
        if (sIdx > maxSession) maxSession = sIdx;
        sessionPages.push({ sIdx, pNum });
        return;
      }
      const singleMatch = /^p(\d+)$/.exec(k);
      if (singleMatch) {
        plainPages.push(parseInt(singleMatch[1], 10));
      }
    });
    if (maxSession > 0) {
      lastPage = sessionPages
        .filter((e) => e.sIdx === maxSession)
        .reduce((max, e) => (e.pNum > max ? e.pNum : max), 0);
    } else if (plainPages.length > 0) {
      lastPage = Math.max(...plainPages);
    }
  }

  return {
    totalPages,
    readPages,
    openedPages,
    openedPct,
    readPct,
    lastPage: lastPage > 0 ? lastPage : null,
    lastSessionTotalPages
  };
};

const buildEngagementTooltip = (eng) => {
  if (!eng) return '';
  const stats = getEngagementDisplayStats(eng);
  const dwellEntries = Object.entries(eng.pageDwellSec || {})
    .map(([k, v]) => `${k}: ${v}s`)
    .join(', ');
  const isMultiSession = (eng.sessionsTracked || 0) > 1;
  return [
    `Active Reading Time: ${eng.totalActiveSec || 0}s`,
    `Pages Viewed (Opened): ${stats.openedPages} / ${stats.totalPages} (${stats.openedPct}%)`,
    `Pages Read (≥1s): ${stats.readPages} / ${stats.totalPages} (${stats.readPct}%)`,
    stats.lastPage
      ? `Last Page Viewed: p${stats.lastPage} (of ${stats.lastSessionTotalPages}${isMultiSession ? ' in latest session' : ''})`
      : '',
    `Split Mode Used: ${eng.openedSplitMode ? 'Yes' : 'No'} | Question Nav Clicks: ${eng.questionNavClicks || 0}`,
    dwellEntries ? `Per-Page Dwell: ${dwellEntries}` : ''
  ].filter(Boolean).join('\n');
};

/**
 * Normalize exam board name for comparison
 */
const normalizeExamBoard = (board) => {
  if (!board) return '';
  const normalized = board.toLowerCase().trim();
  // Map common variations
  if (normalized.includes('edexcel')) return 'Pearson Edexcel';
  if (normalized.includes('aqa')) return 'AQA';
  if (normalized.includes('ocr')) return 'OCR';
  if (normalized.includes('wjec')) return 'WJEC';
  if (normalized.includes('eduqas')) return 'Eduqas';
  return board; // Return original if no match
};

/**
 * Normalize exam series mapping (e.g., "May 2024" to "June 2024" for Edexcel)
 */
const normalizeExamSeries = (series, board) => {
  if (!series) return '';
  const normalizedSeries = series.trim();
  const normalizedBoard = board ? normalizeExamBoard(board) : '';

  // Pearson Edexcel: map "May [Year]", "June [Year]" to "Summer [Year]"
  if (normalizedBoard === 'Pearson Edexcel') {
    if (/^(May|June|Summer)\s+\d{4}$/i.test(normalizedSeries)) {
      return normalizedSeries.replace(/^(May|June|Summer)/i, 'Summer');
    }
  }

  // OCR: map "May [Year]" to "June [Year]" (Series is often stored as June in schemes)
  if (normalizedBoard === 'OCR') {
    if (/^May\s+\d{4}$/i.test(normalizedSeries)) {
      return normalizedSeries.replace(/^May/i, 'June');
    }
  }

  return normalizedSeries;
};

/**
 * Helper to get marks for a single question or sub-question (recursively)
 */
const getQuestionMarksRecursive = (q) => {
  const pMark = parseFloat(q.marks) || parseFloat(q.max_marks) || parseFloat(q.total_marks) || 0;
  const subQs = q.subQuestions || q.sub_questions || [];

  if (subQs.length === 0) return pMark;

  const subSum = subQs.reduce((total, sq) => total + getQuestionMarksRecursive(sq), 0);

  // Return the higher of parent vs sub-sum to be robust against partial scraping
  return Math.max(pMark, subSum);
};

/**
 * Sum integer weights of mark codes, e.g. [B1, B2, M1, A1] -> 5.
 * Used as a fallback when a scheme question has no totalMarks/maxMarks, so a single "B2" counts as 2 (not 1).
 */
const sumMarkCodeWeights = (marks) => {
  if (!Array.isArray(marks)) return 0;
  return marks.reduce((sum, m) => {
    const code = String(m && typeof m === 'object' ? (m.mark ?? m.code ?? '') : m).trim();
    const match = code.match(/^[A-Za-z]*\s*(\d+)$/);
    return sum + (match ? Number(match[1]) : 0);
  }, 0);
};

/**
 * Calculate total marks for an exam paper
 * Returns { total, audit: { qNum: marks } }
 */
const calculateExamTotalMarksDetailed = (questions) => {
  if (!questions) return { total: 0, audit: {} };
  
  // Robustly handle both Array and Object formats
  let questionsArray = [];
  if (Array.isArray(questions)) {
    questionsArray = questions;
  } else if (typeof questions === 'object' && questions !== null) {
    questionsArray = Object.values(questions);
  }

  const audit = {};
  const total = questionsArray.reduce((sum, q, idx) => {
    if (!q) return sum;
    const qNum = String(q.number || q.questionNumber || q.question_number || (idx + 1));
    const marks = getQuestionMarksRecursive(q);
    audit[qNum] = marks;
    return sum + marks;
  }, 0);
  return { total, audit };
};

const calculateExamTotalMarks = (questions) => {
  try {
    return calculateExamTotalMarksDetailed(questions).total;
  } catch (e) {
    console.error('Error calculating total marks:', e);
    return 0;
  }
};



// Format marking scheme as Markdown
const formatMarkingSchemeAsMarkdown = (marks) => {
  if (!marks || !Array.isArray(marks)) {
    return 'No marks available';
  }

  return marks.map((mark, index) => {
    const markCode = mark.mark || `M${index + 1}`;
    let answer = mark.answer || '';

    // Convert LaTeX math expressions to Markdown format
    // Convert \frac{a}{b} to $\frac{a}{b}$
    answer = answer.replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, '$\\frac{$1}{$2}$');
    // Convert \sqrt{x} to $\sqrt{x}$
    answer = answer.replace(/\\sqrt\{([^}]+)\}/g, '$\\sqrt{$1}$');
    // Convert \pi, \alpha, \beta, etc. to $\pi$, $\alpha$, $\beta$
    answer = answer.replace(/\\[a-zA-Z]+/g, (match) => `$${match}$`);
    // Convert standalone numbers in math context to $number$
    answer = answer.replace(/(?<!\$)\b(\d+(?:\.\d+)?)\b(?!\$)/g, (match, number) => {
      // Only convert if it's in a mathematical context (surrounded by math symbols)
      const before = answer.substring(0, answer.indexOf(match));
      const after = answer.substring(answer.indexOf(match) + match.length);
      const mathContext = /[+\-*/=<>(){}[\]]/.test(before.slice(-1)) || /[+\-*/=<>(){}[\]]/.test(after[0]);
      return mathContext ? `$${number}$` : number;
    });

    const comments = mark.comments ? ` (${mark.comments})` : '';
    return `• **${markCode}** ${answer}${comments}`;
  }).join('\n');
};

/**
 * Normalizes exam content (questions and sub-questions) to use a consistent 'text' and 'number'/'part' structure.
 * This is crucial for allowing empty strings to be saved without fallback logic interfering.
 */
const normalizeExamContent = (data) => {
  if (!data) return data;

  // Clone to avoid mutating original source
  const normalized = JSON.parse(JSON.stringify(data));
  normalized._isNormalized = true;
  
  // 1. Recursive check for nested containers
  if (normalized.markingSchemeData) {
    normalized.markingSchemeData = normalizeExamContent(normalized.markingSchemeData);
  }
  if (normalized.data && typeof normalized.data === 'object' && normalized.data.questions) {
    const normalizedData = normalizeExamContent(normalized.data);
    normalized.data = { ...normalized.data, ...normalizedData };
  }

  // Helper for single question normalization (RECURSIVE)
  const normQ = (sq) => {
    if (!sq || typeof sq !== 'object') return sq;
    const qData = { ...sq };
    
    // Normalize Sub-Questions Recursively (Passively)
    const subQs = qData.subQuestions || qData.sub_questions;
    if (subQs && Array.isArray(subQs)) {
      const normalizedSubs = subQs.map((s) => normQ(s));
      if (qData.sub_questions) qData.sub_questions = normalizedSubs;
      else qData.subQuestions = normalizedSubs;
    }
    return qData;
  };

  // 2. Normalize questions
  if (normalized.questions) {
    if (Array.isArray(normalized.questions)) {
      normalized.questions = normalized.questions.map((q, idx) => normQ(q, idx + 1));
    } else if (typeof normalized.questions === 'object' && normalized.questions !== null) {
      const qMap = {};
      Object.entries(normalized.questions).forEach(([key, q]) => {
        qMap[key] = normQ(q, key);
      });
      normalized.questions = qMap;
    }
  }

  return normalized;
};

/**
 * Compare an exam paper with a marking scheme or grade boundary to see if they match
 */
const isPaperMatch = (paper, scheme) => {
  if (!paper || !scheme) return false;

  const pData = paper.data || paper;
  const pMeta = pData.exam || pData.metadata || pData.examDetails || {};

  const sData = scheme.data || scheme;
  const sMeta = sData.examDetails || sData.exam || sData.metadata || {};

  // 1. Board Match
  const pBoard = normalizeExamBoard(pMeta.board || pMeta.exam_board || pMeta.examBoard || '');
  const sBoard = normalizeExamBoard(sMeta.board || sMeta.exam_board || sMeta.examBoard || sMeta.examDetails?.board || '');

  if (!pBoard || !sBoard || pBoard !== sBoard) return false;

  // 2. Series Match
  const pSeries = normalizeExamSeries(pMeta.exam_series || pMeta.series || '', pBoard).toLowerCase();
  const sSeriesRaw = sMeta.exam_series || sMeta.series || sMeta.date || sMeta.examDetails?.exam_series || '';
  const sSeries = normalizeExamSeries(sSeriesRaw, sBoard).toLowerCase();

  const seriesMatch = pSeries === sSeries ||
    pSeries === sSeries.replace(/^june\s+/i, '') ||
    sSeries === pSeries.replace(/^june\s+/i, '');

  if (!seriesMatch) return false;

  // 3. Code Match
  const pCode = (pMeta.code || pMeta.exam_code || pMeta.paperCode || '').trim().toLowerCase();
  const sCode = (sMeta.code || sMeta.exam_code || sMeta.paperCode || sMeta.examDetails?.code || sMeta.paper_code || '').trim().toLowerCase();

  return pCode && sCode && pCode === sCode;
};

/**
 * Compare Exam Paper and Marking Scheme structure
 * Returns an array of mismatch descriptions or empty array if match
 */
const checkStructureMismatch = (paperInput, schemeInput) => {
  if (!paperInput || !schemeInput) return [];
  
  // Robust Extraction: Handle if we were passed full objects or just the lists
  const questions1 = Array.isArray(paperInput) ? paperInput : (paperInput.questions || []);
  const questions2 = (!Array.isArray(schemeInput) && schemeInput.questions) ? schemeInput.questions : schemeInput;
  const mismatches = [];

  const normId = (id) => {
    if (!id) return '';
    let nid = String(id).toLowerCase().trim();
    nid = nid.replace(/^q(?:uestion)?\.?\s*(\d)/, '$1');
    // Keep only alphanumeric to match "3(a)" vs "3a"
    return nid.replace(/[^a-z0-9]/g, '');
  };

  // Helper to build a flat map of all canonical identifiers
  const getFlattenedIds = (data, isScheme = false) => {
    const ids = new Set();
    
    const processRecursive = (item, parentId = '', keyId = '') => {
      if (!item) return;
      
      // Determine Identity
      // 🚨 CRITICAL: For papers (Array), we prioritize internal fields (number/part) over the array index (keyId).
      // For schemes (Object Map), the key IS the primary ID.
      let rawId = '';
      if (isScheme && keyId) {
        rawId = keyId;
      } else {
        rawId = item.part || item.question_part || item.number || item.questionNumber || item.question_number || item.question_part || keyId || '';
      }
      
      const currentId = normId(rawId);
      
      // If we are deep nesting, join with no separator to match flat keys like "3ai"
      // But if root has no ID, we'll handle that in the caller.
      // Avoid double-prefixing when the child ID is already fully qualified
      // (e.g. parent "1" + child "1.2" must be "12", not "112").
      const rawStr = String(rawId).toLowerCase().trim();
      const alreadyQualified = parentId && (
        rawStr.startsWith(`${parentId}.`) ||
        (currentId.startsWith(parentId) && /^[a-z]/.test(currentId.slice(parentId.length)))
      );
      const fullId = parentId && !alreadyQualified ? `${parentId}${currentId}` : currentId;

      // Identify Children
      const children = item.subQuestions || item.sub_questions || item.questions;
      const subList = [];
      
      if (Array.isArray(children)) {
        subList.push(...children.map(c => ({ item: c, key: '' })));
      } else if (children && typeof children === 'object' && !children.marks) { // Not a leaf node with a 'questions' field (unlikely)
        Object.entries(children).forEach(([k, v]) => subList.push({ item: v, key: k }));
      }

      if (subList.length > 0) {
        // It's a container - process children
        subList.forEach(c => processRecursive(c.item, fullId, c.key));
      } else if (fullId) {
        // It's a leaf node - add the identifier
        ids.add(fullId);
      }
    };

    // Root level handling
    if (Array.isArray(data)) {
      data.forEach((q, i) => processRecursive(q, '', ''));
    } else if (data && typeof data === 'object') {
      Object.entries(data).forEach(([k, v]) => processRecursive(v, '', k));
    }
    
    return ids;
  };

  const ids1 = getFlattenedIds(questions1, false);
  const ids2 = getFlattenedIds(questions2, true);

  const paperIdsList = Array.from(ids1);
  const schemeIdsList = Array.from(ids2);

  // 1. Check Paper -> Scheme (Are all paper questions covered?)
  paperIdsList.forEach(pId => {
    if (!ids2.has(pId)) {
      mismatches.push(`Missing in Scheme: Paper Question "${pId}"`);
    }
  });

  // 2. Check Scheme -> Paper (Are there extra marks in scheme?)
  schemeIdsList.forEach(sId => {
    if (!ids1.has(sId)) {
      mismatches.push(`Missing in Paper: Scheme Question "${sId}"`);
    }
  });

  return mismatches;
};

/**
 * Categorize model into Free, Thinking, or Pro tier
 * @param {string} modelName
 * @returns {{ tier: 'free' | 'thinking' | 'pro', label: string }}
 */
const getModelTierInfo = (modelName) => {
  if (!modelName || typeof modelName !== 'string') {
    return { tier: 'free', label: 'Free' };
  }
  const lower = modelName.toLowerCase().trim();

  // Pro tier (Argon, GPT-4o, 2.5-pro, 1.5-pro, or explicit pro)
  if (
    lower === 'pro' ||
    lower.includes('argon') ||
    lower.includes('2.5-pro') ||
    lower.includes('1.5-pro') ||
    (lower.includes('gpt-4o') && !lower.includes('mini'))
  ) {
    return { tier: 'pro', label: 'Pro' };
  }

  // Thinking tier (reasoning models, 3.7-flash, 2.0-flash-thinking, or explicit thinking)
  if (
    lower === 'thinking' ||
    lower.includes('thinking') ||
    lower.includes('3.7-flash')
  ) {
    return { tier: 'thinking', label: 'Thinking' };
  }

  // Free tier (Gemini 3.8 Flash, Lite, Fast, etc.)
  return { tier: 'free', label: 'Free' };
};

/**
 * AdminPage component for managing AI model JSON data
 * @returns {JSX.Element} The admin page component
 */
function AdminPage() {
  // Get auth context
  const { getAuthToken } = useAuth();

  // State management
  const [loading, setLoading] = useState(true); // Still used for initial mount
  const [loadingJson, setLoadingJson] = useState(false);
  const [loadingMarking, setLoadingMarking] = useState(false);
  const [loadingBoundaries, setLoadingBoundaries] = useState(false);
  const [error, setError] = useState(null);
  const [jsonEntries, setJsonEntries] = useState([]);
  const [expandedJsonId, setExpandedJsonId] = useState(null);
  const [isDeletingAll, setIsDeletingAll] = useState(false);
  const [activeTab, setActiveTab] = useState('usage');
  const [examBoardFilter, setExamBoardFilter] = useState('All');
  const [qualificationFilter, setQualificationFilter] = useState('All');
  const [subjectFilter, setSubjectFilter] = useState('All');
  const [isSyncingAll, setIsSyncingAll] = useState(false);
  const [syncProgress, setSyncProgress] = useState({ current: 0, total: 0 });

  // JSON upload state
  const [jsonForm, setJsonForm] = useState({
    jsonData: ''
  });

  // Marking scheme state
  const [markingSchemeEntries, setMarkingSchemeEntries] = useState([]);
  const [expandedMarkingSchemeId, setExpandedMarkingSchemeId] = useState(null);
  const [isAuditingMarkTypes, setIsAuditingMarkTypes] = useState(false);
  const [auditProgress, setAuditProgress] = useState({ current: 0, total: 0 });
  const [markingSchemeForm, setMarkingSchemeForm] = useState({
    markingSchemeData: ''
  });

  // Grade boundaries state
  const [gradeBoundaryEntries, setGradeBoundaryEntries] = useState([]);
  const [expandedGradeBoundaryId, setExpandedGradeBoundaryId] = useState(null);
  const [gradeBoundaryForm, setGradeBoundaryForm] = useState({
    gradeBoundaryData: ''
  });
  const [isDeletingAllGradeBoundaries, setIsDeletingAllGradeBoundaries] = useState(false);

  // Examiner reports state
  const [loadingExaminerReports, setLoadingExaminerReports] = useState(false);
  const [examinerReportEntries, setExaminerReportEntries] = useState([]);
  const [expandedExaminerReportId, setExpandedExaminerReportId] = useState(null);
  const [examinerReportForm, setExaminerReportForm] = useState({
    examinerReportData: ''
  });
  const [isExaminerReportEditing, setIsExaminerReportEditing] = useState(false);
  const [editingExaminerReportId, setEditingExaminerReportId] = useState(null);
  const [isExaminerReportRawEditMode, setIsExaminerReportRawEditMode] = useState(false);
  const [examinerReportRawJsonBuffer, setExaminerReportRawJsonBuffer] = useState('');
  const [editedExaminerReportData, setEditedExaminerReportData] = useState(null);

  // Query tab state
  const [isClearingSessions, setIsClearingSessions] = useState(false);

  // Edit Mode State for Exam Papers
  const [isEditing, setIsEditing] = useState(false);
  const [editedExamData, setEditedExamData] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isRawEditMode, setIsRawEditMode] = useState(false);
  const [rawJsonBuffer, setRawJsonBuffer] = useState('');
  const [rawEditError, setRawEditError] = useState(null);

  // Edit Mode State for Marking Schemes
  const [isMarkingSchemeEditing, setIsMarkingSchemeEditing] = useState(false);
  const [editingMarkingSchemeId, setEditingMarkingSchemeId] = useState(null);
  const [isMarkingSchemeRawEditMode, setIsMarkingSchemeRawEditMode] = useState(false);
  const [markingSchemeRawJsonBuffer, setMarkingSchemeRawJsonBuffer] = useState('');
  const [editedMarkingSchemeData, setEditedMarkingSchemeData] = useState(null);


  // Usage tab state
  const [usageData, setUsageData] = useState([]);
  const [usageSummary, setUsageSummary] = useState({
    totalCost: 0,
    totalModelCost: 0,
    totalMathpixCost: 0,
    totalUsers: 0,
    totalSessions: 0,
    totalApiRequests: 0
  });
  const [usageFilter, setUsageFilter] = useState('day');
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [isClearingUsage, setIsClearingUsage] = useState(false);
  const [expandedAdminSessions, setExpandedAdminSessions] = useState(new Set());

  // Subscriptions tab state
  const [searchUserId, setSearchUserId] = useState('');
  const [userSubscription, setUserSubscription] = useState(null);
  const [userCredits, setUserCredits] = useState(null);
  const [loadingSubscription, setLoadingSubscription] = useState(false);
  const [adjustmentAmount, setAdjustmentAmount] = useState('');
  const [subscriptionsList, setSubscriptionsList] = useState([]);
  const [subscriptionsPage, setSubscriptionsPage] = useState(1);
  const [subscriptionsPagination, setSubscriptionsPagination] = useState({ total: 0, totalPages: 0 });
  const [loadingList, setLoadingList] = useState(false);
  const [subscriptionFilter, setSubscriptionFilter] = useState('active'); // Filter: 'active' or 'all'
  const [subscriptionMetrics, setSubscriptionMetrics] = useState({ activeCount: 0, scheduledChurnCount: 0, mrr: '0.00' });
  const [selectedAuditUser, setSelectedAuditUser] = useState(null);
  const [selectedSessionsUser, setSelectedSessionsUser] = useState(null);
  const [userSessionsList, setUserSessionsList] = useState([]);
  const [loadingUserSessions, setLoadingUserSessions] = useState(false);
  const [sessionLookupInput, setSessionLookupInput] = useState('');
  const [sessionActionLoading, setSessionActionLoading] = useState({});
  const [sessionActionFeedback, setSessionActionFeedback] = useState({});
  const DEFAULT_RECOVERY_EMAIL_NOTE =
    "We noticed a temporary system issue prevented your paper from being marked earlier — we're really sorry for the inconvenience! We've fixed the issue and completed the full marking for you free of charge (no credits were used).";
  const [emailComposerSessionId, setEmailComposerSessionId] = useState(null);
  const [emailDraftNote, setEmailDraftNote] = useState(DEFAULT_RECOVERY_EMAIL_NOTE);
  const [adminRemarkToast, setAdminRemarkToast] = useState(null);
  const [syncingStripe, setSyncingStripe] = useState(false);

  const handleOpenUserSessions = async (userStats) => {
    setSelectedSessionsUser({
      userId: userStats.userId,
      email: userStats.email || userStats.userId
    });
    setUserSessionsList([]);
    setSessionActionFeedback({});
    setLoadingUserSessions(true);
    try {
      const { data } = await ApiClient.get(`/api/admin/users/${encodeURIComponent(userStats.userId)}/sessions`);
      if (data?.success && Array.isArray(data.sessions)) {
        setUserSessionsList(data.sessions);
      }
    } catch (err) {
      console.error('Failed to load user sessions:', err);
      setSessionActionFeedback({
        __modal__: { type: 'error', text: err?.response?.data?.error || err?.message || 'Failed to load sessions' }
      });
    } finally {
      setLoadingUserSessions(false);
    }
  };

  const handleLookupSessionById = async () => {
    const sid = sessionLookupInput.trim();
    if (!sid) return;
    setSelectedSessionsUser({ userId: sid, email: `Session Lookup: ${sid}` });
    setUserSessionsList([]);
    setSessionActionFeedback({});
    setLoadingUserSessions(true);
    try {
      const { data } = await ApiClient.get(`/api/admin/sessions/${encodeURIComponent(sid)}`);
      if (data?.success && data.session) {
        setSelectedSessionsUser({
          userId: data.session.userId || sid,
          email: data.session.userEmail || data.session.userId || sid
        });
        setUserSessionsList([data.session]);
      }
    } catch (err) {
      console.error('Failed to look up session:', err);
      setSessionActionFeedback({
        __modal__: { type: 'error', text: err?.response?.data?.error || err?.message || 'Session not found' }
      });
    } finally {
      setLoadingUserSessions(false);
    }
  };

  const handleAdminRemarkSession = async (sessionRow) => {
    const sid = sessionRow.id;
    if (sessionActionLoading[sid]) return;
    const confirmed = window.confirm(
      `Re-mark session "${sessionRow.title}" (${sid}) using General Marking Scheme?\n\n` +
      `This will:\n` +
      `• Keep only the original user upload + the latest marked AI result (replacing any old retries or previous re-marks)\n` +
      `• Deduct 0 credits from the user\n\n` +
      `(This may take 1–3 minutes for long PDFs.)`
    );
    if (!confirmed) return;

    setSessionActionLoading((prev) => ({ ...prev, [sid]: 'remark' }));
    setSessionActionFeedback((prev) => ({ ...prev, [sid]: null }));
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    const prevDocTitle = document.title;
    try {
      const { data } = await ApiClient.post(
        `/api/admin/sessions/${encodeURIComponent(sid)}/remark`,
        { cleanupRetries: true, allowGenericSubjectMarking: true, model: 'fast' },
        { timeout: 600000 }
      );
      if (data?.success) {
        if (data.session) {
          setUserSessionsList((prev) => prev.map((s) => (s.id === sid ? { ...s, ...data.session } : s)));
        }
        const cleanedNote = data.cleanedMessagesRemoved > 0 ? `Cleaned ${data.cleanedMessagesRemoved} old/retry msg(s) · ` : '';
        const scoreNote = data.session?.scoreSummary ? `Score: ${data.session.scoreSummary}` : 'Marking complete';
        const summaryText = `✓ ${cleanedNote}${scoreNote}`;
        setSessionActionFeedback((prev) => ({
          ...prev,
          [sid]: { type: 'success', text: summaryText }
        }));
        setAdminRemarkToast({
          type: 'success',
          sessionId: sid,
          title: data.session?.title || sessionRow.title || sid,
          text: summaryText
        });
        if (document.hidden) {
          document.title = '✓ Re-mark Ready · Admin';
          const restoreTitle = () => {
            document.title = prevDocTitle;
            window.removeEventListener('focus', restoreTitle);
          };
          window.addEventListener('focus', restoreTitle);
          if ('Notification' in window && Notification.permission === 'granted') {
            new Notification('AI Marking Re-mark Complete', {
              body: `${data.session?.title || sessionRow.title} — ${scoreNote}`
            });
          }
        }
      } else {
        throw new Error(data?.error || 'Re-mark failed');
      }
    } catch (err) {
      const errText = err?.response?.data?.error || err?.message || 'Re-mark failed';
      setSessionActionFeedback((prev) => ({
        ...prev,
        [sid]: { type: 'error', text: errText }
      }));
      setAdminRemarkToast({
        type: 'error',
        sessionId: sid,
        title: sessionRow.title || sid,
        text: errText
      });
    } finally {
      setSessionActionLoading((prev) => ({ ...prev, [sid]: null }));
    }
  };

  const handleOpenEmailComposer = (sessionRow) => {
    setEmailComposerSessionId(sessionRow.id);
    setEmailDraftNote(DEFAULT_RECOVERY_EMAIL_NOTE);
  };

  const handleAdminSendCompletionEmail = async (sessionRow, customNoteOverride) => {
    const sid = sessionRow.id;
    if (sessionActionLoading[sid]) return;

    setSessionActionLoading((prev) => ({ ...prev, [sid]: 'email' }));
    setSessionActionFeedback((prev) => ({ ...prev, [sid]: null }));
    try {
      const { data } = await ApiClient.post(
        `/api/admin/sessions/${encodeURIComponent(sid)}/send-completion-email`,
        { customNote: typeof customNoteOverride === 'string' ? customNoteOverride : emailDraftNote }
      );
      if (data?.success) {
        setEmailComposerSessionId(null);
        setUserSessionsList((prev) =>
          prev.map((s) => (s.id === sid ? { ...s, lastCompletionEmailSentAt: data.sentAt || new Date().toISOString() } : s))
        );
        setSessionActionFeedback((prev) => ({
          ...prev,
          [sid]: { type: 'success', text: `✓ Email sent to ${data.sentTo}` }
        }));
      } else {
        throw new Error(data?.error || 'Failed to send email');
      }
    } catch (err) {
      setSessionActionFeedback((prev) => ({
        ...prev,
        [sid]: { type: 'error', text: err?.response?.data?.error || err?.message || 'Failed to send email' }
      }));
    } finally {
      setSessionActionLoading((prev) => ({ ...prev, [sid]: null }));
    }
  };

  const handleManageUserSubscription = async (userId) => {
    setActiveTab('subscriptions');
    setSearchUserId(userId);
    setLoadingSubscription(true);
    setSelectedAuditUser(null);
    try {
      const subResponse = await fetch(`http://localhost:5001/api/payment/user-subscription/${encodeURIComponent(userId)}`);
      if (subResponse.ok) {
        const subData = await subResponse.json();
        setUserSubscription(subData.subscription);
      } else {
        setUserSubscription(null);
      }

      const creditsResponse = await fetch(`http://localhost:5001/api/credits/${encodeURIComponent(userId)}`);
      if (creditsResponse.ok) {
        const creditsData = await creditsResponse.json();
        setUserCredits(creditsData);
      } else {
        setUserCredits(null);
      }
    } catch (err) {
      console.error('Error fetching subscription for user:', err);
    } finally {
      setLoadingSubscription(false);
    }
  };

  const handleVerifyStripeSync = async (userId) => {
    if (!userId) return;
    setSyncingStripe(true);
    try {
      const token = await getAuthToken();
      const response = await fetch(`http://localhost:5001/api/payment/verify-stripe-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ userId })
      });
      const data = await response.json();
      if (response.ok && data.synced) {
        alert('Stripe subscription successfully verified and synced!');
        if (data.firestoreSubscription) setUserSubscription(data.firestoreSubscription);
        if (data.firestoreCredits) setUserCredits(data.firestoreCredits);
      } else {
        alert(data.error || 'Failed to sync with Stripe');
      }
    } catch (err) {
      console.error('Error syncing with Stripe:', err);
      alert('Error verifying sync with Stripe');
    } finally {
      setSyncingStripe(false);
    }
  };

  const copyToClipboard = (text, label) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    alert(`Copied ${label} to clipboard!`);
  };

  // Memoized matching and structural check results
  // This prevents the "Triple Check" from running hundreds of times per render.
  const relationshipCache = useMemo(() => {
    const cache = {};
    jsonEntries.forEach(entry => {
      const matchingScheme = markingSchemeEntries.find(s => isPaperMatch(entry, s));
      let mismatches = [];
      let hasMismatch = false;
      let checkPerformed = false;

      if (matchingScheme && entry.isFullyLoaded && matchingScheme.isFullyLoaded) {
        mismatches = checkStructureMismatch(entry.questions || [], matchingScheme.questions || {});
        hasMismatch = mismatches.length > 0;
        checkPerformed = true;
      }

      cache[entry.id] = {
        matchingScheme,
        mismatches,
        hasMismatch,
        checkPerformed
      };
    });
    return cache;
  }, [jsonEntries, markingSchemeEntries]);

  // Constants removed - using ApiClient instead

  // Form validation
  const isJsonFormValid = useCallback(() => {
    return jsonForm.jsonData;
  }, [jsonForm]);

  const isMarkingSchemeFormValid = useCallback(() => {
    return markingSchemeForm.markingSchemeData.trim().length > 0;
  }, [markingSchemeForm.markingSchemeData]);

  const isGradeBoundaryFormValid = useCallback(() => {
    return gradeBoundaryForm.gradeBoundaryData.trim().length > 0;
  }, [gradeBoundaryForm.gradeBoundaryData]);

  const isExaminerReportFormValid = useCallback(() => {
    return examinerReportForm.examinerReportData.trim().length > 0;
  }, [examinerReportForm.examinerReportData]);

  // Reset forms to initial state
  const resetJsonForm = useCallback(() => {
    setJsonForm({
      jsonData: ''
    });
  }, []);

  const resetMarkingSchemeForm = useCallback(() => {
    setMarkingSchemeForm({
      markingSchemeData: ''
    });
  }, []);

  const resetGradeBoundaryForm = useCallback(() => {
    setGradeBoundaryForm({
      gradeBoundaryData: ''
    });
  }, []);

  const resetExaminerReportForm = useCallback(() => {
    setExaminerReportForm({
      examinerReportData: ''
    });
  }, []);



  // Load JSON entries from fullExamPaper
  const loadJsonEntries = useCallback(async (listOnly = true, silent = false) => {
    try {
      if (!silent) setLoadingJson(true);
      const authToken = await getAuthToken();
      const { data } = await ApiClient.get(`/api/admin/json/collections/fullExamPapers?listOnly=${listOnly}`);
      const entries = Array.isArray(data.entries) ? data.entries : [];

      // Sort entries by exam board, exam series, subject
      const sortedEntries = entries.sort((a, b) => {
        const examDataA = a.data || a;
        const examMetaA = examDataA.exam || examDataA.metadata || {};
        const examDataB = b.data || b;
        const examMetaB = examDataB.exam || examDataB.data?.exam || b.metadata || {}; // Added b.data?.exam for robustness

        const boardA = (examMetaA.board || examMetaA.exam_board || '').toLowerCase();
        const boardB = (examMetaB.board || examMetaB.exam_board || '').toLowerCase();
        if (boardA !== boardB) return boardA.localeCompare(boardB);

        const seriesA = (examMetaA.exam_series || '').toLowerCase();
        const seriesB = (examMetaB.exam_series || '').toLowerCase();
        if (seriesA !== seriesB) return seriesA.localeCompare(seriesB);

        const subjectA = (examMetaA.subject || examMetaA.qualification || '').toLowerCase();
        const subjectB = (examMetaB.subject || examMetaB.qualification || '').toLowerCase();
        return subjectA.localeCompare(subjectB);
      });

      setJsonEntries(sortedEntries);
      if (!silent) setLoadingJson(false);
      setLoading(false); // Clear initial mount loading
    } catch (e) {
      setError(`Failed to load JSON entries: ${e.message}`);
      setLoadingJson(false);
      setLoading(false);
      setTimeout(() => setError(null), 4000);
    }
  }, [getAuthToken]);

  // Fetch full details for a specific JSON entry
  const fetchJsonEntryDetails = useCallback(async (entryId) => {
    // Set local loading status to show row-level spinner
    setJsonEntries(prev => prev.map(e => e.id === entryId ? { ...e, isLoadingDetails: true } : e));
    
    try {
      // Add a cache-buster timestamp to ensure we get the absolute latest from Firestore
      const { data } = await ApiClient.get(`/api/admin/json/collections/fullExamPapers/${entryId}?t=${Date.now()}`);
      const fullEntry = normalizeExamContent(data.entry || data);

      setJsonEntries(prev => prev.map(entry => {
        if (entry.id === entryId) {
          // Keep top-level metadata like id and normalizeSeries, but overwrite
          // the rest with the fully rich object returned from API
          return {
            ...entry,
            ...fullEntry,
            data: fullEntry.data || fullEntry, // Ensures entry.data is populated if expected
            isFullyLoaded: true,
            isLoadingDetails: false
          };
        }
        return entry;
      }));
      return fullEntry;
    } catch (e) {
      console.error('Error fetching entry details:', e);
      setError(`Failed to load details: ${e.message}`);
      setJsonEntries(prev => prev.map(e => e.id === entryId ? { ...e, isLoadingDetails: false } : e));
      return null;
    }
  }, []);

  // Helper function to check if marking scheme exists for an exam paper
  const hasMarkingScheme = useCallback((examPaper) => {
    return markingSchemeEntries.some(scheme => isPaperMatch(examPaper, scheme));
  }, [markingSchemeEntries]);

  // Helper function to check if grade boundary exists for an exam paper
  const hasGradeBoundary = useCallback((examPaper) => {
    const examData = examPaper.data || examPaper;
    const examMeta = examData.exam || examData.metadata || {};

    const normalize = (str) => (str || '').toLowerCase().trim();

    const rawBoard = examMeta.board || examMeta.exam_board;
    const targetBoard = normalizeExamBoard(rawBoard);

    const rawSeries = examMeta.exam_series;
    const targetSeries = normalize(normalizeExamSeries(rawSeries, targetBoard));

    const targetSubject = normalize(examMeta.subject || '');
    const targetQual = normalize(examMeta.qualification || '');
    const targetCode = normalize(examMeta.code || examMeta.exam_code || examMeta.paperCode || '');

    if (!targetBoard || !targetSeries) return false;

    return gradeBoundaryEntries.some(entry => {
      const boundaryData = entry.data || entry;
      const boundaryBoardRaw = boundaryData.exam_board || boundaryData.board;
      const boundaryBoard = normalizeExamBoard(boundaryBoardRaw);

      const boundarySeriesRaw = boundaryData.exam_series || boundaryData.series;
      const boundarySeries = normalize(normalizeExamSeries(boundarySeriesRaw, boundaryBoard));

      // 1. Board Match
      const boardMatch = boundaryBoard === targetBoard ||
        boundaryBoard.includes(targetBoard) ||
        targetBoard.includes(boundaryBoard);

      if (!boardMatch) return false;

      // 2. Series Match (Exact normalized)
      if (boundarySeries !== targetSeries) return false;

      // 3. Subject/Code/Qual Match
      const subjects = boundaryData.subjects || [];
      return subjects.some(subj => {
        const subjectName = normalize(subj.name);
        const subjectCode = normalize(subj.code);
        const subjectLevel = normalize(subj.level || subj.qualification || boundaryData.qualification || '');

        // Extract subject code from exam code (e.g., "1MA1/1H" -> "1MA1")
        const examCodePrefix = targetCode.split('/')[0];

        // Check if subject code matches prefix (e.g. "1ma1" === "1ma1")
        const codeMatch = subjectCode && (subjectCode === examCodePrefix || targetCode.startsWith(subjectCode));

        // Qualification Level Check (Stricter)
        const levelMatch = !targetQual || !subjectLevel || 
          targetQual === subjectLevel || 
          targetQual.includes(subjectLevel) || 
          subjectLevel.includes(targetQual);
        
        if (!levelMatch) return false;

        // Subject check - prioritize code match, fallback to exact-ish name match
        if (codeMatch) return true;
        
        if (targetSubject && subjectName) {
           return subjectName === targetSubject || 
                  subjectName === `${targetQual} ${targetSubject}`.trim() ||
                  subjectName === `${targetSubject} ${targetQual}`.trim();
        }

        return false;
      });
    });
  }, [gradeBoundaryEntries]);

  // Load marking scheme entries
  const loadMarkingSchemeEntries = useCallback(async (listOnly = true, silent = false) => {
    try {
      if (!silent) setLoadingMarking(true);
      const authToken = await getAuthToken();
      const { data } = await ApiClient.get(`/api/admin/json/collections/markingSchemes?listOnly=${listOnly}`);
      const entries = data.entries || [];

      // Sort entries by exam board, exam series
      const sortedEntries = entries.sort((a, b) => {
        const examDetailsA = a.examDetails || a.markingSchemeData?.examDetails || {};
        const examDetailsB = b.examDetails || b.markingSchemeData?.examDetails || {};

        const boardA = (examDetailsA.board || examDetailsA.exam_board || '').toLowerCase();
        const boardB = (examDetailsB.board || examDetailsB.exam_board || '').toLowerCase();
        if (boardA !== boardB) return boardA.localeCompare(boardB);

        const seriesA = (examDetailsA.exam_series || examDetailsA.date || '').toLowerCase();
        const seriesB = (examDetailsB.exam_series || examDetailsB.date || '').toLowerCase();
        return seriesA.localeCompare(seriesB);
      });

      setMarkingSchemeEntries(sortedEntries);
      setLoadingMarking(false);
      setLoading(false);
    } catch (error) {
      console.error('Error loading marking scheme entries:', error);
      setMarkingSchemeEntries([]);
      setLoadingMarking(false);
      setLoading(false);
    }
  }, [getAuthToken]);

  // Fetch full details for a specific marking scheme
  const fetchMarkingSchemeDetails = useCallback(async (entryId) => {
    // Set local loading status to show row-level spinner
    setMarkingSchemeEntries(prev => prev.map(e => e.id === entryId ? { ...e, isLoadingDetails: true } : e));
    
    try {
      const { data } = await ApiClient.get(`/api/admin/json/collections/markingSchemes/${entryId}`);
      const fullEntry = normalizeExamContent(data.entry || data);

      setMarkingSchemeEntries(prev => prev.map(entry =>
        entry.id === entryId ? {
          ...entry,
          ...fullEntry,
          markType: fullEntry.markType || entry.markType, // Keep local markType if server didn't send it
          isFullyLoaded: true,
          isLoadingDetails: false
        } : entry
      ));
      return fullEntry;
    } catch (e) {
      console.error('Error fetching marking scheme details:', e);
      setError(`Failed to load marking scheme details: ${e.message}`);
      setMarkingSchemeEntries(prev => prev.map(e => e.id === entryId ? { ...e, isLoadingDetails: false } : e));
      return null;
    }
  }, []);

  // Load grade boundary entries
  const loadGradeBoundaryEntries = useCallback(async () => {
    try {
      setLoadingBoundaries(true);
      const authToken = await getAuthToken();
      const { data } = await ApiClient.get('/api/admin/json/collections/gradeBoundaries');
      setGradeBoundaryEntries(data.entries || []);
      setLoadingBoundaries(false);
      setLoading(false);
    } catch (error) {
      console.error('Error loading grade boundary entries:', error);
      setGradeBoundaryEntries([]);
      setLoadingBoundaries(false);
      setLoading(false);
    }
  }, [getAuthToken]);

  // Load examiner report entries
  const loadExaminerReportEntries = useCallback(async (listOnly = true, silent = false) => {
    try {
      if (!silent) setLoadingExaminerReports(true);
      await getAuthToken();
      const { data } = await ApiClient.get(`/api/admin/json/collections/examinerReports?listOnly=${listOnly}`);
      const entries = data.entries || [];
      setExaminerReportEntries(entries);
      setLoadingExaminerReports(false);
      setLoading(false);
    } catch (error) {
      console.error('Error loading examiner report entries:', error);
      setExaminerReportEntries([]);
      setLoadingExaminerReports(false);
      setLoading(false);
    }
  }, [getAuthToken]);

  const fetchExaminerReportDetails = useCallback(async (entryId) => {
    setExaminerReportEntries(prev => prev.map(e => e.id === entryId ? { ...e, isLoadingDetails: true } : e));
    try {
      const { data } = await ApiClient.get(`/api/admin/json/collections/examinerReports/${entryId}`);
      const fullEntry = data.entry || data;
      setExaminerReportEntries(prev => prev.map(entry =>
        entry.id === entryId ? {
          ...entry,
          ...fullEntry,
          isFullyLoaded: true,
          isLoadingDetails: false
        } : entry
      ));
      return fullEntry;
    } catch (e) {
      console.error('Error fetching examiner report details:', e);
      setError(`Failed to load examiner report details: ${e.message}`);
      setExaminerReportEntries(prev => prev.map(e => e.id === entryId ? { ...e, isLoadingDetails: false } : e));
      return null;
    }
  }, []);

  const hasExaminerReport = useCallback((examPaper) => {
    return examinerReportEntries.some(rep => isPaperMatch(examPaper, rep));
  }, [examinerReportEntries]);

  // User filters state
  const [userFilters, setUserFilters] = useState({
    userId: '',
    startDate: '',
    endDate: ''
  });

  // Expanded usage sessions state


  // Load usage data
  const loadUsageData = useCallback(async (filter = 'all') => {
    try {
      setLoadingUsage(true);
      const authToken = await getAuthToken();
      const { data } = await ApiClient.get(
        `/api/admin/usage?filter=${filter}`
      );

      if (data.success) {
        setUsageData(data.usage || []);
        setUsageSummary(data.summary || {
          totalCost: 0,
          totalModelCost: 0,
          totalMathpixCost: 0,
          totalUsers: 0,
          totalSessions: 0,
          totalApiRequests: 0
        });
      }
    } catch (e) {
      setError(`Failed to load usage data: ${e.message}`);
      setTimeout(() => setError(null), 4000);
    } finally {
      setLoadingUsage(false);
      setLoading(false);
    }
  }, [getAuthToken]);

  // Delete all JSON entries
  const deleteAllJsonEntries = useCallback(async () => {
    if (!window.confirm('Are you sure you want to delete ALL exam paper data? This action cannot be undone.')) {
      return;
    }

    setIsDeletingAll(true);
    try {
      const authToken = await getAuthToken();
      const { data: result } = await ApiClient.delete('/api/admin/json/collections/fullExamPapers/clear-all');
      setJsonEntries([]);
      setError(`✅ All exam paper data has been deleted successfully.`);
      setTimeout(() => setError(null), 5000);
    } catch (error) {
      console.error('Error deleting all entries:', error);
      setError(`Error deleting all entries: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    } finally {
      setIsDeletingAll(false);
    }
  }, [getAuthToken]);

  // Delete individual JSON entry
  const deleteJsonEntry = useCallback(async (entryId) => {
    if (!window.confirm('Are you sure you want to delete this exam paper? This action cannot be undone.')) {
      return;
    }

    try {
      const authToken = await getAuthToken();
      const { data: result } = await ApiClient.delete(`/api/admin/json/collections/fullExamPapers/${entryId}`);
      setJsonEntries(prev => prev.filter(entry => entry.id !== entryId));
      setError(`✅ Exam paper deleted successfully.`);
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error deleting entry:', error);
      setError(`Error deleting entry: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [getAuthToken]);

  // Handle Edit Mode
  const enableEditMode = useCallback((entry) => {
    const examData = entry.data || entry;
    // Normalize data (includes deep copy and field unification)
    setEditedExamData(normalizeExamContent(JSON.parse(JSON.stringify(examData))));
    setEditingId(entry.id);
    setIsEditing(true);
    setIsRawEditMode(false);
    setRawJsonBuffer('');
    setRawEditError(null);
    setExpandedJsonId(entry.id); // Ensure it's expanded
  }, []);

  const cancelEditMode = useCallback(() => {
    setIsEditing(false);
    setEditedExamData(null);
    setEditingId(null);
    setIsRawEditMode(false);
    setRawJsonBuffer('');
    setRawEditError(null);
  }, []);

  // Marking Scheme Edit Helpers
  const enableMarkingSchemeEditMode = useCallback((entry) => {
    const schemeData = entry.markingSchemeData || entry;
    // Normalize data (includes deep copy and field unification)
    setEditedMarkingSchemeData(normalizeExamContent(JSON.parse(JSON.stringify(schemeData))));
    setEditingMarkingSchemeId(entry.id);
    setIsMarkingSchemeEditing(true);
    setExpandedMarkingSchemeId(entry.id);
  }, []);

  const cancelMarkingSchemeEditMode = useCallback(() => {
    setIsMarkingSchemeEditing(false);
    setEditedMarkingSchemeData(null);
    setEditingMarkingSchemeId(null);
    setIsMarkingSchemeRawEditMode(false);
    setMarkingSchemeRawJsonBuffer('');
  }, []);

  const toggleMarkingSchemeRawEditMode = useCallback(() => {
    if (!isMarkingSchemeRawEditMode) {
      setMarkingSchemeRawJsonBuffer(JSON.stringify(editedMarkingSchemeData, null, 2));
      setIsMarkingSchemeRawEditMode(true);
    } else {
      try {
        const parsed = JSON.parse(markingSchemeRawJsonBuffer);
        setEditedMarkingSchemeData(parsed);
        setIsMarkingSchemeRawEditMode(false);
      } catch (e) {
        setError(`Invalid JSON: ${e.message}`);
        setTimeout(() => setError(null), 3000);
      }
    }
  }, [isMarkingSchemeRawEditMode, editedMarkingSchemeData, markingSchemeRawJsonBuffer]);

  // Examiner Report Edit Helpers
  const enableExaminerReportEditMode = useCallback((entry) => {
    const reportData = entry.examinerReportData || entry;
    const cloned = JSON.parse(JSON.stringify(reportData));
    setEditedExaminerReportData(cloned);
    setExaminerReportRawJsonBuffer(JSON.stringify(cloned, null, 2));
    setEditingExaminerReportId(entry.id);
    setIsExaminerReportEditing(true);
    setIsExaminerReportRawEditMode(true);
    setExpandedExaminerReportId(entry.id);
  }, []);

  const cancelExaminerReportEditMode = useCallback(() => {
    setIsExaminerReportEditing(false);
    setEditedExaminerReportData(null);
    setEditingExaminerReportId(null);
    setIsExaminerReportRawEditMode(false);
    setExaminerReportRawJsonBuffer('');
  }, []);

  const toggleExaminerReportRawEditMode = useCallback(() => {
    if (!isExaminerReportRawEditMode) {
      setExaminerReportRawJsonBuffer(JSON.stringify(editedExaminerReportData, null, 2));
      setIsExaminerReportRawEditMode(true);
    } else {
      try {
        const parsed = JSON.parse(examinerReportRawJsonBuffer);
        setEditedExaminerReportData(parsed);
        setIsExaminerReportRawEditMode(false);
      } catch (e) {
        setError(`Invalid JSON: ${e.message}`);
        setTimeout(() => setError(null), 3000);
      }
    }
  }, [isExaminerReportRawEditMode, editedExaminerReportData, examinerReportRawJsonBuffer]);

  const toggleRawEditMode = useCallback(() => {
    setRawEditError(null);
    if (!isRawEditMode) {
      // Switching TO Raw
      setRawJsonBuffer(JSON.stringify(editedExamData, null, 2));
      setIsRawEditMode(true);
    } else {
      // Switching FROM Raw
      try {
        const parsed = JSON.parse(rawJsonBuffer);
        setEditedExamData(parsed);
        setIsRawEditMode(false);
      } catch (e) {
        const msg = `Invalid JSON: ${e.message}`;
        setRawEditError(msg);
        setError(msg);
        setTimeout(() => setError(null), 3000);
      }
    }
  }, [isRawEditMode, editedExamData, rawJsonBuffer]);

  const handleMetadataChange = useCallback((field, value) => {
    setEditedExamData(prev => {
      const updated = { ...prev };
      const applyField = (targetObj) => {
        const next = { ...targetObj, [field]: value };
        if (field === 'board') next.exam_board = value;
        if (field === 'code') next.exam_code = value;
        return next;
      };
      if (updated.metadata) {
        updated.metadata = applyField(updated.metadata);
      } else if (updated.exam) {
        updated.exam = applyField(updated.exam);
      } else {
        updated.metadata = applyField({});
      }
      return updated;
    });
  }, []);

  const handleQuestionFieldChange = useCallback((qIndex, field, value) => {
    setEditedExamData(prev => {
      const updated = { ...prev };
      if (updated.questions && updated.questions[qIndex]) {
        const q = { ...updated.questions[qIndex] };
        
        // Smart update for parent question fields
        let targetField = field;
        if (field === 'number') {
          if (q.question_number !== undefined) targetField = 'question_number';
          else if (q.questionNumber !== undefined) targetField = 'questionNumber';
        } else if (field === 'text') {
          if (q.question_text !== undefined) targetField = 'question_text';
          else if (q.questionText !== undefined) targetField = 'questionText';
        }

        q[targetField] = value;
        updated.questions[qIndex] = q;
      }
      return updated;
    });
  }, []);

  const handleSubQuestionFieldChange = useCallback((qIndex, sIndex, field, value) => {
    setEditedExamData(prev => {
      const updated = { ...prev };
      if (updated.questions && updated.questions[qIndex]) {
        const q = updated.questions[qIndex];
        if (q && (q.subQuestions || q.sub_questions)) {
          const subQsOriginal = q.subQuestions || q.sub_questions;
          if (subQsOriginal && subQsOriginal[sIndex]) {
            const subQs = [...subQsOriginal];
            const sub = { ...subQs[sIndex] };
            
            // Smart update: if we're updating 'part' or 'text' but the object uses snake_case, update the snake_case field
            let targetField = field;
            if (field === 'part') {
               if (sub.question_part !== undefined) targetField = 'question_part';
               else if (sub.part !== undefined) targetField = 'part';
               else if (sub.number !== undefined) targetField = 'number';
            } else if (field === 'text') {
               if (sub.question_text !== undefined) targetField = 'question_text';
               else if (sub.questionText !== undefined) targetField = 'questionText';
               else if (sub.text !== undefined) targetField = 'text';
            }
            
            sub[targetField] = value;
            subQs[sIndex] = sub;

            // Re-assign back to the correct field
            if (q.sub_questions) q.sub_questions = subQs;
            else q.subQuestions = subQs;
          }
        }
      }
      return updated;
    });
  }, []);

  const handleMarkChange = useCallback((questionIndex, newMarks) => {
    handleQuestionFieldChange(questionIndex, 'marks', newMarks);
  }, [handleQuestionFieldChange]);

  const handleSubQuestionMarkChange = useCallback((questionIndex, subQuestionIndex, newMarks) => {
    handleSubQuestionFieldChange(questionIndex, subQuestionIndex, 'marks', newMarks);
  }, [handleSubQuestionFieldChange]);

  const addSubQuestion = useCallback((qIndex) => {
    setEditedExamData(prev => {
      const updated = { ...prev };
      if (updated.questions && updated.questions[qIndex]) {
        const q = updated.questions[qIndex];
        const subQs = [...(q.subQuestions || q.sub_questions || [])];

        // Determine next part letter (a, b, c...)
        const nextPartLetter = String.fromCharCode(97 + subQs.length);
        
        // Smart creation: use the format of existing sub-questions if available
        const newSub = { marks: '0' };
        if (subQs.length > 0) {
          const firstSub = subQs[0];
          if (firstSub.question_part !== undefined) newSub.question_part = nextPartLetter;
          else newSub.part = nextPartLetter;
          
          if (firstSub.question_text !== undefined) newSub.question_text = '';
          else if (firstSub.questionText !== undefined) newSub.questionText = '';
          else newSub.text = '';
        } else {
          // Default to camelCase if no siblings exist
          newSub.part = nextPartLetter;
          newSub.text = '';
        }

        subQs.push(newSub);

        // Maintain original key (subQuestions or sub_questions)
        if (q.sub_questions) q.sub_questions = subQs;
        else q.subQuestions = subQs; // Default to camelCase
      }
      return updated;
    });
  }, []);

  const removeSubQuestion = useCallback((qIndex, sIndex) => {
    setEditedExamData(prev => {
      const updated = { ...prev };
      if (updated.questions && updated.questions[qIndex]) {
        const q = updated.questions[qIndex];
        const subQs = [...(q.subQuestions || q.sub_questions || [])];
        subQs.splice(sIndex, 1);

        if (q.subQuestions) q.subQuestions = subQs;
        else if (q.sub_questions) q.sub_questions = subQs;
      }
      return updated;
    });
  }, []);

  const removeQuestion = useCallback((qIndex) => {
    setEditedExamData(prev => {
      const updated = { ...prev };
      if (updated.questions) {
        const questions = [...updated.questions];
        questions.splice(qIndex, 1);
        updated.questions = questions;
      }
      return updated;
    });
  }, []);

  /**
   * Extract all question/sub-question numbers and copy to clipboard (V10 Admin)
   */
  const extractAndCopyQuestionNumbers = useCallback((entry) => {
    try {
      const examData = entry.data || entry;
      const questions = examData.questions || [];
      const list = [];

      questions.forEach((q, qIndex) => {
        const parentNum = (q.number || q.question_number || q.questionNumber || (qIndex + 1)).toString().trim();
        const subQs = q.subQuestions || q.sub_questions || [];

        if (subQs.length > 0) {
          subQs.forEach((sq, sIndex) => {
            const part = (sq.part || sq.question_part || sq.subQuestionNumber || String.fromCharCode(97 + sIndex)).toString().trim();
            let fullNum;
            if (/^\d+$/.test(part)) {
              // Numeric sub-part (e.g. parent "1" + part "1" -> "1.1")
              fullNum = `${parentNum}.${part}`;
            } else if (part.startsWith('.')) {
              fullNum = `${parentNum}${part}`;
            } else if (part.toLowerCase().startsWith(`${parentNum.toLowerCase()}.`)) {
              fullNum = part;
            } else {
              fullNum = `${parentNum}${part}`;
            }
            list.push(fullNum);
          });
        } else {
          list.push(parentNum);
        }
      });

      // Join with newlines (Preserve document order)
      const textToCopy = list.join('\n');

      if (textToCopy) {
        navigator.clipboard.writeText(textToCopy).then(() => {
          setError('📋 Question list copied to clipboard');
          setTimeout(() => setError(null), 2000);
        }).catch(err => {
          console.error('Failed to copy question numbers:', err);
        });
      }
    } catch (error) {
      console.error('Error in extractAndCopyQuestionNumbers:', error);
    }
  }, [setError]);

  const saveExamPaperChanges = useCallback(async () => {
    if (!editingId) return;

    setRawEditError(null);
    let finalData = editedExamData;

    // If in raw mode, parse the buffer first
    if (isRawEditMode) {
      try {
        finalData = JSON.parse(rawJsonBuffer);
      } catch (e) {
        const msg = `Cannot save: Invalid JSON structure. ${e.message}`;
        setRawEditError(msg);
        setError(msg);
        setTimeout(() => setError(null), 5000);
        return;
      }
    }

    if (!finalData || typeof finalData !== 'object') return;

    // Strip client-only UI metadata before sending PATCH
    const { _isNormalized, isFullyLoaded, isLoadingDetails, id: _ignoredId, ...payloadToSend } = finalData;

    setIsSaving(true);
    try {
      await getAuthToken();
      const response = await ApiClient.patch(`/api/admin/json/collections/fullExamPapers/${editingId}`, payloadToSend);
      const savedEntry = response?.data?.entry
        ? normalizeExamContent(response.data.entry)
        : normalizeExamContent(payloadToSend);

      // Update BOTH top-level fields and nested entry.data so every view reflects the saved result
      setJsonEntries(prev => prev.map(entry => {
        if (entry.id === editingId) {
          return {
            ...entry,
            ...savedEntry,
            id: entry.id,
            data: savedEntry.data || savedEntry,
            isFullyLoaded: true,
          };
        }
        return entry;
      }));

      setError('✅ Changes saved successfully');
      setIsEditing(false);
      setEditedExamData(null);
      setEditingId(null);
      setIsRawEditMode(false);
      setRawJsonBuffer('');
      setRawEditError(null);
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error saving changes:', error);
      const msg = error?.response?.data?.error || error.message;
      setRawEditError(`Failed to save changes: ${msg}`);
      setError(`Failed to save changes: ${msg}`);
    } finally {
      setIsSaving(false);
    }
  }, [editedExamData, editingId, getAuthToken, isRawEditMode, rawJsonBuffer]);

  const saveMarkingSchemeChanges = useCallback(async () => {
    if (!editingMarkingSchemeId) return;

    let finalData = editedMarkingSchemeData;

    if (isMarkingSchemeRawEditMode) {
      try {
        finalData = JSON.parse(markingSchemeRawJsonBuffer);
      } catch (e) {
        setError(`Cannot save: Invalid JSON structure. ${e.message}`);
        setTimeout(() => setError(null), 5000);
        return;
      }
    }

    if (!finalData) return;

    // Guard: Ensure questions are present (avoid accidental save of light metadata)
    if (!finalData.questions || (typeof finalData.questions === 'object' && Object.keys(finalData.questions).length === 0)) {
      if (!window.confirm('Warning: Marking scheme questions appear to be missing or empty. Save anyway?')) {
        return;
      }
    }

    // "Heal" data during save by applying deep normalization one last time
    const dataToSave = normalizeExamContent(finalData);

    setIsSaving(true);
    try {
      const authToken = await getAuthToken();
      
      // Wrap payload in markingSchemeData if the original had it (preserving nesting)
      const originalEntry = markingSchemeEntries.find(e => e.id === editingMarkingSchemeId);
      const payload = (originalEntry && originalEntry.markingSchemeData) 
        ? { markingSchemeData: dataToSave } 
        : dataToSave;

      await ApiClient.patch(`/api/admin/json/collections/markingSchemes/${editingMarkingSchemeId}`, payload);

      // Invalidate relationship status for matching papers
      await invalidateStatusForMatches('markingScheme', dataToSave);

      // Update local state - ensure we merge healed data correctly
      setMarkingSchemeEntries(prev => prev.map(entry => {
        if (entry.id === editingMarkingSchemeId) {
          if (entry.markingSchemeData) {
             return { ...entry, markingSchemeData: dataToSave, isFullyLoaded: true };
          }
          return { ...entry, ...dataToSave, isFullyLoaded: true };
        }
        return entry;
      }));


      setError('✅ Marking scheme healed and saved successfully');
      setIsMarkingSchemeEditing(false);
      setEditedMarkingSchemeData(null);
      setEditingMarkingSchemeId(null);
      setIsMarkingSchemeRawEditMode(false);
      setMarkingSchemeRawJsonBuffer('');
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error saving marking scheme:', error);
      setError(`Failed to save marking scheme: ${error.message}`);
    } finally {
      setIsSaving(false);
    }
  }, [editedMarkingSchemeData, editingMarkingSchemeId, getAuthToken, isMarkingSchemeRawEditMode, markingSchemeRawJsonBuffer]);

  const saveExaminerReportChanges = useCallback(async () => {
    if (!editingExaminerReportId) return;

    let finalData = editedExaminerReportData;
    if (isExaminerReportRawEditMode) {
      try {
        finalData = JSON.parse(examinerReportRawJsonBuffer);
      } catch (e) {
        setError(`Cannot save: Invalid JSON structure. ${e.message}`);
        setTimeout(() => setError(null), 5000);
        return;
      }
    }

    if (!finalData) return;

    setIsSaving(true);
    try {
      await getAuthToken();
      await ApiClient.patch(`/api/admin/json/collections/examinerReports/${editingExaminerReportId}`, finalData);

      setExaminerReportEntries(prev => prev.map(entry => {
        if (entry.id === editingExaminerReportId) {
          return { ...entry, ...finalData, isFullyLoaded: true };
        }
        return entry;
      }));

      setError('✅ Examiner report saved successfully');
      setIsExaminerReportEditing(false);
      setEditedExaminerReportData(null);
      setEditingExaminerReportId(null);
      setIsExaminerReportRawEditMode(false);
      setExaminerReportRawJsonBuffer('');
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error saving examiner report:', error);
      setError(`Failed to save examiner report: ${error.message}`);
    } finally {
      setIsSaving(false);
    }
  }, [editedExaminerReportData, editingExaminerReportId, getAuthToken, isExaminerReportRawEditMode, examinerReportRawJsonBuffer]);

  /**
   * Status Invalidation: Resets relationshipStatus for papers when dependencies change.
   * This ensures that "YES" doesn't stay stale if a marking scheme or boundary is modified.
   */
  const invalidateStatusForMatches = useCallback(async (type, data) => {
    if (!data) return;
    
    // Find all papers that might be affected
    const matchingPapers = jsonEntries.filter(paper => {
      if (type === 'markingScheme') {
        const fullPaper = paper.data || paper;
        return isPaperMatch(fullPaper, data);
      }
      if (type === 'gradeBoundary') {
        return hasGradeBoundary(paper);
      }
      return false;
    });

    if (matchingPapers.length === 0) return;


    // Perform individual updates to Firestore
    const updatePromises = matchingPapers.map(async (paper) => {
      try {
        await ApiClient.patch(`/api/admin/json/collections/fullExamPapers/${paper.id}/relationship-status`, {
          relationshipStatus: null
        });
        return paper.id;
      } catch (err) {
        console.error(`[Invalidate] Failed for ${paper.id}:`, err);
        return null;
      }
    });

    const results = await Promise.all(updatePromises);
    const successIds = new Set(results.filter(id => id !== null));

    // Update local state en-masse
    if (successIds.size > 0) {
      setJsonEntries(prev => prev.map(e => 
        successIds.has(e.id) ? { ...e, relationshipStatus: null } : e
      ));
    }
  }, [jsonEntries, hasGradeBoundary]);

  // Validation Helper
  const getValidationErrors = useCallback((data) => {
    const errors = {
      totalMismatch: false,
      questionMismatches: {}, // Map of question index -> {parent, sub}
      audit: {}
    };
    if (!data || !data.questions) return errors;

    const { total: totalMarks, audit } = calculateExamTotalMarksDetailed(data.questions);
    errors.audit = audit;

    // Check total marks (Board-specific GCSE Maths check)
    const subject = (data.metadata?.subject || data.exam?.subject || '').toLowerCase();
    const board = normalizeExamBoard(data.metadata?.board || data.exam?.board || data.metadata?.exam_board || data.exam?.exam_board || '');
    const qual = (data.metadata?.qualification || data.exam?.qualification || '');

    const isGCSEMaths = (subject.includes('math') || subject.includes('mathematics')) && (qual.includes('GCSE') || qual.includes('IGCSE'));

    if (isGCSEMaths) {
      // OCR J560 is 100 marks, Edexcel 1MA1 and AQA 8300 are 80 marks
      const normalizedBoard = board.toUpperCase();
      const expectedMarks = normalizedBoard.includes('OCR') ? 100 : 80;
      if (totalMarks !== expectedMarks) {
        errors.totalMismatch = true;
        errors.expectedMarks = expectedMarks;
      }
    }

    data.questions.forEach((q, idx) => {
      const qNum = String(q.number || q.questionNumber || q.question_number || (idx + 1));
      const subQs = q.subQuestions || q.sub_questions || [];
      const pMark = parseFloat(q.marks) || parseFloat(q.max_marks) || parseFloat(q.total_marks) || 0;

      // 🛡️ STRICT 0-MARKS CHECK
      if (subQs.length === 0) {
        if (pMark === 0) {
          if (!errors.audit[qNum]) errors.audit[qNum] = 0;
          errors.missingMarks = true;
        }
      } else {
        const subSum = subQs.reduce((s, sq) => s + getQuestionMarksRecursive(sq), 0);

        // Root Cause Fix: Check if compound question is missing top-level marks
        if (pMark === 0) {
          errors.missingMarks = true;
        }

        // Mismatch check (already existing)
        if (pMark > 0 && pMark !== subSum && subSum > 0) {
          errors.questionMismatches[idx] = { parent: pMark, sub: subSum };
        }

        // Check sub-questions for 0 marks
        subQs.forEach((sq, sIdx) => {
          const sqMark = parseFloat(sq.marks) || parseFloat(sq.max_marks) || 0;
          if (sqMark === 0) errors.missingMarks = true;
        });
      }
    });

    return errors;
  }, []);

  // Delete all marking scheme entries
  const deleteAllMarkingSchemeEntries = useCallback(async () => {
    if (!window.confirm('Are you sure you want to delete ALL marking scheme data? This action cannot be undone.')) {
      return;
    }

    try {
      const authToken = await getAuthToken();
      const { data: result } = await ApiClient.delete('/api/admin/json/collections/markingSchemes/clear-all');
      
      // Local reset for all papers to ensure re-calculation
      setJsonEntries(prev => prev.map(e => ({ ...e, relationshipStatus: null })));

      setMarkingSchemeEntries([]);
      setError(`✅ All marking schemes deleted successfully.`);
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error deleting all marking schemes:', error);
      setError(`Error deleting all marking schemes: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [getAuthToken]);

  // Delete individual marking scheme entry
  const deleteMarkingSchemeEntry = useCallback(async (entryId) => {
    if (!window.confirm('Are you sure you want to delete this marking scheme? This action cannot be undone.')) {
      return;
    }

    try {
      const authToken = await getAuthToken();
      const entryToDelete = markingSchemeEntries.find(e => e.id === entryId);
      
      const { data: result } = await ApiClient.delete(`/api/admin/json/collections/markingSchemes/${entryId}`);
      
      // Invalidate relationship status for matching papers
      if (entryToDelete) {
        await invalidateStatusForMatches('markingScheme', entryToDelete.markingSchemeData || entryToDelete);
      }

      setMarkingSchemeEntries(prev => prev.filter(entry => entry.id !== entryId));
      setError(`✅ Marking scheme deleted successfully.`);
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error deleting marking scheme:', error);
      setError(`Error deleting marking scheme: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [getAuthToken]);



  // Delete all grade boundary entries
  const deleteAllGradeBoundaryEntries = useCallback(async () => {
    if (!window.confirm('Are you sure you want to delete ALL grade boundaries? This action cannot be undone.')) {
      return;
    }

    setIsDeletingAllGradeBoundaries(true);
    try {
      const authToken = await getAuthToken();
      const { data: result } = await ApiClient.delete('/api/admin/json/collections/gradeBoundaries/clear-all');
      
      // Local reset for all papers to ensure re-calculation
      setJsonEntries(prev => prev.map(e => ({ ...e, relationshipStatus: null })));

      setGradeBoundaryEntries([]);
      setError(`✅ All grade boundaries deleted successfully.`);
      setTimeout(() => setError(null), 5000);
    } catch (error) {
      console.error('Error deleting all grade boundaries:', error);
      setError(`Error deleting all grade boundaries: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    } finally {
      setIsDeletingAllGradeBoundaries(false);
    }
  }, [getAuthToken]);

  // Delete individual grade boundary entry
  const deleteGradeBoundaryEntry = useCallback(async (entryId) => {
    if (!window.confirm('Are you sure you want to delete this grade boundary? This action cannot be undone.')) {
      return;
    }

    try {
      const authToken = await getAuthToken();
      const entryToDelete = gradeBoundaryEntries.find(e => e.id === entryId);
      
      const { data: result } = await ApiClient.delete(`/api/admin/json/collections/gradeBoundaries/${entryId}`);
      
      // Invalidate relationship status for matching papers
      if (entryToDelete) {
        await invalidateStatusForMatches('gradeBoundary', entryToDelete);
      }

      setGradeBoundaryEntries(prev => prev.filter(entry => entry.id !== entryId));
      setError(`✅ Grade boundary deleted successfully.`);
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error deleting grade boundary:', error);
      setError(`Error deleting grade boundary: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [getAuthToken]);

  // Upload JSON data
  const uploadJsonData = useCallback(async () => {
    if (!isJsonFormValid()) {
      setError('Please enter valid JSON data');
      setTimeout(() => setError(null), 3000);
      return;
    }

    try {
      const authToken = await getAuthToken();
      const jsonData = JSON.parse(jsonForm.jsonData);

      // 🛡️ FRONTEND VALIDATION
      const validation = getValidationErrors(jsonData);
      if (validation.missingMarks) {
        setError('❌ Upload Cancelled: Some questions have 0 marks. Fix the data before uploading.');
        setTimeout(() => setError(null), 5000);
        return;
      }
      // Skip strict marks mismatch check as per user request

      const { data: result } = await ApiClient.post('/api/admin/json/collections/fullExamPapers', jsonData);
      setJsonEntries(prev => [result.entry, ...prev]);
      resetJsonForm();
      setError(`✅ JSON data uploaded successfully to fullExamPapers collection.`);
      setTimeout(() => setError(null), 5000);
    } catch (error) {
      console.error('Error uploading JSON:', error);
      setError(`Error uploading JSON: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [jsonForm, getAuthToken, resetJsonForm, isJsonFormValid]);

  // Upload marking scheme data
  const uploadMarkingSchemeData = useCallback(async () => {
    if (!isMarkingSchemeFormValid()) {
      setError('Please enter valid marking scheme data');
      setTimeout(() => setError(null), 3000);
      return;
    }

    try {
      // Validate JSON format first
      let parsedData;
      try {
        // Auto-remove [cite] placeholders (e.g., [cite_start], [cite: 271])
        const rawData = markingSchemeForm.markingSchemeData.replace(/\[cite[^\]]*\]/g, '');
        parsedData = JSON.parse(rawData);
      } catch (e) {
        setError('Invalid JSON format. Please check your syntax.');
        setTimeout(() => setError(null), 5000);
        return;
      }

      const authToken = await getAuthToken();
      await ApiClient.post('/api/admin/json/collections/markingSchemes', {
        markingSchemeData: parsedData
      });

      // Invalidate relationship status for matching papers
      await invalidateStatusForMatches('markingScheme', parsedData);

      setError(null);
      resetMarkingSchemeForm();
      // Reload marking scheme entries
      loadMarkingSchemeEntries();

      // Show success message
      setError('✅ Marking scheme uploaded successfully');
      setTimeout(() => setError(null), 5000);
    } catch (error) {
      console.error('Error uploading marking scheme:', error);
      setError(`Error uploading marking scheme: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [markingSchemeForm, getAuthToken, resetMarkingSchemeForm, isMarkingSchemeFormValid, loadMarkingSchemeEntries]);

  // Upload grade boundary data
  const uploadGradeBoundaryData = useCallback(async () => {
    if (!isGradeBoundaryFormValid()) {
      setError('Please enter valid grade boundary data');
      setTimeout(() => setError(null), 3000);
      return;
    }

    try {
      const authToken = await getAuthToken();
      const parsedData = JSON.parse(gradeBoundaryForm.gradeBoundaryData);
      const { data: result } = await ApiClient.post('/api/admin/json/collections/gradeBoundaries', parsedData);
      
      // Invalidate relationship status for matching papers
      await invalidateStatusForMatches('gradeBoundary', parsedData);

      setGradeBoundaryEntries(prev => {
        const index = prev.findIndex(e => e.id === result.entry.id);
        if (index >= 0) {
          const updated = [...prev];
          updated[index] = result.entry;
          return updated;
        }
        return [result.entry, ...prev];
      });
      resetGradeBoundaryForm();
      const successMsg = result.message || (result.action === 'appended'
        ? `✅ Grade boundary appended to existing record successfully.`
        : `✅ Grade boundary uploaded successfully.`);
      setError(successMsg);
      setTimeout(() => setError(null), 5000);

      // Refresh list to keep everything fully synced
      loadGradeBoundaryEntries();
    } catch (error) {
      console.error('Error uploading grade boundary:', error);
      setError(`Error uploading grade boundary: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [gradeBoundaryForm, getAuthToken, resetGradeBoundaryForm, isGradeBoundaryFormValid, loadGradeBoundaryEntries]);

  // Upload examiner report data
  const uploadExaminerReportData = useCallback(async () => {
    if (!isExaminerReportFormValid()) {
      setError('Please enter valid examiner report JSON data');
      setTimeout(() => setError(null), 3000);
      return;
    }

    try {
      let parsedData;
      try {
        const rawData = examinerReportForm.examinerReportData.replace(/\[cite[^\]]*\]/g, '');
        parsedData = JSON.parse(rawData);
      } catch (e) {
        setError('Invalid JSON format. Please check your syntax.');
        setTimeout(() => setError(null), 5000);
        return;
      }

      await getAuthToken();
      await ApiClient.post('/api/admin/json/collections/examinerReports', {
        examinerReportData: parsedData
      });

      setError(null);
      resetExaminerReportForm();
      loadExaminerReportEntries(true);
      setError('✅ Examiner report uploaded successfully');
      setTimeout(() => setError(null), 5000);
    } catch (error) {
      console.error('Error uploading examiner report:', error);
      setError(`Error uploading examiner report: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [examinerReportForm, getAuthToken, resetExaminerReportForm, isExaminerReportFormValid, loadExaminerReportEntries]);

  // Delete individual examiner report entry
  const deleteExaminerReportEntry = useCallback(async (entryId) => {
    if (!window.confirm('Are you sure you want to delete this examiner report? This action cannot be undone.')) {
      return;
    }

    try {
      await getAuthToken();
      await ApiClient.delete(`/api/admin/json/collections/examinerReports/${entryId}`);
      setExaminerReportEntries(prev => prev.filter(entry => entry.id !== entryId));
      setError('✅ Examiner report deleted successfully.');
      setTimeout(() => setError(null), 3000);
    } catch (error) {
      console.error('Error deleting examiner report:', error);
      setError(`Error deleting examiner report: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    }
  }, [getAuthToken]);

  // Clear all sessions data
  const clearAllSessions = useCallback(async () => {
    if (!window.confirm('Are you sure you want to delete ALL chat sessions? This action cannot be undone and will remove all user conversation history.')) {
      return;
    }

    setIsClearingSessions(true);
    try {
      const authToken = await getAuthToken();
      const { data: result } = await ApiClient.delete('/api/admin/clear-all-sessions');
      setError(`✅ All chat sessions have been cleared successfully.`);
      setTimeout(() => setError(null), 5000);

      // Dispatch custom event to notify sidebar to refresh
      EventManager.dispatch(EVENT_TYPES.SESSIONS_CLEARED);

      // Navigate to mark homework page after clearing all sessions
      window.location.href = '/app';
    } catch (error) {
      console.error('Error clearing sessions:', error);
      setError(`Error clearing sessions: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    } finally {
      setIsClearingSessions(false);
    }
  }, [getAuthToken]);

  // Clear all usage data
  const clearAllUsageData = useCallback(async () => {
    if (!window.confirm('Are you sure you want to delete ALL usage records? This action cannot be undone.')) {
      return;
    }

    setIsClearingUsage(true);
    try {
      const authToken = await getAuthToken();
      const { data: result } = await ApiClient.delete('/api/admin/usage/clear-all');
      setError(`✅ All usage records have been cleared successfully.`);
      setTimeout(() => setError(null), 5000);

      // Reload usage data
      loadUsageData(usageFilter);
    } catch (error) {
      console.error('Error clearing usage records:', error);
      setError(`Error clearing usage records: ${error.message}`);
      setTimeout(() => setError(null), 5000);
    } finally {
      setIsClearingUsage(false);
    }
  }, [getAuthToken, usageFilter, loadUsageData]);



  const [syncingId, setSyncingId] = useState(null);
  const sessionSyncedIds = useRef(new Set());

  /**
   * Sync logic: Calculates structural mismatch and saves it to Firestore as a denormalized field.
   * This solves the "YES to MISMATCH" flicker on page load.
   */
  const syncExamRelationshipStatus = useCallback(async (examPaper, force = false) => {
    if (!examPaper || syncingId === examPaper.id || loadingJson || loadingMarking) return;

    setSyncingId(examPaper.id);

    try {
      // 1. Ensure we have full questions for the paper
      let fullPaper = examPaper;
      // If force is true, we ALWAYS re-fetch from backend to get fresh cleaned data
      if (force || !examPaper.isFullyLoaded || !examPaper.questions) {
        fullPaper = await fetchJsonEntryDetails(examPaper.id);
        if (!fullPaper) throw new Error('Failed to load full paper details');
      }

      // 2. Find matching marking scheme
      const matchingScheme = markingSchemeEntries.find(s => isPaperMatch(fullPaper, s));
      
      let status = {
        hasMarkingScheme: "NO",
        mismatches: [],
        hasGradeBoundary: hasGradeBoundary(fullPaper) ? "YES" : "NO"
      };

      if (matchingScheme) {
        // Ensure scheme is fully loaded
        let fullScheme = matchingScheme;
        if (!matchingScheme.isFullyLoaded || !matchingScheme.questions) {
           fullScheme = await fetchMarkingSchemeDetails(matchingScheme.id);
           if (!fullScheme) throw new Error('Failed to load full scheme details');
        }

        const mismatches = checkStructureMismatch(fullPaper.questions || [], fullScheme.questions || {});
        status.hasMarkingScheme = mismatches.length > 0 ? "MISMATCH" : "YES";
        status.mismatches = mismatches;
      }

      // 3. Update Firestore
      await ApiClient.patch(`/api/admin/json/collections/fullExamPapers/${examPaper.id}/relationship-status`, {
        relationshipStatus: status
      });

      // 4. Update local state
      // 🚨 FIX: We must spread the fullPaper data here to ensure it is NOT clobbered by 
      // the metadata-only version ('e') in the stale closure's 'prev'.
      setJsonEntries(prev => prev.map(e => e.id === examPaper.id ? { 
        ...e, 
        ...fullPaper, 
        relationshipStatus: status,
        isFullyLoaded: true 
      } : e));
      sessionSyncedIds.current.add(examPaper.id);

    } catch (err) {
      console.error(`[Sync] Failed for ${examPaper.id}:`, err);
    } finally {
      setSyncingId(null);
    }
  }, [syncingId, loadingJson, loadingMarking, fetchJsonEntryDetails, fetchMarkingSchemeDetails, markingSchemeEntries, hasGradeBoundary]);
 
  // --- Audit All Marking Schemes for Mark Type (Integer Only vs Codes) ---
  const runMarkTypeAudit = useCallback(async () => {
    if (isAuditingMarkTypes) return;
 
    const filteredSchemes = markingSchemeEntries;
    if (filteredSchemes.length === 0) return;
 
    if (!window.confirm(`Audit marking codes for all ${filteredSchemes.length} schemes? This will update the database.`)) {
      return;
    }
 
    setIsAuditingMarkTypes(true);
    setAuditProgress({ current: 0, total: filteredSchemes.length });
 
    try {
      for (let i = 0; i < filteredSchemes.length; i++) {
        const scheme = filteredSchemes[i];
        setAuditProgress({ current: i + 1, total: filteredSchemes.length });
 
        try {
          // 1. Ensure we have questions for the scheme
          let fullScheme = scheme;
          if (!scheme.questions || !scheme.isFullyLoaded) {
            fullScheme = await fetchMarkingSchemeDetails(scheme.id);
          }
 
          if (!fullScheme || !fullScheme.questions) continue;
 
          // 2. Perform the scan
          const qValues = Object.values(fullScheme.questions);
          const isIntegerOnly = qValues.length > 0 && qValues.every(q => {
            const marks = Array.isArray(q.marks) ? q.marks : [];
            // If it's a leaf question with no marks, we treat as true until proven otherwise
            if (marks.length === 0) return true; 
            return marks.every(m => !/[a-zA-Z]/.test(String(m.mark || '')));
          });
 
          const markType = isIntegerOnly ? 'integer_only' : 'codes';
 
          // 3. Patch backend (Use direct document root to ensure persistence)
          await ApiClient.patch(`/api/admin/json/collections/markingSchemes/${scheme.id}`, {
            markType: markType
          });
 
          // 4. Update local state
          setMarkingSchemeEntries(prev => prev.map(s => 
            s.id === scheme.id ? { ...s, markType: markType } : s
          ));
        } catch (err) {
          console.error(`Failed to audit marking scheme ${scheme.id}:`, err);
        }
      }
      setError('✅ Marking code audit completed successfully.');
      setTimeout(() => setError(null), 3000);
    } catch (err) {
      console.error('Audit failed:', err);
      setError('❌ Marking code audit failed. See console.');
    } finally {
      setIsAuditingMarkTypes(false);
      setAuditProgress({ current: 0, total: 0 });
    }
  }, [markingSchemeEntries, isAuditingMarkTypes, fetchMarkingSchemeDetails, setError]);

  const runBulkSync = useCallback(async (mode = 'pending') => {
    if (isSyncingAll) return;
    
    // Determine which entries to sync
    const targetEntries = jsonEntries.filter(entry => {
      if (mode === 'all') return true;
      // Pending mode: Missing or not 'YES'
      if (!entry.relationshipStatus) return true;
      return entry.relationshipStatus.hasMarkingScheme !== 'YES';
    });

    if (targetEntries.length === 0) {
      setError('✅ No papers require status refresh.');
      setTimeout(() => setError(null), 3000);
      return;
    }

    setIsSyncingAll(true);
    setSyncProgress({ current: 0, total: targetEntries.length });

    try {
      for (let i = 0; i < targetEntries.length; i++) {
        setSyncProgress({ current: i + 1, total: targetEntries.length });
        await syncExamRelationshipStatus(targetEntries[i], true); // Force re-calculate
      }
      setError(`✅ Completed refreshing ${targetEntries.length} status checks.`);
      setTimeout(() => setError(null), 5000);
    } catch (err) {
      console.error('Bulk sync failed:', err);
      setError('❌ Error during bulk status refresh');
      setTimeout(() => setError(null), 5000);
    } finally {
      setIsSyncingAll(false);
      setSyncProgress({ current: 0, total: 0 });
    }
  }, [isSyncingAll, jsonEntries, syncExamRelationshipStatus]);

  // Refresh status checks (Targets 'pending': Mismatch/No/Missing)
  const refreshStatusChecks = useCallback(async () => {
    runBulkSync('pending');
  }, [runBulkSync]);


  // Refresh ALL status checks
  const refreshAllStatusChecks = useCallback(async () => {
    runBulkSync('all');
  }, [runBulkSync]);

  const toggleAdminUsageExpanded = useCallback((sessionId) => {
    setExpandedAdminSessions(prev => {
      const newSet = new Set(prev);
      if (newSet.has(sessionId)) {
        newSet.delete(sessionId);
      } else {
        newSet.add(sessionId);
      }
      return newSet;
    });
  }, []);

  const handleJsonInputChange = useCallback((field, value) => {
    setJsonForm(prev => ({ ...prev, [field]: value }));
  }, []);

  // Handle marking scheme form input changes
  const handleMarkingSchemeInputChange = useCallback((field, value) => {
    setMarkingSchemeForm(prev => ({ ...prev, [field]: value }));
  }, []);

  // Handle grade boundary form input changes
  const handleGradeBoundaryInputChange = useCallback((field, value) => {
    setGradeBoundaryForm(prev => ({ ...prev, [field]: value }));
  }, []);

  // Handle examiner report form input changes
  const handleExaminerReportInputChange = useCallback((field, value) => {
    setExaminerReportForm(prev => ({ ...prev, [field]: value }));
  }, []);

  // Load data on component mount - removed combined effect

  // Load Exam Papers when tab is active
  useEffect(() => {
    if (activeTab === 'json') {
      loadJsonEntries(true); // Load metadata only initially
    }
  }, [activeTab, loadJsonEntries]);

  // Load Marking Schemes, Grade Boundaries, and Examiner Reports in the background (metadata only)
  // This powers the "Has Marking Scheme", "Has Grade Boundary", and "Has Examiner Report" indicators
  // in the JSON list view before those tabs are explicitly opened.
  useEffect(() => {
    loadMarkingSchemeEntries(true); // listOnly = true
    loadGradeBoundaryEntries();
    loadExaminerReportEntries(true);
  }, [loadMarkingSchemeEntries, loadGradeBoundaryEntries, loadExaminerReportEntries]);

  // Load usage data when tab is active or filter changes
  useEffect(() => {
    if (activeTab === 'usage') {
      loadUsageData(usageFilter);
    }
  }, [activeTab, usageFilter, loadUsageData]);

  // Background Sync Loop

  // Load subscriptions list when tab opens or page changes
  useEffect(() => {
    if (activeTab === 'subscriptions') {
      const loadList = async () => {
        setLoadingList(true);
        try {
          const { data } = await ApiClient.get(`/api/payment/list-subscriptions?page=${subscriptionsPage}&limit=20&status=${subscriptionFilter}`);
          setSubscriptionsList(data.subscriptions);
          setSubscriptionsPagination(data.pagination);
          if (data.metrics) {
            setSubscriptionMetrics(data.metrics);
          }
        } catch (error) {
          console.error('Error loading subscriptions:', error);
        } finally {
          setLoadingList(false);
        }
      };
      loadList();
    }
  }, [activeTab, subscriptionsPage, subscriptionFilter]);

  // Loading state is now managed in the individual load functions
  // UI unblocked to allow tab navigation and header to show immediately
  const activeFilterState = {
    examBoard: examBoardFilter,
    qualification: qualificationFilter,
    subject: subjectFilter
  };

  // Helper to parse Exam Series (e.g., "November 2023") into a Date for sorting
  const parseExamSeriesDate = (seriesString) => {
    if (!seriesString || seriesString === 'N/A') return new Date(0); // Oldest
    const parts = seriesString.split(' ');
    if (parts.length < 2) return new Date(0);

    const monthName = parts[0];
    const year = parseInt(parts[1]);

    const monthMap = {
      'January': 0, 'February': 1, 'March': 2, 'April': 3, 'May': 4, 'June': 5,
      'July': 6, 'August': 7, 'September': 8, 'October': 9, 'November': 10, 'December': 11
    };

    // Default to Jan if month not parsed, but year is present
    const month = monthMap[monthName] !== undefined ? monthMap[monthName] : 0;
    return new Date(year, month);
  };

  const sortEntriesByDateAndCode = (entries, getDateFn, getCodeFn, getTierFn) => {
    return [...entries].sort((a, b) => {
      const dateA = parseExamSeriesDate(getDateFn(a));
      const dateB = parseExamSeriesDate(getDateFn(b));
      const timeDiff = dateB - dateA; // Descending (Newest first)

      if (timeDiff !== 0) return timeDiff;

      // Tertiary Sort: Tier DESC (H > F usually, or specific order)
      if (getTierFn) {
        const tierA = getTierFn(a) || '';
        const tierB = getTierFn(b) || '';

        // If simple string comparison: 'H' > 'F'. So DESC puts Higher first.
        const tierDiff = tierB.localeCompare(tierA);
        if (tierDiff !== 0) return tierDiff;
      }

      // Secondary Sort: Code ASC
      const codeA = getCodeFn ? (getCodeFn(a) || '') : '';
      const codeB = getCodeFn ? (getCodeFn(b) || '') : '';
      return codeA.localeCompare(codeB, undefined, { numeric: true, sensitivity: 'base' });
    });
  };

  const filteredJsonEntries = sortEntriesByDateAndCode(
    filterAdminEntries(jsonEntries, 'json', activeFilterState),
    (entry) => {
      const examData = entry.data || entry;
      const examMeta = examData.exam || examData.metadata || {};
      return examMeta.exam_series || '';
    },
    (entry) => {
      const examData = entry.data || entry;
      const examMeta = examData.exam || examData.metadata || {};
      return examMeta.code || examMeta.exam_code || '';
    },
    (entry) => {
      // Extract Tier from code suffix (e.g. 1H -> H, 1F -> F)
      const examData = entry.data || entry;
      const examMeta = examData.exam || examData.metadata || {};
      const code = examMeta.code || examMeta.exam_code || '';
      if (!code) return '';
      // Capture last letter if it is F or H (case insensitive)
      const match = code.match(/([FHfh])($|\s|\/)/);
      return match ? match[1].toUpperCase() : '';
    }
  );

  const filteredMarkingSchemeEntries = sortEntriesByDateAndCode(
    filterAdminEntries(markingSchemeEntries, 'marking', activeFilterState),
    (entry) => entry.examDetails?.exam_series || entry.markingSchemeData?.examDetails?.exam_series || '',
    (entry) => {
      const details = entry.examDetails || entry.markingSchemeData?.examDetails || {};
      return details.paperCode || details.exam_code || details.code || '';
    },
    (entry) => {
      const details = entry.examDetails || entry.markingSchemeData?.examDetails || {};
      const code = details.paperCode || details.exam_code || details.code || '';
      if (!code) return '';
      const match = code.match(/([FHfh])($|\s|\/)/);
      return match ? match[1].toUpperCase() : '';
    }
  );

  const filteredGradeBoundaries = sortEntriesByDateAndCode(
    filterAdminEntries(gradeBoundaryEntries, 'boundaries', activeFilterState),
    (entry) => entry.exam_series || entry.examSeries || '',
    (entry) => {
      // Sort by qualification/subject as fallback for code
      return (entry.qualification || '') + (entry.subjects?.[0]?.name || '');
    }
  );

  const filteredExaminerReportEntries = sortEntriesByDateAndCode(
    filterAdminEntries(examinerReportEntries, 'reports', activeFilterState),
    (entry) => entry.examDetails?.exam_series || entry.metadata?.exam_series || '',
    (entry) => {
      const details = entry.examDetails || entry.metadata || {};
      return details.paperCode || details.exam_code || '';
    }
  );

  const [autoSelectText, setAutoSelectText] = useState("");

  return (
    <div className="admin-page">
      <div className="admin-content">
        <div className="admin-header">
          <h1>Admin Panel</h1>
          <p>Manage AI model JSON data and system operations</p>
        </div>

        {/* Error Display */}
        {error && (
          <div className={`alert ${error.includes('✅') ? 'alert-success' : 'alert-error'}`}>
            {error}
          </div>
        )}

        {/* Tab Navigation */}
        <div className="admin-tabs">
          <button
            className={`admin-tab ${activeTab === 'usage' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('usage')}
          >
            <BarChart size={16} />
            Usage
          </button>
          <button
            className={`admin-tab ${activeTab === 'json' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('json')}
          >
            <Database size={16} />
            Exam JSON
          </button>
          <button
            className={`admin-tab ${activeTab === 'marking-scheme' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('marking-scheme')}
          >
            <ClipboardList size={16} />
            Marking Scheme
          </button>
          <button
            className={`admin-tab ${activeTab === 'grade-boundaries' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('grade-boundaries')}
          >
            <Award size={16} />
            Grade Boundaries
          </button>
          <button
            className={`admin-tab ${activeTab === 'examiner-report' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('examiner-report')}
          >
            <FileText size={16} />
            Examiner Report
          </button>
          <button
            className={`admin-tab ${activeTab === 'query' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('query')}
          >
            <Search size={16} />
            Query
          </button>
          <button
            className={`admin-tab ${activeTab === 'subscriptions' ? 'admin-tab--active' : ''}`}
            onClick={() => setActiveTab('subscriptions')}
          >
            <CreditCard size={16} />
            Subscriptions
          </button>
        </div>

        {/* Usage Tab */}
        {activeTab === 'usage' && (
          <div className="admin-tab-content">
            <div className="admin-section-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '12px' }}>
              <div>
                <h2 className="admin-section-header__title">Usage Statistics</h2>
                <p>View cost breakdown and usage statistics for all users</p>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <input
                  type="text"
                  value={sessionLookupInput}
                  onChange={(e) => setSessionLookupInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleLookupSessionById(); }}
                  placeholder="Lookup Session ID (e.g. sub-...)"
                  style={{
                    padding: '6px 10px',
                    borderRadius: '6px',
                    border: '1px solid #334155',
                    background: '#0f172a',
                    color: '#f8fafc',
                    fontSize: '12px',
                    width: '240px'
                  }}
                />
                <button
                  type="button"
                  className="admin-btn admin-btn--primary"
                  style={{ fontSize: '12px', padding: '6px 12px' }}
                  disabled={!sessionLookupInput.trim()}
                  onClick={handleLookupSessionById}
                >
                  🔍 Find Session
                </button>
              </div>
            </div>

            {/* Summary Header */}
            <div className="usage-summary-header">
              <div className="usage-summary-card">
                <div className="usage-summary-label">Total Cost</div>
                <div className="usage-summary-value">${usageSummary.totalCost.toFixed(2)}</div>
              </div>
              <div className="usage-summary-card">
                <div className="usage-summary-label">Model Cost</div>
                <div className="usage-summary-value">${(usageSummary.totalModelCost || 0).toFixed(2)}</div>
              </div>
              <div className="usage-summary-card">
                <div className="usage-summary-label">Mathpix Cost</div>
                <div className="usage-summary-value">${usageSummary.totalMathpixCost.toFixed(2)}</div>
              </div>
              <div className="usage-summary-card">
                <div className="usage-summary-label">Total Users</div>
                <div className="usage-summary-value">{usageSummary.totalUsers}</div>
              </div>
              <div className="usage-summary-card">
                <div className="usage-summary-label">Total Sessions</div>
                <div className="usage-summary-value">{usageSummary.totalSessions}</div>
              </div>
              <div className="usage-summary-card">
                <div className="usage-summary-label">Total API Requests</div>
                <div className="usage-summary-value">{usageSummary.totalApiRequests || 0}</div>
              </div>
            </div>

            {/* Filter Tabs */}
            <div className="usage-filter-tabs">
              <button
                className={`usage-filter-tab ${usageFilter === 'all' ? 'usage-filter-tab--active' : ''}`}
                onClick={() => setUsageFilter('all')}
              >
                All
              </button>
              <button
                className={`usage-filter-tab ${usageFilter === 'year' ? 'usage-filter-tab--active' : ''}`}
                onClick={() => setUsageFilter('year')}
              >
                Year
              </button>
              <button
                className={`usage-filter-tab ${usageFilter === 'month' ? 'usage-filter-tab--active' : ''}`}
                onClick={() => setUsageFilter('month')}
              >
                Month
              </button>
              <button
                className={`usage-filter-tab ${usageFilter === 'week' ? 'usage-filter-tab--active' : ''}`}
                onClick={() => setUsageFilter('week')}
              >
                Week
              </button>
              <button
                className={`usage-filter-tab ${usageFilter === 'yesterday' ? 'usage-filter-tab--active' : ''}`}
                onClick={() => setUsageFilter('yesterday')}
              >
                Yesterday
              </button>
              <button
                className={`usage-filter-tab ${usageFilter === 'day' ? 'usage-filter-tab--active' : ''}`}
                onClick={() => setUsageFilter('day')}
              >
                Day
              </button>
            </div>

            {/* Usage Table */}
            <div className="admin-data-section">
              <div className="admin-data-section__header">
                <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
                  <h3 className="admin-data-section__title" style={{ margin: 0 }}>Usage Records ({usageData.length})</h3>
                  <div className="usage-model-legend">
                    <span className="usage-model-legend-label">Models:</span>
                    <span className="admin-model-badge admin-model-badge--free">
                      <span className="admin-model-badge__tier">Free</span>
                    </span>
                    <span className="admin-model-badge admin-model-badge--thinking">
                      <span className="admin-model-badge__tier">Thinking</span>
                    </span>
                    <span className="admin-model-badge admin-model-badge--pro">
                      <span className="admin-model-badge__tier">Pro</span>
                    </span>
                  </div>
                </div>
                {usageData.length > 0 && (
                  <button
                    className="admin-btn admin-btn--danger"
                    onClick={clearAllUsageData}
                    disabled={isClearingUsage}
                  >
                    {isClearingUsage ? 'Clearing...' : 'Clear All Usage Data'}
                  </button>
                )}
              </div>

              {loadingUsage ? (
                <div className="admin-empty-state">
                  <p className="admin-empty-state__text">Loading usage data...</p>
                </div>
              ) : usageData.length === 0 ? (
                <div className="admin-empty-state">
                  <p className="admin-empty-state__text">No usage data found</p>
                </div>
              ) : (
                <div className="admin-table-container">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th className="admin-table__header">User Email</th>
                        <th className="admin-table__header">Last Active</th>
                        <th className="admin-table__header">Reading / Pages Viewed</th>
                        <th className="admin-table__header">Avg Rating</th>
                        <th className="admin-table__header">Total Cost</th>
                        <th className="admin-table__header">Sessions & API Requests</th>
                        <th className="admin-table__header">Paywall Hits</th>
                      </tr>
                    </thead>
                    <tbody>
                      {usageData.map((userStats) => {
                        const eng = userStats.engagement;
                        const engStats = getEngagementDisplayStats(eng);
                        const openedPct = engStats?.openedPct ?? 0;
                        const badgeMod = openedPct === 100
                          ? 'engagement-badge--full'
                          : openedPct >= 50
                            ? 'engagement-badge--medium'
                            : 'engagement-badge--low';
                        const isMultiSession = (eng?.sessionsTracked || 0) > 1;

                        return (
                        <tr key={userStats.userId} className="admin-table__row">
                          <td className="admin-table__cell" style={{ maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis' }} title={userStats.email}>{userStats.email}</td>
                          <td className="admin-table__cell">{formatDate(userStats.lastActive)}</td>
                          <td className="admin-table__cell">
                            {eng && engStats ? (
                              <div className="engagement-cell" title={buildEngagementTooltip(eng)}>
                                <span className={`engagement-badge ${badgeMod}`}>
                                  {formatActiveReadingTime(eng.totalActiveSec)} · {engStats.openedPages}/{engStats.totalPages} viewed ({openedPct}%)
                                </span>
                                {(engStats.lastPage || engStats.readPages < engStats.openedPages) && (
                                  <div className="engagement-meta">
                                    {engStats.lastPage ? `Last: p${engStats.lastPage}${isMultiSession ? `/${engStats.lastSessionTotalPages}` : ''}` : ''}
                                    {engStats.lastPage && engStats.readPages < engStats.openedPages ? ' · ' : ''}
                                    {engStats.readPages < engStats.openedPages ? `${engStats.readPages} read ≥1s` : ''}
                                  </div>
                                )}
                              </div>
                            ) : '—'}
                          </td>
                          <td className="admin-table__cell">
                            {userStats.avgRating > 0 ? (
                                <span 
                                  title={userStats.feedbackReasons || 'No detailed feedback provided'} 
                                  style={{ color: '#fbbf24', fontWeight: 'bold', cursor: userStats.feedbackReasons ? 'help' : 'default' }}
                                >
                                  {userStats.avgRating.toFixed(1)} ★
                                </span>
                            ) : '-'}
                          </td>
                          <td className="admin-table__cell">${userStats.totalCost.toFixed(4)}</td>
                          <td className="admin-table__cell">
                            <div className="usage-requests-cell">
                              <div className="usage-requests-headline">
                                <button
                                  type="button"
                                  onClick={() => handleOpenUserSessions(userStats)}
                                  title="View individual chat sessions to re-mark or send completion email"
                                  style={{
                                    background: 'rgba(59, 130, 246, 0.14)',
                                    color: '#60a5fa',
                                    border: '1px solid rgba(59, 130, 246, 0.35)',
                                    borderRadius: '5px',
                                    padding: '2px 7px',
                                    fontSize: '12px',
                                    fontWeight: 600,
                                    cursor: 'pointer'
                                  }}
                                >
                                  📋 {userStats.sessionCount || 0} {userStats.sessionCount === 1 ? 'session' : 'sessions'}
                                </button>
                                <span className="usage-requests-divider">·</span>
                                <span>{userStats.apiRequests || 0} {userStats.apiRequests === 1 ? 'request' : 'requests'}</span>
                              </div>
                              {userStats.modelsUsed && userStats.modelsUsed.length > 0 ? (
                                <div className="usage-models-list">
                                  {userStats.modelsUsed.map((model) => {
                                    const count = userStats.modelCounts?.[model];
                                    const { tier, label } = getModelTierInfo(model);
                                    return (
                                      <span
                                        key={model}
                                        className={`admin-model-badge admin-model-badge--${tier}`}
                                        title={count ? `${label} • ${model}: ${count} request${count > 1 ? 's' : ''}` : `${label} • ${model}`}
                                      >
                                        <span className="admin-model-badge__tier">{label}</span>
                                        <span>·</span>
                                        <span className="admin-model-badge__name">{model}</span>
                                        {count && count > 1 && (
                                          <span className="admin-model-badge__count">
                                            ×{count}
                                          </span>
                                        )}
                                      </span>
                                    );
                                  })}
                                </div>
                              ) : (
                                <span className="usage-models-empty">No models recorded</span>
                              )}
                            </div>
                          </td>
                          <td className="admin-table__cell">
                            {userStats.paywallHits > 0 || userStats.checkoutInitiated > 0 || userStats.pricingPageViews > 0 || userStats.paymentErrors > 0 || userStats.paymentSucceeded > 0 || (userStats.billingAuditLog && userStats.billingAuditLog.length > 0) ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                                {userStats.paywallHits > 0 && (
                                  <span className="status-badge status-badge--error" style={{ fontSize: '11px', padding: '2px 6px' }}>
                                    {userStats.paywallHits} {userStats.paywallHits === 1 ? 'Hit' : 'Hits'}
                                  </span>
                                )}
                                {userStats.checkoutStage === 'Payment / System Error' && (
                                  <span
                                    className="status-badge"
                                    style={{
                                      backgroundColor: 'rgba(239, 68, 68, 0.25)',
                                      color: '#DC2626',
                                      border: '1px solid #DC2626',
                                      fontSize: '11px',
                                      padding: '2px 6px',
                                      whiteSpace: 'nowrap',
                                      fontWeight: 700,
                                      cursor: 'pointer'
                                    }}
                                    title={userStats.lastErrorMessage || 'Payment or system error occurred'}
                                    onClick={() => setSelectedAuditUser(userStats)}
                                  >
                                    🚨 Payment / System Error
                                  </span>
                                )}
                                {userStats.checkoutStage === 'Converted / Subscribed' && (
                                  <span
                                    className="status-badge"
                                    style={{
                                      backgroundColor: 'rgba(16, 185, 129, 0.15)',
                                      color: '#10B981',
                                      border: '1px solid rgba(16, 185, 129, 0.3)',
                                      fontSize: '11px',
                                      padding: '2px 6px',
                                      whiteSpace: 'nowrap',
                                      cursor: 'pointer'
                                    }}
                                    title="User completed checkout and subscribed"
                                    onClick={() => setSelectedAuditUser(userStats)}
                                  >
                                    ✅ Converted
                                  </span>
                                )}
                                {userStats.checkoutStage === 'Abandoned on Stripe' && (
                                  <span
                                    className="status-badge"
                                    style={{
                                      backgroundColor: 'rgba(239, 68, 68, 0.15)',
                                      color: '#F87171',
                                      border: '1px solid rgba(239, 68, 68, 0.3)',
                                      fontSize: '11px',
                                      padding: '2px 6px',
                                      whiteSpace: 'nowrap',
                                      cursor: 'pointer'
                                    }}
                                    title={`Initiated Stripe checkout ${userStats.checkoutInitiated || 1} time(s) but abandoned credit card entry`}
                                    onClick={() => setSelectedAuditUser(userStats)}
                                  >
                                    💳 Left on Stripe Card Page
                                  </span>
                                )}
                                {userStats.checkoutStage === 'Stopped on Pricing' && (
                                  <span
                                    className="status-badge"
                                    style={{
                                      backgroundColor: 'rgba(245, 158, 11, 0.15)',
                                      color: '#FBBF24',
                                      border: '1px solid rgba(245, 158, 11, 0.3)',
                                      fontSize: '11px',
                                      padding: '2px 6px',
                                      whiteSpace: 'nowrap',
                                      cursor: 'pointer'
                                    }}
                                    title={`Viewed pricing page ${userStats.pricingPageViews || 1} time(s) but did not click Subscribe`}
                                    onClick={() => setSelectedAuditUser(userStats)}
                                  >
                                    📑 Left on Pricing Page
                                  </span>
                                )}
                                {userStats.checkoutStage === 'Stopped at Paywall' && (
                                  <span
                                    className="status-badge"
                                    style={{
                                      backgroundColor: 'rgba(107, 114, 128, 0.2)',
                                      color: '#9CA3AF',
                                      fontSize: '11px',
                                      padding: '2px 6px',
                                      whiteSpace: 'nowrap',
                                      cursor: 'pointer'
                                    }}
                                    title="Closed paywall modal without navigating to pricing"
                                    onClick={() => setSelectedAuditUser(userStats)}
                                  >
                                    🚫 Closed Paywall Modal
                                  </span>
                                )}
                                {userStats.billingAuditLog && userStats.billingAuditLog.length > 0 && (
                                  <button
                                    type="button"
                                    style={{
                                      background: 'rgba(59, 130, 246, 0.1)',
                                      color: '#3B82F6',
                                      border: '1px solid rgba(59, 130, 246, 0.3)',
                                      borderRadius: '4px',
                                      fontSize: '10px',
                                      padding: '2px 6px',
                                      cursor: 'pointer',
                                      whiteSpace: 'nowrap',
                                      fontWeight: 600,
                                      marginTop: '2px'
                                    }}
                                    onClick={() => setSelectedAuditUser(userStats)}
                                  >
                                    🔍 Audit Log ({userStats.billingAuditLog.length})
                                  </button>
                                )}
                              </div>
                            ) : '-'}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Exam JSON Tab */}
        {activeTab === 'json' && (
          <div className="admin-tab-content">
            <div className="admin-section-header">
              <h2 className="admin-section-header__title">Full Exam Papers</h2>
              <p>Manage AI model training data for exam papers</p>
            </div>

            {/* JSON Upload Form */}
            <div className="admin-upload-section">
              <div className="upload-form">
                <div className="admin-form-group">
                  <textarea
                    id="jsonData"
                    value={jsonForm.jsonData}
                    onChange={(e) => handleJsonInputChange('jsonData', e.target.value)}
                    placeholder="Paste your JSON data here..."
                    rows={8}
                    className="admin-form-control"
                  />
                </div>
                <div className="admin-form-actions">
                  <button
                    type="button"
                    className="admin-btn admin-btn--primary"
                    onClick={uploadJsonData}
                    disabled={loadingJson || !isJsonFormValid()}
                  >
                    <FileText size={16} />
                    {loadingJson ? 'Uploading...' : 'Upload to fullExamPapers'}
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn--secondary"
                    onClick={resetJsonForm}
                  >
                    Clear Form
                  </button>
                </div>
              </div>
            </div>

            {/* Exam JSON List */}
            <div className="admin-data-section">
              <AdminFilterContainer
                entries={jsonEntries}
                tabType="json"
                examBoard={examBoardFilter}
                qualification={qualificationFilter}
                subject={subjectFilter}
                onExamBoardChange={setExamBoardFilter}
                onQualificationChange={setQualificationFilter}
                onSubjectChange={setSubjectFilter}
                loading={loadingJson}
              />
              <div className="admin-data-section__header">
                <h3 className="admin-data-section__title">Full Exam Papers ({filteredJsonEntries.length})</h3>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  {isSyncingAll && (
                    <div className="admin-status-badge admin-status-badge--mismatch" style={{ fontSize: '13px' }}>
                       Refreshing: {syncProgress.current}/{syncProgress.total}
                    </div>
                  )}
                  <button
                    className="admin-btn admin-btn--secondary"
                    onClick={refreshStatusChecks}
                    disabled={isSyncingAll || loadingJson || loadingMarking || loadingBoundaries}
                    title="Refresh status for papers with Mismatch or No status"
                    style={{ marginBottom: 0 }}
                  >
                    <RefreshCw size={16} className={(isSyncingAll || loadingJson || loadingMarking || loadingBoundaries) ? 'spin-animation' : ''} />
                    Refresh Pending
                  </button>
                  <button
                    className="admin-btn admin-btn--secondary"
                    onClick={refreshAllStatusChecks}
                    disabled={isSyncingAll || loadingJson || loadingMarking || loadingBoundaries}
                    title="Refresh ALL status checks in the database"
                    style={{ marginBottom: 0 }}
                  >
                    <RefreshCw size={16} className={(isSyncingAll && syncProgress.total === jsonEntries.length) ? 'spin-animation' : ''} />
                    Refresh ALL
                  </button>
                  {/* Delete All button removed per request */}
                </div>
              </div>

              {loadingJson ? (
                <div className="admin-loading-spinner-container">
                  <div className="admin-spinner"></div>
                  <p>Loading exam records...</p>
                </div>
              ) : jsonEntries.length === 0 ? (
                <div className="empty-state">
                  <Database size={48} />
                  <p>No exam paper data found</p>
                  <p>Upload JSON data to get started</p>
                </div>
             ) : (
                <div className="admin-table-container">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th className="admin-table__header">Exam Paper</th>
                        <th className="admin-table__header">Exam Series</th>
                        <th className="admin-table__header">Qualification</th>
                        <th className="admin-table__header">Subject</th>
                        <th className="admin-table__header">Tier</th>
                        <th className="admin-table__header">Total Marks</th>
                        <th className="admin-table__header">Has Marking Scheme</th>
                        <th className="admin-table__header">Has Grade Boundary</th>
                        <th className="admin-table__header">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        let lastSeries = null;
                        let isOdd = false;

                        return filteredJsonEntries.map(entry => {
                          // Handle multiple data structures: entry.exam, entry.data.exam, entry.metadata
                          const examData = entry.data || entry;
                          const examMeta = examData.exam || examData.metadata || {};

                          // Map new field names to old field names for compatibility
                          const board = examMeta.board || examMeta.exam_board || 'N/A';
                          const examSeries = examMeta.exam_series || 'N/A';
                          const qualification = examMeta.qualification || 'N/A';
                          const subject = examMeta.subject || 'N/A';
                          const session = examMeta.session || examMeta.time_allowed || 'N/A';
                          const code = examMeta.code || examMeta.exam_code || 'N/A';
                          const tier = examMeta.tier || 'N/A';

                          // Use database fields for question counts
                          const questionsList = Array.isArray(examData.questions) ? examData.questions : [];
                          const questionCount = examMeta.totalQuestions || examMeta.total_questions || questionsList.length;
                          const subQuestionCount = examMeta.questionsWithSubQuestions || examMeta.questions_with_subquestions ||
                            questionsList.reduce((total, q) => total + ((q.subQuestions || q.sub_questions) ? (q.subQuestions || q.sub_questions).length : 0), 0);

                          // Calculate total marks: prefer live questions array sum when loaded so stale stored totalMarks never causes jump on expand
                          const totalMarks = questionsList.length > 0 ? calculateExamTotalMarks(questionsList) : (examData.totalMarks ?? 0);


                          // Check if marking scheme and grade boundary exist
                          const hasScheme = hasMarkingScheme(entry);
                          const hasBoundary = hasGradeBoundary(entry);

                          // Determine render group color
                          const currentGroupSeries = entry.normalizedSeries || examSeries;
                          if (currentGroupSeries !== lastSeries) {
                            isOdd = !isOdd;
                            lastSeries = currentGroupSeries;
                          }

                          return (
                            <React.Fragment key={entry.id}>
                              <tr className={`admin-table__row ${isOdd ? 'admin-row-odd' : 'admin-row-even'}`}>
                                <td className="admin-table__cell exam-paper-link">
                                  <div
                                    className="clickable-exam-paper"
                                    onClick={() => {
                                      const newId = expandedJsonId === entry.id ? null : entry.id;
                                      setExpandedJsonId(newId);
                                      if (newId) {
                                        extractAndCopyQuestionNumbers(entry);
                                        // Fetch full details if data is incomplete
                                        const hasData = entry.questions || (entry.data && entry.data.questions);
                                        if (!hasData || !entry.isFullyLoaded) {
                                          fetchJsonEntryDetails(entry.id);
                                        }
                                      }
                                    }}
                                    title="Click to view exam paper content"
                                  >
                                    <span className="exam-paper-name">
                                      {board !== 'N/A' ?
                                        `${board} ${examSeries} ${code}`.replace(/\s+/g, ' ').trim() :
                                        examData.originalName || examData.filename || entry.id
                                      }
                                    </span>
                                    <span className="expand-indicator">
                                      {entry.isLoadingDetails ? (
                                        <div className="mini-spinner"></div>
                                      ) : (
                                        expandedJsonId === entry.id ? '▼' : '▶'
                                      )}
                                    </span>
                                  </div>
                                </td>
                                <td className="admin-table__cell">{examSeries}</td>
                                <td className="admin-table__cell">{qualification}</td>
                                <td className="admin-table__cell">{subject}</td>
                                <td className="admin-table__cell">{tier}</td>
                                <td className="admin-table__cell">
                                  {totalMarks > 0 ? (
                                    <span className="mark-count">
                                      <span style={{
                                        color: (subject || '').toLowerCase().includes('math') && (qualification || '').includes('GCSE') && (
                                          (normalizeExamBoard(board) === 'OCR' && totalMarks !== 100) ||
                                          (normalizeExamBoard(board) !== 'OCR' && totalMarks !== 80)
                                        ) ? '#ef4444' : 'inherit',
                                        fontWeight: (subject || '').toLowerCase().includes('math') && (qualification || '').includes('GCSE') && (
                                          (normalizeExamBoard(board) === 'OCR' && totalMarks !== 100) ||
                                          (normalizeExamBoard(board) !== 'OCR' && totalMarks !== 80)
                                        ) ? 'bold' : 'normal'
                                      }}>
                                        {totalMarks}
                                      </span>
                                    </span>
                                  ) : (
                                    <span className="status-badge status-badge--warning">No marks</span>
                                  )}
                                </td>
                                <td className="admin-table__cell">
                                  {(() => {
                                    const status = entry.relationshipStatus;
                                    
                                    // If we have denormalized status, use it instantly!
                                    if (status) {
                                      if (status.hasMarkingScheme === "YES") {
                                        const matchingScheme = markingSchemeEntries.find(s => isPaperMatch(entry, s));
                                        return (
                                          <span 
                                            className="status-badge status-badge--success"
                                            style={{ cursor: 'pointer' }}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              if (matchingScheme) {
                                                setActiveTab('marking-scheme');
                                                setExpandedMarkingSchemeId(matchingScheme.id);
                                                if (!matchingScheme.isFullyLoaded) fetchMarkingSchemeDetails(matchingScheme.id);
                                              }
                                            }}
                                          >
                                            YES
                                          </span>
                                        );
                                      }
                                      
                                      if (status.hasMarkingScheme === "MISMATCH") {
                                        const mismatches = status.mismatches || [];
                                        const matchingScheme = markingSchemeEntries.find(s => isPaperMatch(entry, s));
                                        return (
                                          <span
                                            className="status-badge"
                                            style={{
                                              cursor: 'pointer',
                                              backgroundColor: '#fef2f2',
                                              color: '#b91c1c',
                                              borderColor: '#f87171',
                                              borderWidth: '1px',
                                              borderStyle: 'solid'
                                            }}
                                            title={`Structural Mismatch (Triple Check):\n${mismatches.slice(0, 5).join('\n')}`}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              const copyText = `Structure Mismatch:\n${mismatches.join('\n')}`;
                                              navigator.clipboard.writeText(copyText).then(() => {
                                                alert('Copied structure mismatches to clipboard');
                                              });
                                              if (matchingScheme) {
                                                setActiveTab('marking-scheme');
                                                setExpandedMarkingSchemeId(matchingScheme.id);
                                                if (!matchingScheme.isFullyLoaded) fetchMarkingSchemeDetails(matchingScheme.id);
                                              }
                                            }}
                                          >
                                            Mismatch
                                          </span>
                                        );
                                      }
                                      
                                      return <span className="status-badge status-badge--warning">No</span>;
                                    }

                                    // Fallback for when data is still loading or not yet synced
                                    if (syncingId === entry.id) {
                                      return <span className="status-badge" style={{ backgroundColor: '#f0f9ff', color: '#0369a1' }}>Checking...</span>;
                                    }

                                    const { matchingScheme, mismatches, hasMismatch, checkPerformed } = relationshipCache[entry.id] || {};

                                    if (matchingScheme) {
                                      // "Triple Check": Real-time structural validation
                                      // Only if pre-calculated in the memoized cache
                                      if (checkPerformed) {
                                        return (
                                          <span
                                            className={`status-badge ${hasMismatch ? '' : 'status-badge--success'}`}
                                            style={{
                                              cursor: 'pointer',
                                              backgroundColor: hasMismatch ? '#fef2f2' : undefined,
                                              color: hasMismatch ? '#b91c1c' : undefined,
                                              borderColor: hasMismatch ? '#f87171' : undefined,
                                              borderWidth: hasMismatch ? '1px' : undefined,
                                              borderStyle: hasMismatch ? 'solid' : undefined
                                            }}
                                            title={hasMismatch ? `Structural Mismatch (Triple Check):\n${mismatches.slice(0, 5).join('\n')}` : 'View Marking Scheme'}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              if (hasMismatch) {
                                                const copyText = `Structure Mismatch:\n${mismatches.join('\n')}`;
                                                navigator.clipboard.writeText(copyText).then(() => alert('Copied mismatches'));
                                              }
                                              setActiveTab('marking-scheme');
                                              setExpandedMarkingSchemeId(matchingScheme.id);
                                            }}
                                          >
                                            {hasMismatch ? 'Mismatch' : 'YES'}
                                          </span>
                                        );
                                      }

                                      // Fallback: If not both loaded, show "YES" if we at least matched identifiers
                                      return (
                                        <span
                                          className="status-badge status-badge--success"
                                          style={{ opacity: 0.8, cursor: 'help', backgroundColor: '#ecfdf5', color: '#059669', border: '1px dashed #10b981' }}
                                          title="Paper identifiers match, but full structural sync check is pending (expand row or click Refresh to verify)."
                                        >
                                          Link Verified
                                        </span>
                                      );
                                    } else {
                                      return <span className="status-badge status-badge--warning">No</span>;
                                    }
                                  })()}
                                </td>
                                <td className="admin-table__cell">
                                  {hasBoundary ? (
                                    <span className="status-badge status-badge--success">Yes</span>
                                  ) : (
                                    <span className="status-badge status-badge--warning">No</span>
                                  )}
                                </td>
                                <td className="admin-table__cell actions-cell">
                                  <div className="actions-cell-wrapper">
                                    {isRecentExamPaper(entry) && (
                                      <span
                                        className="status-badge status-badge--new"
                                        title={`Created: ${formatDate(entry.createdAt || entry.uploadedAt)}`}
                                      >
                                        New
                                      </span>
                                    )}
                                    <button
                                      className="admin-btn admin-btn--icon btn-danger"
                                      onClick={() => deleteJsonEntry(entry.id)}
                                      title="Delete"
                                    >
                                      <Trash2 size={16} />
                                    </button>
                                  </div>
                                </td>
                              </tr>

                              {
                                expandedJsonId === entry.id && (
                                  <tr className="admin-expansion-row">
                                    <td colSpan={10}>
                                      <div className="admin-expansion-content">
                                        {entry.isLoadingDetails ? (
                                          <div className="row-loading-state">
                                            <div className="admin-spinner"></div>
                                            <p>Loading details...</p>
                                          </div>
                                        ) : (
                                          <>
                                            <div className="admin-content-header">
                                              <h4 className="admin-content-header__title">
                                                {isEditing && editingId === entry.id ? 'Editing: ' : 'Exam Paper Content: '}
                                                {
                                                  board !== 'N/A' ?
                                                    `${board} ${examSeries} ${code}`.replace(/\s+/g, ' ').trim() :
                                                    examData.originalName || examData.filename || entry.id
                                                }</h4>
                                              <div className="admin-content-info">
                                                {isEditing && editingId === entry.id ? (
                                                  <div className="admin-edit-actions">
                                                    <button
                                                      className="admin-btn admin-btn--primary"
                                                      onClick={saveExamPaperChanges}
                                                      disabled={isSaving}
                                                    >
                                                      {isSaving ? 'Saving...' : 'Save Changes'}
                                                    </button>
                                                    <button
                                                      className="admin-btn admin-btn--secondary"
                                                      onClick={toggleRawEditMode}
                                                      disabled={isSaving}
                                                    >
                                                      {isRawEditMode ? '📟 Back to Structured' : '🛠️ Raw JSON'}
                                                    </button>
                                                    <button
                                                      className="admin-btn admin-btn--secondary"
                                                      onClick={cancelEditMode}
                                                      disabled={isSaving}
                                                    >
                                                      Cancel
                                                    </button>
                                                  </div>
                                                ) : (
                                                  <>
                                                    <button
                                                      className="admin-btn admin-btn--secondary"
                                                      onClick={() => enableEditMode(entry)}
                                                      style={{ marginRight: '10px' }}
                                                    >
                                                      Edit
                                                    </button>
                                                    <button
                                                      className="admin-btn admin-btn--secondary"
                                                      onClick={() => extractAndCopyQuestionNumbers(entry)}
                                                      style={{ marginRight: '10px' }}
                                                      title="Copy all question numbers to clipboard"
                                                    >
                                                      📋 Copy Numbers
                                                    </button>
                                                    <span className="admin-content-info__text">Questions are displayed in numerical order</span>
                                                    <button
                                                      className="admin-close-btn"
                                                      onClick={() => setExpandedJsonId(null)}
                                                      title="Close"
                                                    >
                                                      ×
                                                    </button>
                                                  </>
                                                )}
                                              </div>
                                            </div>

                                            {isEditing && editingId === entry.id && rawEditError && (
                                              <div className="alert alert-error" style={{ marginTop: '12px' }}>
                                                {rawEditError}
                                              </div>
                                            )}

                                            {/* Use edited data if in edit mode for this entry */}
                                            {(() => {
                                              const displayData = (isEditing && editingId === entry.id) ? editedExamData : examData;
                                              const validationErrors = getValidationErrors(displayData);

                                              if (isEditing && editingId === entry.id && isRawEditMode) {
                                                return (
                                                  <div className="admin-raw-edit-container">
                                                    <textarea
                                                      className="admin-form-control raw-json-textarea"
                                                      value={rawJsonBuffer}
                                                      onChange={(e) => {
                                                        setRawJsonBuffer(e.target.value);
                                                        if (rawEditError) setRawEditError(null);
                                                      }}
                                                      rows={30}
                                                      style={{ height: '70vh', marginTop: '16px' }}
                                                    />
                                                  </div>
                                                );
                                              }

                                              return (displayData.questions && displayData.questions.length > 0 ? (
                                                <div className="admin-questions-content">
                                                  <div className="admin-questions-summary">
                                                    {isEditing && editingId === entry.id ? (
                                                      <div className="admin-metadata-editor">
                                                        <div className="meta-field">
                                                          <label>Exam Board</label>
                                                          <input
                                                            type="text"
                                                            value={displayData.exam?.board || displayData.metadata?.board || displayData.exam?.exam_board || displayData.metadata?.exam_board || ''}
                                                            onChange={(e) => handleMetadataChange('board', e.target.value)}
                                                          />
                                                        </div>
                                                        <div className="meta-field">
                                                          <label>Series</label>
                                                          <input
                                                            type="text"
                                                            value={displayData.exam?.exam_series || displayData.metadata?.exam_series || ''}
                                                            onChange={(e) => handleMetadataChange('exam_series', e.target.value)}
                                                          />
                                                        </div>
                                                        <div className="meta-field">
                                                          <label>Subject</label>
                                                          <input
                                                            type="text"
                                                            value={displayData.exam?.subject || displayData.metadata?.subject || ''}
                                                            onChange={(e) => handleMetadataChange('subject', e.target.value)}
                                                          />
                                                        </div>
                                                        <div className="meta-field">
                                                          <label>Tier</label>
                                                          <input
                                                            type="text"
                                                            value={displayData.exam?.tier || displayData.metadata?.tier || ''}
                                                            onChange={(e) => handleMetadataChange('tier', e.target.value)}
                                                          />
                                                        </div>
                                                        <div className="meta-field">
                                                          <label>Qualification</label>
                                                          <input
                                                            type="text"
                                                            value={displayData.exam?.qualification || displayData.metadata?.qualification || ''}
                                                            onChange={(e) => handleMetadataChange('qualification', e.target.value)}
                                                          />
                                                        </div>
                                                        <div className="meta-field">
                                                          <label>Code</label>
                                                          <input
                                                            type="text"
                                                            value={displayData.exam?.code || displayData.metadata?.code || displayData.exam?.exam_code || displayData.metadata?.exam_code || ''}
                                                            onChange={(e) => handleMetadataChange('code', e.target.value)}
                                                          />
                                                        </div>
                                                      </div>
                                                    ) : (
                                                      <>
                                                        <span className="admin-summary-item">
                                                          <strong>Exam Series:</strong> {examSeries}
                                                        </span>
                                                        <span className="admin-summary-item">
                                                          <strong>Total Questions:</strong> {questionCount}
                                                        </span>
                                                        <span className="admin-summary-item">
                                                          <strong>Sub-questions:</strong> {subQuestionCount}
                                                        </span>
                                                        <span className="admin-summary-item">
                                                          <strong>Total Marks:</strong>
                                                          {calculateExamTotalMarks(displayData.questions)}
                                                          {validationErrors.totalMismatch && (
                                                            <span title={`Total marks mismatch (expected ${validationErrors.expectedMarks || 80}) - check for errors below. Found: ${calculateExamTotalMarks(displayData.questions)}`} style={{ marginLeft: '8px', cursor: 'help', fontSize: '1.2em' }}>🛑</span>
                                                          )}
                                                          {Object.keys(validationErrors.questionMismatches || {}).length > 0 && (
                                                            <span title="Internal question mark conflicts detected (Parent vs Sub Sum). Check individual question items." style={{ marginLeft: '8px', cursor: 'help', fontSize: '1.2em' }}>⚠️</span>
                                                          )}
                                                        </span>
                                                      </>
                                                    )}
                                                  </div>

                                                  {/* Audit Breakdown (Only shown if total 100/80 mismatch) */}
                                                  {validationErrors.totalMismatch && validationErrors.audit && (
                                                    <div className="admin-audit-section" style={{
                                                      backgroundColor: 'rgba(239, 68, 68, 0.05)',
                                                      border: '1px dashed #ef4444',
                                                      borderRadius: '8px',
                                                      padding: '12px',
                                                      marginBottom: '16px',
                                                      fontSize: '11px'
                                                    }}>
                                                      <div style={{ fontWeight: 'bold', marginBottom: '8px', color: '#ef4444', textTransform: 'uppercase' }}>
                                                        🔍 Mark Audit (Paper Total: {calculateExamTotalMarks(displayData.questions)})
                                                      </div>
                                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                                                        {Object.entries(validationErrors.audit).map(([q, m]) => (
                                                          <span key={q} style={{
                                                            padding: '2px 6px',
                                                            backgroundColor: m === 0 ? '#7f1d1d' : '#374151',
                                                            borderRadius: '6px',
                                                            color: '#ffffff',
                                                          }}>
                                                            Q{q}: <strong>{m}</strong>
                                                          </span>
                                                        ))}
                                                      </div>
                                                      <div style={{ marginTop: '8px', fontStyle: 'italic', color: '#666' }}>
                                                        Total = {Object.values(validationErrors.audit).join(' + ')} = {calculateExamTotalMarks(displayData.questions)}
                                                      </div>
                                                    </div>
                                                  )}

                                                  {/* Detailed Structure Mismatch Alert ... */}
                                                  {/* [KEEP EXISTING MISMATCH ALERT LOGIC] */}

                                                  {Array.isArray(displayData.sourceExtracts) && displayData.sourceExtracts.length > 0 && (
                                                    <div style={{
                                                      backgroundColor: '#f8fafc',
                                                      border: '1px solid #cbd5e1',
                                                      borderRadius: '8px',
                                                      padding: '14px',
                                                      marginBottom: '16px'
                                                    }}>
                                                      <h6 className="admin-questions-summary__title" style={{ marginBottom: '10px', color: '#1e293b' }}>
                                                        📖 Reading Insert / Source Extracts ({displayData.sourceExtracts.length})
                                                      </h6>
                                                      {displayData.sourceExtracts.map((ext, extIdx) => (
                                                        <div key={extIdx} style={{
                                                          backgroundColor: '#ffffff',
                                                          border: '1px solid #e2e8f0',
                                                          borderRadius: '6px',
                                                          padding: '10px 12px',
                                                          marginBottom: extIdx < displayData.sourceExtracts.length - 1 ? '10px' : 0
                                                        }}>
                                                          <div style={{ fontWeight: '600', fontSize: '0.85rem', color: '#0f172a', marginBottom: '6px' }}>
                                                            {ext.label || `Source Extract ${extIdx + 1}`}
                                                          </div>
                                                          <div style={{ whiteSpace: 'pre-wrap', fontSize: '0.82rem', color: '#334155', lineHeight: '1.5' }}>
                                                            {ext.text}
                                                          </div>
                                                        </div>
                                                      ))}
                                                    </div>
                                                  )}

                                                  <div className="admin-questions-list">
                                                    {displayData.questions.map((question, qIndex) => (
                                                      <div key={qIndex} className="admin-question-item">
                                                        <div className="admin-question-header">
                                                          <div className="admin-question-main">
                                                            {isEditing && editingId === entry.id ? (
                                                              <>
                                                                  <input
                                                                    type="text"
                                                                    className="admin-question-number-input"
                                                                    value={question.number || question.question_number || question.questionNumber || ''}
                                                                    onChange={(e) => handleQuestionFieldChange(qIndex, 'number', e.target.value)}
                                                                  />
                                                                  <textarea
                                                                    className="admin-question-text-input"
                                                                    value={question.text || question.question_text || question.questionText || ''}
                                                                    onChange={(e) => handleQuestionFieldChange(qIndex, 'text', e.target.value)}
                                                                    rows={2}
                                                                  />
                                                              </>
                                                            ) : (
                                                              <>
                                                                <span className="admin-question-number">{question.number || question.question_number || question.questionNumber || (qIndex + 1)}</span>
                                                                <span className="admin-question-text">{question.text || question.question_text || question.questionText || ''}</span>
                                                              </>
                                                            )}
                                                          </div>

                                                          {isEditing && editingId === entry.id ? (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                                              {validationErrors.questionMismatches && validationErrors.questionMismatches[qIndex] && (
                                                                <span title={`Marks sum mismatch: Parent (${validationErrors.questionMismatches[qIndex].parent}) vs Sub (${validationErrors.questionMismatches[qIndex].sub})`} style={{ cursor: 'help' }}>❌</span>
                                                              )}
                                                              <div className="mark-editor">
                                                                <label>Marks</label>
                                                                <input
                                                                  type="number"
                                                                  className="admin-mark-input"
                                                                  value={question.marks}
                                                                  onChange={(e) => handleMarkChange(qIndex, e.target.value)}
                                                                />
                                                              </div>
                                                              <button
                                                                className="admin-btn admin-btn--icon admin-btn--danger"
                                                                onClick={() => removeQuestion(qIndex)}
                                                                title="Remove Question"
                                                                style={{ padding: '6px', marginLeft: '8px' }}
                                                              >
                                                                <Trash2 size={16} />
                                                              </button>
                                                            </div>
                                                          ) : (
                                                            <div style={{ display: 'flex', alignItems: 'center' }}>
                                                              {validationErrors.questionMismatches && validationErrors.questionMismatches[qIndex] && (
                                                                <span title={`Marks sum mismatch: Parent (${validationErrors.questionMismatches[qIndex].parent}) vs Sub (${validationErrors.questionMismatches[qIndex].sub})`} style={{ marginRight: '8px', cursor: 'help', fontSize: '16px' }}>❌</span>
                                                              )}
                                                              {getQuestionMarksRecursive(question) > 0 && (
                                                                <span className="admin-question-marks">[{getQuestionMarksRecursive(question)} marks]</span>
                                                              )}
                                                            </div>
                                                          )}
                                                        </div>

                                                        {(question.subQuestions || question.sub_questions) && (question.subQuestions || question.sub_questions).length > 0 && (
                                                          <div className="admin-sub-questions">
                                                            {(question.subQuestions || question.sub_questions).map((subQ, sIndex) => (
                                                              <div key={sIndex} className="admin-sub-question-item">
                                                                <div className="admin-sub-question-content">
                                                                  {isEditing && editingId === entry.id ? (
                                                                    <>
                                                                      <input
                                                                        type="text"
                                                                        className="admin-sub-question-part-input"
                                                                        value={subQ.part || subQ.question_part || subQ.number || ''}
                                                                        onChange={(e) => handleSubQuestionFieldChange(qIndex, sIndex, 'part', e.target.value)}
                                                                      />
                                                                      <textarea
                                                                        className="admin-sub-question-text-input"
                                                                        value={subQ.text || subQ.question_text || subQ.questionText || ''}
                                                                        onChange={(e) => handleSubQuestionFieldChange(qIndex, sIndex, 'text', e.target.value)}
                                                                        rows={1}
                                                                      />
                                                                      <button
                                                                        className="admin-btn admin-btn--icon admin-btn--danger"
                                                                        onClick={() => removeSubQuestion(qIndex, sIndex)}
                                                                        title="Remove Sub-question"
                                                                        style={{ padding: '4px', marginLeft: '4px' }}
                                                                      >
                                                                        <Trash2 size={14} />
                                                                      </button>
                                                                    </>
                                                                  ) : (
                                                                    <>
                                                                      <span className="admin-sub-question-number">{subQ.part || subQ.number || subQ.question_part || subQ.subQuestionNumber || String.fromCharCode(97 + sIndex)}</span>
                                                                      <span className="admin-sub-question-text">{subQ.text || subQ.question_text || subQ.questionText || ''}</span>
                                                                    </>
                                                                  )}
                                                                </div>
                                                                {isEditing && editingId === entry.id ? (
                                                                  <input
                                                                    type="number"
                                                                    className="admin-mark-input"
                                                                    value={subQ.marks}
                                                                    onChange={(e) => handleSubQuestionMarkChange(qIndex, sIndex, e.target.value)}
                                                                  />
                                                                ) : (
                                                                  subQ.marks && (
                                                                    <span className="admin-sub-question-marks">[{subQ.marks} marks]</span>
                                                                  )
                                                                )}
                                                              </div>
                                                            ))}
                                                          </div>
                                                        )}

                                                        {isEditing && editingId === entry.id && (
                                                          <div className="admin-sub-question-actions" style={{ paddingLeft: '48px', marginTop: '8px', marginBottom: '12px' }}>
                                                            <button
                                                              className="admin-btn admin-btn--secondary admin-btn--sm"
                                                              onClick={() => addSubQuestion(qIndex)}
                                                            >
                                                              + Add Sub-question
                                                            </button>
                                                          </div>
                                                        )}
                                                      </div>
                                                    ))}
                                                  </div>
                                                </div>
                                              ) : (
                                                <div className="no-questions">
                                                  <p>No questions found in this exam paper data.</p>
                                                  <details style={{ marginTop: '16px' }}>
                                                    <summary style={{ cursor: 'pointer', color: '#666' }}>View Raw Exam JSON</summary>
                                                    <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', background: '#f5f5f5', padding: '16px', borderRadius: '4px', marginTop: '8px' }}>
                                                      {JSON.stringify(examData, null, 2)}
                                                    </pre>
                                                  </details>
                                                </div>
                                              ));
                                            })()}
                                          </>
                                        )}
                                      </div>
                                    </td>
                                  </tr>
                                )
                              }
                            </React.Fragment>
                          );
                        })
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Marking Scheme Tab */}
        {activeTab === 'marking-scheme' && (
          <div className="admin-tab-content">
            <div className="admin-section-header">
              <h2 className="admin-section-header__title">Marking Schemes</h2>
              <p>Manage marking scheme data for exam papers</p>
            </div>

            {/* Marking Scheme Upload Form */}
            <div className="admin-upload-section">
              <div className="upload-form">
                <div className="admin-form-group">
                  <textarea
                    id="markingSchemeData"
                    value={markingSchemeForm.markingSchemeData}
                    onChange={(e) => handleMarkingSchemeInputChange('markingSchemeData', e.target.value)}
                    placeholder="Paste your marking scheme data here..."
                    rows={8}
                    className="admin-form-control"
                  />
                </div>
                <div className="admin-form-actions">
                  <button
                    type="button"
                    onClick={uploadMarkingSchemeData}
                    disabled={loadingMarking || !isMarkingSchemeFormValid()}
                    className="admin-btn admin-btn--primary"
                  >
                    <FileText size={16} />
                    {loadingMarking ? 'Uploading...' : 'Upload Marking Scheme'}
                  </button>
                  <button
                    type="button"
                    onClick={resetMarkingSchemeForm}
                    className="admin-btn admin-btn--secondary"
                  >
                    Clear
                  </button>
                </div>
              </div>
            </div>

            {/* Marking Scheme List */}
            <div className="admin-data-section">
              <AdminFilterContainer
                entries={markingSchemeEntries}
                tabType="marking"
                examBoard={examBoardFilter}
                qualification={qualificationFilter}
                subject={subjectFilter}
                onExamBoardChange={setExamBoardFilter}
                onQualificationChange={setQualificationFilter}
                onSubjectChange={setSubjectFilter}
                loading={loadingMarking}
              />
              <div className="admin-data-section__header">
                <h3 className="admin-data-section__title">Marking Schemes ({filteredMarkingSchemeEntries.length})</h3>
                 <div className="admin-data-section__actions" style={{ display: 'flex', gap: '8px' }}>
                   {isAuditingMarkTypes && (
                     <div className="audit-progress" style={{ fontSize: '0.8rem', color: '#666', display: 'flex', alignItems: 'center' }}>
                       Auditing: {auditProgress.current}/{auditProgress.total}...
                     </div>
                   )}
                   <button
                     onClick={runMarkTypeAudit}
                     className="admin-btn admin-btn--secondary"
                     disabled={isAuditingMarkTypes}
                   >
                     <RefreshCw size={16} className={isAuditingMarkTypes ? 'animate-spin' : ''} />
                     Audit Mark Types
                   </button>
                   {/* Delete All button removed per request */}
                 </div>
              </div>

              {loadingMarking ? (
                <div className="admin-loading-spinner-container">
                  <div className="admin-spinner"></div>
                  <p>Loading marking schemes...</p>
                </div>
              ) : markingSchemeEntries.length === 0 ? (
                <div className="no-data">
                  <p>No marking schemes uploaded yet.</p>
                </div>
              ) : (
                <div className="admin-table-container">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th className="admin-table__header">Marking Scheme</th>
                        <th className="admin-table__header">Qualification</th>
                        <th className="admin-table__header">Subject</th>
                        <th className="admin-table__header">Exam Series</th>
                        <th className="admin-table__header">Mark Type</th>
                        <th className="admin-table__header">Uploaded</th>
                        <th className="admin-table__header">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        let lastSeries = null;
                        let isOdd = false;

                        return filteredMarkingSchemeEntries.map(entry => {
                          // Extract exam details from either structure
                          const examDetails = entry.examDetails || entry.markingSchemeData?.examDetails || entry.metadata || entry.exam || {};
                          const questionsRaw = entry.questions || entry.markingSchemeData?.questions || entry.data?.questions || {};
                          const questions = entry.questions || entry.markingSchemeData?.questions || {};

                          // Get display values
                          const board = examDetails.board || 'N/A';
                          const qualification = examDetails.qualification || 'N/A';
                          const subject = examDetails.subject || 'N/A';
                          const paperCode = examDetails.paperCode || 'N/A';
                          const examSeries = examDetails.exam_series || 'N/A';

                          // Calculate counts
                          const sortedQuestionKeys = Object.keys(questions).sort((a, b) => {
                            const numA = parseInt(a);
                            const numB = parseInt(b);
                            if (!isNaN(numA) && !isNaN(numB)) {
                              return numA - numB;
                            }
                            return a.localeCompare(b);
                          });
                          const questionCount = entry.totalQuestions || sortedQuestionKeys.length || 0;
 
                          // Use the persistent markType from server if it exists
                          const isIntegerOnly = entry.markType === 'integer_only';
                          const hasAuditData = !!entry.markType;
                          if (expandedMarkingSchemeId === entry.id) {
                            // Suppressed debug log for rendering row
                          }

                          // Determine render group color
                          const currentGroupSeries = entry.normalizedSeries || examSeries;
                          if (currentGroupSeries !== lastSeries) {
                            isOdd = !isOdd;
                            lastSeries = currentGroupSeries;
                          }

                          return (
                            <React.Fragment key={entry.id}>
                              <tr className={`admin-table__row ${isOdd ? 'admin-row-odd' : 'admin-row-even'}`}>
                                <td className="admin-table__cell exam-paper-link">
                                  <div
                                    className="clickable-exam-paper"
                                    onClick={() => {
                                      const newExpandedId = expandedMarkingSchemeId === entry.id ? null : entry.id;
                                      setExpandedMarkingSchemeId(newExpandedId);
                                      if (newExpandedId) {
                                        const hasData = entry.questions || entry.markingSchemeData?.questions;
                                        if (!hasData || !entry.isFullyLoaded) {
                                          fetchMarkingSchemeDetails(entry.id);
                                        }
                                      }
                                    }}
                                    title="Click to view marking scheme content"
                                  >
                                    <span className="exam-paper-name">
                                      {board !== 'N/A' ?
                                        `${board} ${qualification} - ${paperCode}`.replace(/\s+/g, ' ').trim() :
                                        `Marking Scheme ${entry.id}`
                                      }
                                    </span>
                                    <span className="expand-indicator">
                                      {entry.isLoadingDetails ? (
                                        <div className="mini-spinner"></div>
                                      ) : (
                                        expandedMarkingSchemeId === entry.id ? '▼' : '▶'
                                      )}
                                    </span>
                                  </div>
                                </td>
                                <td className="admin-table__cell">{qualification}</td>
                                <td className="admin-table__cell">{subject}</td>
                                <td className="admin-table__cell">{examSeries}</td>
                                <td className="admin-table__cell">
                                  {!hasAuditData ? (
                                    <span style={{ fontSize: '0.75rem', color: '#999' }}>--</span>
                                  ) : isIntegerOnly ? (
                                    <span style={{ 
                                      padding: '2px 8px', 
                                      borderRadius: '4px', 
                                      backgroundColor: '#fff7ed', 
                                      color: '#9a3412',
                                      border: '1px solid #ffedd5',
                                      fontSize: '0.75rem',
                                      fontWeight: '600'
                                    }} title="Marks are integers only (missing M1, A1, etc.)">
                                      Integer Only
                                    </span>
                                  ) : (
                                    <span style={{ 
                                      padding: '2px 8px', 
                                      borderRadius: '4px', 
                                      backgroundColor: '#f0fdf4', 
                                      color: '#166534',
                                      border: '1px solid #dcfce7',
                                      fontSize: '0.75rem',
                                      fontWeight: '600'
                                    }}>
                                      Codes
                                    </span>
                                  )}
                                </td>
                                <td className="admin-table__cell">{formatDate(entry.createdAt || entry.uploadedAt)}</td>
                                <td className="admin-table__cell actions-cell">
                                  <button
                                    className="admin-btn admin-btn--icon"
                                    onClick={() => {
                                      const newId = expandedMarkingSchemeId === entry.id ? null : entry.id;
                                      setExpandedMarkingSchemeId(newId);
                                      if (newId) {
                                        const hasData = entry.questions || entry.markingSchemeData?.questions;
                                        if (!hasData || !entry.isFullyLoaded) {
                                          fetchMarkingSchemeDetails(entry.id);
                                        }
                                      }
                                    }}
                                    title="View"
                                  >
                                    <ClipboardList size={16} />
                                  </button>
                                  <button
                                    className="admin-btn admin-btn--icon"
                                    onClick={() => enableMarkingSchemeEditMode(entry)}
                                    title="Edit"
                                  >
                                    <FileText size={16} />
                                  </button>
                                  <button
                                    className="admin-btn admin-btn--icon btn-danger"
                                    onClick={() => deleteMarkingSchemeEntry(entry.id)}
                                    title="Delete"
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                </td>
                              </tr>

                              {/* Expanded content row */}
                              {expandedMarkingSchemeId === entry.id && (
                                <tr className="admin-expansion-row">
                                  <td colSpan={10}>
                                    <div className="admin-expansion-content">
                                      {entry.isLoadingDetails ? (
                                        <div className="row-loading-state">
                                          <div className="admin-spinner"></div>
                                          <p>Loading scheme details...</p>
                                        </div>
                                      ) : (
                                        <>
                                          <div className="admin-content-header">
                                            <h4 className="admin-content-header__title">
                                              {isMarkingSchemeEditing && editingMarkingSchemeId === entry.id ? 'Editing: ' : 'Marking Scheme Details: '}
                                              {
                                                board !== 'N/A' ?
                                                  `${board} ${qualification} - ${paperCode}`.replace(/\s+/g, ' ').trim() :
                                                  `Marking Scheme ${entry.id}`
                                              }</h4>
                                            <div className="admin-content-info">
                                              {isMarkingSchemeEditing && editingMarkingSchemeId === entry.id ? (
                                                <div className="admin-edit-actions">
                                                  <button
                                                    className="admin-btn admin-btn--primary"
                                                    onClick={saveMarkingSchemeChanges}
                                                    disabled={isSaving}
                                                  >
                                                    {isSaving ? 'Saving...' : 'Save Changes'}
                                                  </button>
                                                  <button
                                                    className="admin-btn admin-btn--secondary"
                                                    onClick={toggleMarkingSchemeRawEditMode}
                                                    disabled={isSaving}
                                                  >
                                                    {isMarkingSchemeRawEditMode ? '📟 Back to View' : '🛠️ Raw JSON'}
                                                  </button>
                                                  <button
                                                    className="admin-btn admin-btn--secondary"
                                                    onClick={cancelMarkingSchemeEditMode}
                                                    disabled={isSaving}
                                                  >
                                                    Cancel
                                                  </button>
                                                </div>
                                              ) : (
                                                <>
                                                  <button
                                                    className="admin-btn admin-btn--secondary"
                                                    onClick={() => enableMarkingSchemeEditMode(entry)}
                                                    style={{ marginRight: '10px' }}
                                                  >
                                                    Edit
                                                  </button>
                                                  <span className="admin-content-info__text">Questions are displayed in numerical order</span>
                                                  <button
                                                    className="admin-close-btn"
                                                    onClick={() => setExpandedMarkingSchemeId(null)}
                                                    title="Close"
                                                  >
                                                    ×
                                                  </button>
                                                </>
                                              )}
                                            </div>
                                          </div>

                                          {/* Content Rendering based on Edit Mode */}
                                          {(() => {
                                            const displayData = (isMarkingSchemeEditing && editingMarkingSchemeId === entry.id) ? editedMarkingSchemeData : (entry.markingSchemeData || entry);

                                            if (isMarkingSchemeEditing && editingMarkingSchemeId === entry.id && isMarkingSchemeRawEditMode) {
                                              return (
                                                <div className="admin-raw-edit-container">
                                                  <textarea
                                                    className="admin-form-control raw-json-textarea"
                                                    value={markingSchemeRawJsonBuffer}
                                                    onChange={(e) => setMarkingSchemeRawJsonBuffer(e.target.value)}
                                                    rows={30}
                                                    style={{ height: '70vh', marginTop: '16px', fontFamily: 'monospace' }}
                                                  />
                                                </div>
                                              );
                                            }

                                            return (
                                              <>
                                                {/* Exam Details */}
                                                {(displayData.examDetails || displayData.exam) && (
                                                  <div className="admin-questions-content">
                                                    <h6 className="admin-questions-summary__title">Exam Information</h6>
                                                    <div className="admin-questions-summary">
                                                      <span className="admin-summary-item">
                                                        <strong>Board:</strong> {displayData.examDetails?.board || displayData.exam?.board || 'Unknown'}
                                                      </span>
                                                      <span className="admin-summary-item">
                                                        <strong>Qualification:</strong> {displayData.examDetails?.qualification || displayData.exam?.qualification || 'Unknown'}
                                                      </span>
                                                      <span className="admin-summary-item">
                                                        <strong>Subject:</strong> {displayData.examDetails?.subject || displayData.exam?.subject || 'Unknown'}
                                                      </span>
                                                      <span className="admin-summary-item">
                                                        <strong>Paper Code:</strong> {displayData.examDetails?.paperCode || displayData.exam?.paperCode || displayData.exam?.code || 'Unknown'}
                                                      </span>
                                                      <span className="admin-summary-item">
                                                        <strong>Tier:</strong> {displayData.examDetails?.tier || displayData.exam?.tier || 'N/A'}
                                                      </span>
                                                      <span className="admin-summary-item">
                                                        <strong>Exam Series:</strong> {displayData.examDetails?.exam_series || displayData.exam?.exam_series || 'Unknown'}
                                                      </span>
                                                    </div>
                                                  </div>
                                                )}

                                                {/* Summary Stats */}
                                                <div className="admin-questions-content">
                                                  <h6 className="admin-questions-summary__title">Summary Statistics</h6>
                                                  <div className="admin-questions-summary">
                                                    <span className="admin-summary-item">
                                                      <strong>Total Questions:</strong> {displayData.questions ? robustEnsureArray(displayData.questions).length : (displayData.totalQuestions || 'N/A')}
                                                    </span>
                                                    <span className="admin-summary-item">
                                                      <strong>Total Marks:</strong> {displayData.totalMarks || (displayData.questions ?
                                                        robustEnsureArray(displayData.questions).reduce((total, question) => {
                                                          const explicitMark = Number(question.totalMarks || question.maxMarks || (typeof question.marks === 'number' ? question.marks : 0));
                                                          if (explicitMark > 0) return total + explicitMark;
                                                          const marks = robustEnsureArray(question.marks);
                                                          return total + marks.length;
                                                        }, 0) : 'N/A')}
                                                    </span>
                                                  </div>
                                                </div>

                                                {/* General Marking Guidance (String or Object) */}
                                                {displayData.generalMarkingGuidance && (
                                                  <div className="admin-questions-content">
                                                    <h6 className="admin-questions-summary__title">General Marking Guidance</h6>
                                                    <div style={{
                                                      backgroundColor: '#f8fafc',
                                                      border: '1px solid #e2e8f0',
                                                      borderRadius: '8px',
                                                      padding: '12px 14px',
                                                      fontSize: '0.85rem',
                                                      color: '#334155'
                                                    }}>
                                                      {typeof displayData.generalMarkingGuidance === 'string' ? (
                                                        <p style={{ margin: 0, lineHeight: '1.5' }}>
                                                          {displayData.generalMarkingGuidance}
                                                        </p>
                                                      ) : (
                                                        <>
                                                          {displayData.generalMarkingGuidance.overview && (
                                                            <p style={{ margin: '0 0 8px 0', lineHeight: '1.5' }}>
                                                              {displayData.generalMarkingGuidance.overview}
                                                            </p>
                                                          )}
                                                          {Array.isArray(displayData.generalMarkingGuidance.levelOfResponseInstructions) && (
                                                            <ul style={{ margin: 0, paddingLeft: '20px', lineHeight: '1.5' }}>
                                                              {displayData.generalMarkingGuidance.levelOfResponseInstructions.map((inst, idx) => (
                                                                <li key={idx} style={{ marginBottom: '4px' }}>{inst}</li>
                                                              ))}
                                                            </ul>
                                                          )}
                                                        </>
                                                      )}
                                                    </div>
                                                  </div>
                                                )}

                                                {/* Source Extracts (Reading Insert) */}
                                                {Array.isArray(displayData.sourceExtracts) && displayData.sourceExtracts.length > 0 && (
                                                  <div className="admin-questions-content">
                                                    <h6 className="admin-questions-summary__title">Reading Insert / Source Extracts ({displayData.sourceExtracts.length})</h6>
                                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                                                      {displayData.sourceExtracts.map((ext, extIdx) => (
                                                        <div key={extIdx} style={{
                                                          backgroundColor: '#f8fafc',
                                                          border: '1px solid #cbd5e1',
                                                          borderRadius: '8px',
                                                          padding: '12px'
                                                        }}>
                                                          <div style={{ fontWeight: '600', fontSize: '0.85rem', color: '#0f172a', marginBottom: '6px' }}>
                                                            📖 {ext.label || `Source Extract ${extIdx + 1}`}
                                                          </div>
                                                          <div style={{ whiteSpace: 'pre-wrap', fontSize: '0.82rem', color: '#334155', lineHeight: '1.5' }}>
                                                            {ext.text}
                                                          </div>
                                                        </div>
                                                      ))}
                                                    </div>
                                                  </div>
                                                )}

                                                {/* Questions List */}
                                                {(() => {
                                                  const questionsList = robustEnsureArray(displayData.questions).map((q, idx) => ({
                                                    number: String(q.number || q.questionNumber || q.question_number || (idx + 1)),
                                                    ...q
                                                  }));

                                                  if (questionsList.length === 0) return (
                                                    <div className="no-questions">
                                                      <p>No questions found in this marking scheme.</p>
                                                    </div>
                                                  );

                                                  return (
                                                    <div className="admin-questions-content">
                                                      <h6 className="admin-questions-summary__title">Questions ({questionsList.length})</h6>
                                                      <div className="admin-questions-list">
                                                        {questionsList
                                                          .sort((a, b) => {
                                                            const numA = parseInt(a.number);
                                                            const numB = parseInt(b.number);
                                                            if (!isNaN(numA) && !isNaN(numB)) {
                                                              if (numA !== numB) return numA - numB;
                                                              return a.number.localeCompare(b.number);
                                                            }
                                                            return a.number.localeCompare(b.number);
                                                          })
                                                          .map((q) => {
                                                            const qTotalMarks = Number(q.totalMarks || q.maxMarks || (typeof q.marks === 'number' ? q.marks : 0)) || Number(displayData?.subQuestionMaxScores?.[q.number] || displayData?.subQuestionMaxScores?.[q.questionNumber]) || sumMarkCodeWeights(robustEnsureArray(q.marks)) || robustEnsureArray(q.marks).length;
                                                            const aos = Array.isArray(q.assessmentObjectives) ? q.assessmentObjectives : [];
                                                            const fallbackSummary = q.scoringType === 'DUAL_AO_LOR'
                                                              ? `Dual-AO Level-of-Response Marking Scheme (${aos.join(' + ') || 'AO5 + AO6'}, ${qTotalMarks} marks)`
                                                              : q.scoringType === 'SINGLE_AO_LOR' || Array.isArray(q.levels)
                                                                ? `Level-of-Response Marking Scheme (${aos.join(', ') || 'Levels 1–4'}, ${qTotalMarks} marks)`
                                                                : q.scoringType === 'POINT_BASED'
                                                                  ? `Point-Based Retrieval (${aos.join(', ') || 'AO1'}, ${qTotalMarks} marks)`
                                                                  : 'No answer provided';

                                                            return (
                                                            <div key={q.number} className="admin-question-item">
                                                              <div className="admin-question-main" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1 }}>
                                                                  <span className="admin-question-number">{q.number}</span>
                                                                  <span className="admin-question-text">
                                                                    {q.answer ? `Answer: ${q.answer}` : fallbackSummary}
                                                                  </span>
                                                                </div>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                                                  {q.scoringType && (
                                                                    <span style={{
                                                                      padding: '2px 8px',
                                                                      borderRadius: '4px',
                                                                      backgroundColor: '#eff6ff',
                                                                      color: '#1d4ed8',
                                                                      border: '1px solid #bfdbfe',
                                                                      fontSize: '0.72rem',
                                                                      fontWeight: '600'
                                                                    }}>
                                                                      {q.scoringType}
                                                                    </span>
                                                                  )}
                                                                  {aos.map((ao, aoIdx) => (
                                                                    <span key={aoIdx} style={{
                                                                      padding: '2px 8px',
                                                                      borderRadius: '4px',
                                                                      backgroundColor: '#f0fdf4',
                                                                      color: '#15803d',
                                                                      border: '1px solid #bbf7d0',
                                                                      fontSize: '0.72rem',
                                                                      fontWeight: '600'
                                                                    }}>
                                                                      {ao}
                                                                    </span>
                                                                  ))}
                                                                  {qTotalMarks > 0 && (
                                                                    <span className="admin-question-marks">[{qTotalMarks} marks]</span>
                                                                  )}
                                                                </div>
                                                              </div>

                                                              {/* Rubric Infringement Note */}
                                                              {q.rubricInfringementNote && (
                                                                <div style={{
                                                                  marginTop: '10px',
                                                                  padding: '10px 12px',
                                                                  backgroundColor: '#fffbeb',
                                                                  border: '1px solid #fde68a',
                                                                  borderRadius: '6px',
                                                                  color: '#92400e',
                                                                  fontSize: '0.82rem'
                                                                }}>
                                                                  <strong>⚠️ Marking Scheme Infringement Rule:</strong> {q.rubricInfringementNote}
                                                                </div>
                                                              )}

                                                              {(() => {
                                                                const mArr = robustEnsureArray(q.marks);
                                                                if (mArr.length === 0) return null;
                                                                return (
                                                                  <div className="admin-sub-questions">
                                                                    <h6 className="admin-questions-summary__title">Marks ({mArr.length})</h6>
                                                                    <div className="markdown-marking-scheme">
                                                                      {mArr.map((m, i) => {
                                                                        const mCode = m.mark || `M${i + 1}`;
                                                                        let ans = m.answer || '';
                                                                        const comms = m.comments ? ` (${m.comments})` : '';
                                                                        return (
                                                                          <div key={i} className="marking-scheme-item">
                                                                            <MarkdownMathRenderer content={`**${mCode}** ${ans}${comms}`} className="admin-markdown-content" />
                                                                          </div>
                                                                        );
                                                                      })}
                                                                    </div>
                                                                  </div>
                                                                );
                                                              })()}

                                                              {/* Guidance (supports both string guidance and array of scenario/outcome objects) */}
                                                              {(() => {
                                                                if (!q.guidance) return null;
                                                                if (typeof q.guidance === 'string') {
                                                                  return (
                                                                    <div className="admin-sub-questions" style={{ marginTop: '10px' }}>
                                                                      <h6 className="admin-questions-summary__title">Examiner Guidance</h6>
                                                                      <div style={{
                                                                        padding: '10px 12px',
                                                                        backgroundColor: '#f8fafc',
                                                                        border: '1px solid #e2e8f0',
                                                                        borderRadius: '6px',
                                                                        fontSize: '0.84rem',
                                                                        color: '#334155',
                                                                        lineHeight: '1.5'
                                                                      }}>
                                                                        {q.guidance}
                                                                      </div>
                                                                    </div>
                                                                  );
                                                                }
                                                                const gArr = robustEnsureArray(q.guidance);
                                                                if (gArr.length === 0) return null;
                                                                return (
                                                                  <div className="admin-sub-questions">
                                                                    <h6 className="admin-questions-summary__title">Guidance ({gArr.length})</h6>
                                                                    {gArr.map((g, gi) => (
                                                                      <div key={gi} className="admin-sub-question-item">
                                                                        <div className="admin-sub-question-content">
                                                                          <span className="admin-sub-question-number">{gi + 1}</span>
                                                                          <span className="admin-sub-question-text">
                                                                            {typeof g === 'string' ? g : (
                                                                              <>
                                                                                <strong>Scenario:</strong> {g.scenario}
                                                                                {g.outcome && ` | Outcome: ${g.outcome}`}
                                                                              </>
                                                                            )}
                                                                          </span>
                                                                        </div>
                                                                      </div>
                                                                    ))}
                                                                  </div>
                                                                );
                                                              })()}

                                                              {/* Single-AO Level-of-Response Ladder (q.levels) */}
                                                              {Array.isArray(q.levels) && q.levels.length > 0 && (
                                                                <div className="admin-sub-questions" style={{ marginTop: '12px' }}>
                                                                  <h6 className="admin-questions-summary__title">Level-of-Response Descriptors ({q.levels.length} Levels)</h6>
                                                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                                                    {q.levels.map((lvl, lIdx) => (
                                                                      <div key={lIdx} style={{
                                                                        backgroundColor: '#ffffff',
                                                                        border: '1px solid #e2e8f0',
                                                                        borderRadius: '6px',
                                                                        padding: '10px 12px'
                                                                      }}>
                                                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                                                          <strong style={{ color: '#0f172a', fontSize: '0.86rem' }}>
                                                                            Level {lvl.level}: {lvl.label || ''}
                                                                          </strong>
                                                                          <span style={{
                                                                            padding: '2px 8px',
                                                                            borderRadius: '4px',
                                                                            backgroundColor: '#f1f5f9',
                                                                            color: '#334155',
                                                                            fontSize: '0.75rem',
                                                                            fontWeight: '600'
                                                                          }}>
                                                                            {lvl.markRange
                                                                              ? `${lvl.markRange} marks`
                                                                              : (lvl.minMarks === lvl.maxMarks ? `${lvl.maxMarks} marks` : `${lvl.minMarks}–${lvl.maxMarks} marks`)}
                                                                          </span>
                                                                        </div>
                                                                        {Array.isArray(lvl.descriptors) && lvl.descriptors.length > 0 ? (
                                                                          <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.82rem', color: '#475569', lineHeight: '1.45' }}>
                                                                            {lvl.descriptors.map((desc, dIdx) => (
                                                                              <li key={dIdx}>{desc}</li>
                                                                            ))}
                                                                          </ul>
                                                                        ) : lvl.descriptor ? (
                                                                          <div style={{ fontSize: '0.82rem', color: '#475569', lineHeight: '1.45' }}>
                                                                            {lvl.descriptor}
                                                                          </div>
                                                                        ) : null}
                                                                      </div>
                                                                    ))}
                                                                  </div>
                                                                </div>
                                                              )}

                                                              {/* Dual-AO Level-of-Response Breakdown (q.dualAoBreakdown, e.g. Q5 AO5 + AO6) */}
                                                              {q.dualAoBreakdown && typeof q.dualAoBreakdown === 'object' && (
                                                                <div className="admin-sub-questions" style={{ marginTop: '12px' }}>
                                                                  <h6 className="admin-questions-summary__title">Dual-AO Level-of-Response Grids</h6>
                                                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                                                                    {Object.entries(q.dualAoBreakdown).map(([aoKey, aoData]) => {
                                                                      if (!aoData || typeof aoData !== 'object') return null;
                                                                      return (
                                                                        <div key={aoKey} style={{
                                                                          backgroundColor: '#f8fafc',
                                                                          border: '1px solid #cbd5e1',
                                                                          borderRadius: '8px',
                                                                          padding: '12px'
                                                                        }}>
                                                                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                                                                            <strong style={{ color: '#1e293b', fontSize: '0.9rem' }}>
                                                                              {aoData.ao || aoKey.toUpperCase()} — {aoData.skill || ''}
                                                                            </strong>
                                                                            <span className="admin-question-marks">[{aoData.maxMarks || 0} marks]</span>
                                                                          </div>
                                                                          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                                                            {Array.isArray(aoData.levels) && aoData.levels.map((lvl, lIdx) => (
                                                                              <div key={lIdx} style={{
                                                                                backgroundColor: '#ffffff',
                                                                                border: '1px solid #e2e8f0',
                                                                                borderRadius: '6px',
                                                                                padding: '8px 12px'
                                                                              }}>
                                                                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                                                                                  <strong style={{ fontSize: '0.84rem', color: '#0f172a' }}>
                                                                                    {lvl.subBand ? `${lvl.subBand} — ` : `Level ${lvl.level}: `}{lvl.label || ''}
                                                                                  </strong>
                                                                                  <span style={{
                                                                                    padding: '2px 8px',
                                                                                    borderRadius: '4px',
                                                                                    backgroundColor: '#f1f5f9',
                                                                                    color: '#334155',
                                                                                    fontSize: '0.74rem',
                                                                                    fontWeight: '600'
                                                                                  }}>
                                                                                    {lvl.minMarks === lvl.maxMarks ? `${lvl.maxMarks} marks` : `${lvl.minMarks}–${lvl.maxMarks} marks`}
                                                                                  </span>
                                                                                </div>
                                                                                {Array.isArray(lvl.descriptors) && (
                                                                                  <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.8rem', color: '#475569', lineHeight: '1.45' }}>
                                                                                    {lvl.descriptors.map((d, dIdx) => (
                                                                                      <li key={dIdx}>{d}</li>
                                                                                    ))}
                                                                                  </ul>
                                                                                )}
                                                                              </div>
                                                                            ))}
                                                                          </div>
                                                                        </div>
                                                                      );
                                                                    })}
                                                                  </div>
                                                                </div>
                                                              )}

                                                              {/* Indicative Standard Exemplars (q.indicativeStandard) */}
                                                              {q.indicativeStandard && typeof q.indicativeStandard === 'object' && Object.keys(q.indicativeStandard).length > 0 && (
                                                                <div className="admin-sub-questions" style={{ marginTop: '12px' }}>
                                                                  <h6 className="admin-questions-summary__title">Indicative Standard Exemplars</h6>
                                                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                                                    {Object.entries(q.indicativeStandard).map(([bandLabel, exemplarText]) => (
                                                                      <div key={bandLabel} style={{
                                                                        backgroundColor: '#f0fdf4',
                                                                        border: '1px solid #bbf7d0',
                                                                        borderRadius: '6px',
                                                                        padding: '10px 12px'
                                                                      }}>
                                                                        <div style={{ fontWeight: '600', fontSize: '0.83rem', color: '#166534', marginBottom: '4px' }}>
                                                                          {bandLabel}
                                                                        </div>
                                                                        <div style={{ fontSize: '0.82rem', color: '#1e293b', lineHeight: '1.5' }}>
                                                                          {exemplarText}
                                                                        </div>
                                                                      </div>
                                                                    ))}
                                                                  </div>
                                                                </div>
                                                              )}

                                                              {/* AO Content Bullets (q.aoContentBullets) */}
                                                              {Array.isArray(q.aoContentBullets) && q.aoContentBullets.length > 0 && (
                                                                <div className="admin-sub-questions" style={{ marginTop: '12px' }}>
                                                                  <h6 className="admin-questions-summary__title">Indicative AO Content Points ({q.aoContentBullets.length})</h6>
                                                                  <ul style={{
                                                                    margin: 0,
                                                                    padding: '10px 12px 10px 28px',
                                                                    backgroundColor: '#f8fafc',
                                                                    border: '1px solid #e2e8f0',
                                                                    borderRadius: '6px',
                                                                    fontSize: '0.82rem',
                                                                    color: '#334155',
                                                                    lineHeight: '1.5'
                                                                  }}>
                                                                    {q.aoContentBullets.map((bullet, bIdx) => (
                                                                      <li key={bIdx} style={{ marginBottom: '4px' }}>{bullet}</li>
                                                                    ))}
                                                                  </ul>
                                                                </div>
                                                              )}

                                                              {/* Embedded Chief Examiner Report Commentary (q.examinerReport) */}
                                                              {q.examinerReport && typeof q.examinerReport === 'object' && (
                                                                <div className="admin-sub-questions" style={{ marginTop: '12px' }}>
                                                                  <h6 className="admin-questions-summary__title">Chief Examiner Report Insights (Q{q.number})</h6>
                                                                  <div style={{
                                                                    backgroundColor: '#eff6ff',
                                                                    border: '1px solid #bfdbfe',
                                                                    borderRadius: '6px',
                                                                    padding: '10px 12px',
                                                                    fontSize: '0.82rem',
                                                                    color: '#1e3a8a',
                                                                    lineHeight: '1.5'
                                                                  }}>
                                                                    {q.examinerReport.whatWorkedWell && (
                                                                      <div style={{ marginBottom: '6px' }}>
                                                                        <strong>✅ What Worked Well:</strong> {q.examinerReport.whatWorkedWell}
                                                                      </div>
                                                                    )}
                                                                    {Array.isArray(q.examinerReport.commonPitfalls) && q.examinerReport.commonPitfalls.length > 0 && (
                                                                      <div style={{ marginBottom: '6px' }}>
                                                                        <strong>⚠️ Common Pitfalls to Avoid:</strong>
                                                                        <ul style={{ margin: '4px 0 0 0', paddingLeft: '18px' }}>
                                                                          {q.examinerReport.commonPitfalls.map((pit, pIdx) => (
                                                                            <li key={pIdx}>{pit}</li>
                                                                          ))}
                                                                        </ul>
                                                                      </div>
                                                                    )}
                                                                    {q.examinerReport.level3To4Separators && (
                                                                      <div>
                                                                        <strong>🚀 Level 3 → Level 4 Separator:</strong> {q.examinerReport.level3To4Separators}
                                                                      </div>
                                                                    )}
                                                                  </div>
                                                                </div>
                                                              )}
                                                            </div>
                                                            );
                                                          })}
                                                      </div>
                                                    </div>
                                                  );
                                                })()}

                                                {/* Metadata */}
                                                <div className="admin-metadata-section">
                                                  <h6>Metadata</h6>
                                                  <div className="metadata-info">
                                                    <p><strong>ID:</strong> {entry.id}</p>
                                                    <p><strong>Uploaded:</strong> {formatDate(entry.createdAt || entry.uploadedAt)}</p>
                                                    {entry.updatedAt && (
                                                      <p><strong>Last Updated:</strong> {formatDate(entry.updatedAt)}</p>
                                                    )}
                                                  </div>
                                                </div>
                                              </>
                                            );
                                          })()}

                                          <details style={{ marginTop: '16px' }}>
                                            <summary style={{ cursor: 'pointer', color: '#666' }}>View Raw Marking Scheme Data</summary>
                                            <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', background: '#f5f5f5', padding: '16px', borderRadius: '4px', marginTop: '8px' }}>
                                              {JSON.stringify(entry, null, 2)}
                                            </pre>
                                          </details>
                                        </>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Grade Boundaries Tab */}
        {activeTab === 'grade-boundaries' && (
          <div className="admin-tab-content">
            <div className="admin-section-header">
              <h2 className="admin-section-header__title">Grade Boundaries</h2>
              <p>Manage grade boundary data for exam papers</p>
            </div>

            {/* Grade Boundary Upload Form */}
            <div className="admin-upload-section">
              <div className="upload-form">
                <div className="admin-form-group">
                  <textarea
                    id="gradeBoundaryData"
                    value={gradeBoundaryForm.gradeBoundaryData}
                    onChange={(e) => handleGradeBoundaryInputChange('gradeBoundaryData', e.target.value)}
                    placeholder="Paste your grade boundary JSON data here..."
                    rows={8}
                    className="admin-form-control"
                  />
                </div>
                <div className="admin-form-actions">
                  <button
                    type="button"
                    onClick={uploadGradeBoundaryData}
                    disabled={loadingBoundaries || !isGradeBoundaryFormValid()}
                    className="admin-btn admin-btn--primary"
                  >
                    <FileText size={16} />
                    {loadingBoundaries ? 'Uploading...' : 'Upload Grade Boundary'}
                  </button>
                  <button
                    type="button"
                    onClick={resetGradeBoundaryForm}
                    className="admin-btn admin-btn--secondary"
                  >
                    Clear Form
                  </button>
                </div>
              </div>
            </div>

            {/* Grade Boundary List */}
            <div className="admin-data-section">
              <AdminFilterContainer
                entries={gradeBoundaryEntries}
                tabType="boundaries"
                examBoard={examBoardFilter}
                qualification={qualificationFilter}
                subject={subjectFilter}
                onExamBoardChange={setExamBoardFilter}
                onQualificationChange={setQualificationFilter}
                onSubjectChange={setSubjectFilter}
                loading={loadingBoundaries}
              />
              <div className="admin-data-section__header">
                <h3 className="admin-data-section__title">Grade Boundaries ({filteredGradeBoundaries.length})</h3>
                {/* Delete All button removed per request */}
              </div>

              {loadingBoundaries ? (
                <div className="admin-loading-spinner-container">
                  <div className="admin-spinner"></div>
                  <p>Loading grade boundaries...</p>
                </div>
              ) : gradeBoundaryEntries.length === 0 ? (
                <div className="empty-state">
                  <Database size={48} />
                  <p>No grade boundary data found</p>
                  <p>Upload JSON data to get started</p>
                </div>
              ) : (
                <div className="admin-table-container">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th className="admin-table__header">Grade Boundary</th>
                        <th className="admin-table__header">Exam Board</th>
                        <th className="admin-table__header">Qualification</th>
                        <th className="admin-table__header">Exam Series</th>
                        <th className="admin-table__header">Subjects</th>
                        <th className="admin-table__header">Uploaded</th>
                        <th className="admin-table__header">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        let lastSeries = null;
                        let isOdd = false;

                        return filteredGradeBoundaries.map(entry => {
                          const examBoard = entry.exam_board || entry.examBoard || 'N/A';
                          const qualification = entry.qualification || 'N/A';
                          const examSeries = entry.exam_series || entry.examSeries || 'N/A';
                          const subjects = entry.subjects || [];
                          const subjectCount = subjects.length;

                          // Determine render group color
                          const currentGroupSeries = entry.normalizedSeries || examSeries;
                          if (currentGroupSeries !== lastSeries) {
                            isOdd = !isOdd;
                            lastSeries = currentGroupSeries;
                          }

                          return (
                            <React.Fragment key={entry.id}>
                              <tr className={`admin-table__row ${isOdd ? 'admin-row-odd' : 'admin-row-even'}`}>
                                <td className="admin-table__cell exam-paper-link">
                                  <div
                                    className="clickable-exam-paper"
                                    onClick={() => {
                                      setExpandedGradeBoundaryId(expandedGradeBoundaryId === entry.id ? null : entry.id);
                                    }}
                                    title="Click to view grade boundary details"
                                  >
                                    <span className="exam-paper-name">
                                      {examBoard !== 'N/A' ?
                                        `${examBoard} ${qualification} (${examSeries})` :
                                        `Grade Boundary ${entry.id}`
                                      }
                                    </span>
                                    <span className="expand-indicator">
                                      {expandedGradeBoundaryId === entry.id ? '▼' : '▶'}
                                    </span>
                                  </div>
                                </td>
                                <td className="admin-table__cell">{examBoard}</td>
                                <td className="admin-table__cell">{qualification}</td>
                                <td className="admin-table__cell">{examSeries}</td>
                                <td className="admin-table__cell">
                                  {subjectCount > 0 ? (
                                    <span className="question-count">
                                      {subjectCount} {subjectCount === 1 ? 'subject' : 'subjects'}
                                    </span>
                                  ) : (
                                    <span className="no-questions">No subjects</span>
                                  )}
                                </td>
                                <td className="admin-table__cell">{formatDate(entry.uploadedAt)}</td>
                                <td className="admin-table__cell actions-cell">
                                  <button
                                    className="admin-btn admin-btn--icon"
                                    onClick={() => setExpandedGradeBoundaryId(expandedGradeBoundaryId === entry.id ? null : entry.id)}
                                    title="View"
                                  >
                                    <FileText size={16} />
                                  </button>
                                  <button
                                    className="admin-btn admin-btn--icon btn-danger"
                                    onClick={() => deleteGradeBoundaryEntry(entry.id)}
                                    title="Delete"
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                </td>
                              </tr>

                              {/* Expanded content row */}
                              {expandedGradeBoundaryId === entry.id && (
                                <tr className="admin-expanded-row">
                                  <td colSpan="7" className="admin-expanded-cell">
                                    <div className="admin-expanded-content">
                                      <div className="admin-content-header">
                                        <h4 className="admin-content-header__title">Grade Boundary Details: {
                                          examBoard !== 'N/A' ?
                                            `${examBoard} ${qualification} (${examSeries})` :
                                            `Grade Boundary ${entry.id}`
                                        }</h4>
                                        <div className="admin-content-info">
                                          <button
                                            className="admin-close-btn"
                                            onClick={() => setExpandedGradeBoundaryId(null)}
                                            title="Close"
                                          >
                                            ×
                                          </button>
                                        </div>
                                      </div>

                                      {/* Exam Information */}
                                      <div className="admin-questions-content">
                                        <h6 className="admin-questions-summary__title">Exam Information</h6>
                                        <div className="admin-questions-summary">
                                          <span className="admin-summary-item">
                                            <strong>Exam Board:</strong> {examBoard}
                                          </span>
                                          <span className="admin-summary-item">
                                            <strong>Qualification:</strong> {qualification}
                                          </span>
                                          <span className="admin-summary-item">
                                            <strong>Exam Series:</strong> {examSeries}
                                          </span>
                                          <span className="admin-summary-item">
                                            <strong>Total Subjects:</strong> {subjectCount}
                                          </span>
                                        </div>
                                      </div>

                                      {/* Subjects and Grade Boundaries */}
                                      {subjects.length > 0 && (
                                        <div className="admin-questions-content">
                                          <h6 className="admin-questions-summary__title">Subjects and Grade Boundaries</h6>
                                          <div className="admin-questions-list">
                                            {subjects
                                              .filter(subject => {
                                                if (subjectFilter === 'All') return true;
                                                const normFilter = normalizeAdminSubject(subjectFilter).toLowerCase();
                                                const normName = normalizeAdminSubject(subject.name || '').toLowerCase();
                                                return normName === normFilter || normName.includes(normFilter) || normFilter.includes(normName);
                                              })
                                              .map((subject, sIndex) => {
                                              const subjectName = subject.name || 'Unknown';
                                              const subjectCode = subject.code || 'N/A';
                                              const maxMark = subject.max_mark || 0;
                                              const tiers = subject.tiers || [];

                                              return (
                                                <div key={sIndex} className="admin-question-item">
                                                  <div className="admin-question-header">
                                                    <div className="admin-question-main">
                                                      <span className="admin-question-number">{subjectName}</span>
                                                      <span className="admin-question-text">Code: {subjectCode} | Max Mark: {maxMark}</span>
                                                    </div>
                                                  </div>

                                                  {tiers.length > 0 && (
                                                    <div className="admin-sub-questions">
                                                      {tiers.map((tier, tIndex) => {
                                                        const rawTierLevel = tier.tier_level ? String(tier.tier_level).trim() : '';
                                                        const tierLevel = (!rawTierLevel || rawTierLevel.toLowerCase() === 'unknown')
                                                          ? 'Untiered'
                                                          : rawTierLevel;
                                                        const paperCodes = tier.paper_codes || (Array.isArray(tier.papers) ? tier.papers.map(p => p.code).filter(Boolean) : []);
                                                        const boundaries =
                                                          tier.overall_total_boundaries ||
                                                          tier.papers_combined_boundaries?.total_raw_mark_required ||
                                                          tier.boundaries ||
                                                          {};
                                                        const paperBoundariesList = Array.isArray(tier.papers) ? tier.papers : [];

                                                        return (
                                                          <div key={tIndex} className="admin-sub-question-item">
                                                            <div className="admin-sub-question-content">
                                                              <span className="admin-sub-question-number">{tierLevel}</span>
                                                              <span className="admin-sub-question-text">
                                                                Papers: {paperCodes.join(', ') || 'All'}
                                                              </span>
                                                            </div>
                                                            {Object.keys(boundaries).length > 0 && (
                                                              <div className="grade-boundaries-list">
                                                                <strong>Overall Grade Boundaries:</strong>
                                                                <div className="grade-boundaries-grid">
                                                                  {Object.entries(boundaries)
                                                                    .sort(([a], [b]) => {
                                                                      const numA = parseInt(a);
                                                                      const numB = parseInt(b);
                                                                      if (!isNaN(numA) && !isNaN(numB)) {
                                                                        return numB - numA; // Descending order (9, 8, 7...)
                                                                      }
                                                                      return b.localeCompare(a);
                                                                    })
                                                                    .map(([grade, mark]) => (
                                                                      <div key={grade} className="grade-boundary-item">
                                                                        <span className="grade-label">Grade {grade}:</span>
                                                                        <span className="grade-mark">{mark} marks</span>
                                                                      </div>
                                                                    ))}
                                                                </div>
                                                              </div>
                                                            )}
                                                            {paperBoundariesList.length > 0 && paperBoundariesList.map((paperItem, pIdx) => {
                                                              const pBounds = paperItem.boundaries || paperItem.raw_mark_boundaries || {};
                                                              if (Object.keys(pBounds).length === 0) return null;
                                                              return (
                                                                <div key={pIdx} className="grade-boundaries-list" style={{ marginTop: '8px' }}>
                                                                  <strong>Paper {paperItem.code}{paperItem.max_mark ? ` (Max: ${paperItem.max_mark})` : ''}:</strong>
                                                                  <div className="grade-boundaries-grid">
                                                                    {Object.entries(pBounds)
                                                                      .sort(([a], [b]) => {
                                                                        const numA = parseInt(a);
                                                                        const numB = parseInt(b);
                                                                        if (!isNaN(numA) && !isNaN(numB)) {
                                                                          return numB - numA;
                                                                        }
                                                                        return b.localeCompare(a);
                                                                      })
                                                                      .map(([grade, mark]) => (
                                                                        <div key={grade} className="grade-boundary-item">
                                                                          <span className="grade-label">Grade {grade}:</span>
                                                                          <span className="grade-mark">{mark} marks</span>
                                                                        </div>
                                                                      ))}
                                                                  </div>
                                                                </div>
                                                              );
                                                            })}
                                                          </div>
                                                        );
                                                      })}
                                                    </div>
                                                  )}
                                                </div>
                                              );
                                            })}
                                          </div>
                                        </div>
                                      )}

                                      {/* Metadata */}
                                      <div className="admin-metadata-section">
                                        <h6>Metadata</h6>
                                        <div className="metadata-info">
                                          <p><strong>ID:</strong> {entry.id}</p>
                                          <p><strong>Uploaded:</strong> {formatDate(entry.uploadedAt)}</p>
                                        </div>
                                      </div>

                                      <details style={{ marginTop: '16px' }}>
                                        <summary style={{ cursor: 'pointer', color: '#666' }}>View Raw Grade Boundary Data</summary>
                                        <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', background: '#f5f5f5', padding: '16px', borderRadius: '4px', marginTop: '8px' }}>
                                          {JSON.stringify(entry, null, 2)}
                                        </pre>
                                      </details>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Examiner Report Tab */}
        {activeTab === 'examiner-report' && (
          <div className="admin-tab-content">
            <div className="admin-section-header">
              <h2 className="admin-section-header__title">Examiner Reports</h2>
              <p>Manage Chief Examiner Report commentary, student pitfalls, and Level 3→4 coaching insights</p>
            </div>

            {/* Examiner Report Upload Form */}
            <div className="admin-upload-section">
              <div className="upload-form">
                <div className="admin-form-group">
                  <textarea
                    id="examinerReportData"
                    value={examinerReportForm.examinerReportData}
                    onChange={(e) => handleExaminerReportInputChange('examinerReportData', e.target.value)}
                    placeholder="Paste your Examiner Report JSON data here..."
                    rows={8}
                    className="admin-form-control"
                  />
                </div>
                <div className="admin-form-actions">
                  <button
                    type="button"
                    onClick={uploadExaminerReportData}
                    disabled={loadingExaminerReports || !isExaminerReportFormValid()}
                    className="admin-btn admin-btn--primary"
                  >
                    <FileText size={16} />
                    {loadingExaminerReports ? 'Uploading...' : 'Upload Examiner Report'}
                  </button>
                  <button
                    type="button"
                    onClick={resetExaminerReportForm}
                    className="admin-btn admin-btn--secondary"
                  >
                    Clear
                  </button>
                </div>
              </div>
            </div>

            {/* Examiner Report List */}
            <div className="admin-data-section">
              <AdminFilterContainer
                entries={examinerReportEntries}
                tabType="reports"
                examBoard={examBoardFilter}
                qualification={qualificationFilter}
                subject={subjectFilter}
                onExamBoardChange={setExamBoardFilter}
                onQualificationChange={setQualificationFilter}
                onSubjectChange={setSubjectFilter}
                loading={loadingExaminerReports}
              />
              <div className="admin-data-section__header">
                <h3 className="admin-data-section__title">Examiner Reports ({filteredExaminerReportEntries.length})</h3>
              </div>

              {loadingExaminerReports ? (
                <div className="admin-loading-spinner-container">
                  <div className="admin-spinner"></div>
                  <p>Loading examiner reports...</p>
                </div>
              ) : examinerReportEntries.length === 0 ? (
                <div className="no-data">
                  <p>No examiner reports uploaded yet.</p>
                </div>
              ) : (
                <div className="admin-table-container">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th className="admin-table__header">Examiner Report</th>
                        <th className="admin-table__header">Qualification</th>
                        <th className="admin-table__header">Subject</th>
                        <th className="admin-table__header">Exam Series</th>
                        <th className="admin-table__header">Questions</th>
                        <th className="admin-table__header">Uploaded</th>
                        <th className="admin-table__header">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        let lastSeries = null;
                        let isOdd = false;

                        return filteredExaminerReportEntries.map(entry => {
                          const examDetails = entry.examDetails || entry.metadata || entry.exam || {};
                          const board = examDetails.board || examDetails.exam_board || 'N/A';
                          const qualification = examDetails.qualification || 'N/A';
                          const subject = examDetails.subject || 'N/A';
                          const paperCode = examDetails.paperCode || examDetails.exam_code || 'N/A';
                          const examSeries = examDetails.exam_series || examDetails.date || 'N/A';
                          const questionCount = entry.totalQuestions || (entry.questions ? Object.keys(entry.questions).length : 0);

                          const currentGroupSeries = entry.normalizedSeries || examSeries;
                          if (currentGroupSeries !== lastSeries) {
                            isOdd = !isOdd;
                            lastSeries = currentGroupSeries;
                          }

                          return (
                            <React.Fragment key={entry.id}>
                              <tr className={`admin-table__row ${isOdd ? 'admin-row-odd' : 'admin-row-even'}`}>
                                <td className="admin-table__cell exam-paper-link">
                                  <div
                                    className="clickable-exam-paper"
                                    onClick={() => {
                                      const newExpandedId = expandedExaminerReportId === entry.id ? null : entry.id;
                                      setExpandedExaminerReportId(newExpandedId);
                                      if (newExpandedId) {
                                        if (!entry.questions || !entry.isFullyLoaded) {
                                          fetchExaminerReportDetails(entry.id);
                                        }
                                      }
                                    }}
                                    title="Click to view examiner report content"
                                  >
                                    <span className="exam-paper-name">
                                      {board !== 'N/A'
                                        ? `${board} ${qualification} - ${paperCode}`.replace(/\s+/g, ' ').trim()
                                        : `Examiner Report ${entry.id}`}
                                    </span>
                                    <span className="expand-indicator">
                                      {entry.isLoadingDetails ? (
                                        <div className="mini-spinner"></div>
                                      ) : (
                                        expandedExaminerReportId === entry.id ? '▼' : '▶'
                                      )}
                                    </span>
                                  </div>
                                </td>
                                <td className="admin-table__cell">{qualification}</td>
                                <td className="admin-table__cell">{subject}</td>
                                <td className="admin-table__cell">{examSeries}</td>
                                <td className="admin-table__cell">{questionCount}</td>
                                <td className="admin-table__cell">{formatDate(entry.createdAt || entry.uploadedAt)}</td>
                                <td className="admin-table__cell actions-cell">
                                  <button
                                    className="admin-btn admin-btn--icon"
                                    onClick={() => {
                                      const newId = expandedExaminerReportId === entry.id ? null : entry.id;
                                      setExpandedExaminerReportId(newId);
                                      if (newId && (!entry.questions || !entry.isFullyLoaded)) {
                                        fetchExaminerReportDetails(entry.id);
                                      }
                                    }}
                                    title="View"
                                  >
                                    <ClipboardList size={16} />
                                  </button>
                                  <button
                                    className="admin-btn admin-btn--icon"
                                    onClick={() => {
                                      if (!entry.questions || !entry.isFullyLoaded) {
                                        fetchExaminerReportDetails(entry.id).then(full => {
                                          if (full) enableExaminerReportEditMode(full);
                                        });
                                      } else {
                                        enableExaminerReportEditMode(entry);
                                      }
                                    }}
                                    title="Edit Raw JSON"
                                  >
                                    <FileText size={16} />
                                  </button>
                                  <button
                                    className="admin-btn admin-btn--icon btn-danger"
                                    onClick={() => deleteExaminerReportEntry(entry.id)}
                                    title="Delete"
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                </td>
                              </tr>

                              {expandedExaminerReportId === entry.id && (
                                <tr className="admin-expansion-row">
                                  <td colSpan={7}>
                                    <div className="admin-expansion-content">
                                      {entry.isLoadingDetails ? (
                                        <div className="row-loading-state">
                                          <div className="admin-spinner"></div>
                                          <p>Loading examiner report details...</p>
                                        </div>
                                      ) : (
                                        <>
                                          <div className="admin-content-header">
                                            <h4 className="admin-content-header__title">
                                              {isExaminerReportEditing && editingExaminerReportId === entry.id ? 'Editing: ' : 'Examiner Report Details: '}
                                              {board !== 'N/A'
                                                ? `${board} ${qualification} - ${paperCode} (${examSeries})`
                                                : `Examiner Report ${entry.id}`}
                                            </h4>
                                            <div className="admin-content-info">
                                              {isExaminerReportEditing && editingExaminerReportId === entry.id ? (
                                                <div className="admin-edit-actions">
                                                  <button
                                                    className="admin-btn admin-btn--primary"
                                                    onClick={saveExaminerReportChanges}
                                                    disabled={isSaving}
                                                  >
                                                    {isSaving ? 'Saving...' : 'Save Changes'}
                                                  </button>
                                                  <button
                                                    className="admin-btn admin-btn--secondary"
                                                    onClick={toggleExaminerReportRawEditMode}
                                                    disabled={isSaving}
                                                  >
                                                    {isExaminerReportRawEditMode ? '📟 Back to View' : '🛠️ Raw JSON'}
                                                  </button>
                                                  <button
                                                    className="admin-btn admin-btn--secondary"
                                                    onClick={cancelExaminerReportEditMode}
                                                    disabled={isSaving}
                                                  >
                                                    Cancel
                                                  </button>
                                                </div>
                                              ) : (
                                                <>
                                                  <button
                                                    className="admin-btn admin-btn--secondary"
                                                    onClick={() => enableExaminerReportEditMode(entry)}
                                                    style={{ marginRight: '10px' }}
                                                  >
                                                    Edit JSON
                                                  </button>
                                                  <button
                                                    className="admin-close-btn"
                                                    onClick={() => setExpandedExaminerReportId(null)}
                                                    title="Close"
                                                  >
                                                    ×
                                                  </button>
                                                </>
                                              )}
                                            </div>
                                          </div>

                                          {(() => {
                                            const displayData = (isExaminerReportEditing && editingExaminerReportId === entry.id)
                                              ? editedExaminerReportData
                                              : entry;

                                            if (isExaminerReportEditing && editingExaminerReportId === entry.id && isExaminerReportRawEditMode) {
                                              return (
                                                <div className="admin-raw-edit-container">
                                                  <textarea
                                                    className="admin-form-control raw-json-textarea"
                                                    value={examinerReportRawJsonBuffer}
                                                    onChange={(e) => setExaminerReportRawJsonBuffer(e.target.value)}
                                                    rows={30}
                                                    style={{ height: '70vh', marginTop: '16px', fontFamily: 'monospace' }}
                                                  />
                                                </div>
                                              );
                                            }

                                            const questionsList = robustEnsureArray(displayData.questions).map((q, idx) => ({
                                              number: String(q.number || q.questionNumber || q.question_number || (idx + 1)),
                                              ...q
                                            }));

                                            return (
                                              <>
                                                {/* Exam Information */}
                                                <div className="admin-questions-content">
                                                  <h6 className="admin-questions-summary__title">Exam Information</h6>
                                                  <div className="admin-questions-summary">
                                                    <span className="admin-summary-item">
                                                      <strong>Board:</strong> {displayData.examDetails?.board || 'Unknown'}
                                                    </span>
                                                    <span className="admin-summary-item">
                                                      <strong>Qualification:</strong> {displayData.examDetails?.qualification || 'Unknown'}
                                                    </span>
                                                    <span className="admin-summary-item">
                                                      <strong>Subject:</strong> {displayData.examDetails?.subject || 'Unknown'}
                                                    </span>
                                                    <span className="admin-summary-item">
                                                      <strong>Paper Code:</strong> {displayData.examDetails?.paperCode || 'Unknown'}
                                                    </span>
                                                    <span className="admin-summary-item">
                                                      <strong>Paper:</strong> {displayData.examDetails?.paper || 'Unknown'}
                                                    </span>
                                                    <span className="admin-summary-item">
                                                      <strong>Exam Series:</strong> {displayData.examDetails?.exam_series || 'Unknown'}
                                                    </span>
                                                  </div>
                                                </div>

                                                {/* Overall Summary */}
                                                {displayData.summary && (
                                                  <div className="admin-questions-content">
                                                    <h6 className="admin-questions-summary__title">Overall Examiner Summary</h6>
                                                    <div style={{
                                                      backgroundColor: '#f8fafc',
                                                      border: '1px solid #cbd5e1',
                                                      borderRadius: '8px',
                                                      padding: '14px',
                                                      fontSize: '0.84rem',
                                                      color: '#1e293b',
                                                      lineHeight: '1.55'
                                                    }}>
                                                      {displayData.summary.overallPerformance && (
                                                        <p style={{ margin: '0 0 12px 0' }}>
                                                          <strong>Overview:</strong> {displayData.summary.overallPerformance}
                                                        </p>
                                                      )}
                                                      {Array.isArray(displayData.summary.areasWhereStudentsExcelled) && displayData.summary.areasWhereStudentsExcelled.length > 0 && (
                                                        <div style={{ marginBottom: '10px' }}>
                                                          <strong style={{ color: '#15803d' }}>✅ Areas Where Students Excelled:</strong>
                                                          <ul style={{ margin: '4px 0 0 0', paddingLeft: '20px' }}>
                                                            {displayData.summary.areasWhereStudentsExcelled.map((item, idx) => (
                                                              <li key={idx} style={{ marginBottom: '3px' }}>{item}</li>
                                                            ))}
                                                          </ul>
                                                        </div>
                                                      )}
                                                      {Array.isArray(displayData.summary.areasWhereStudentsStruggled) && displayData.summary.areasWhereStudentsStruggled.length > 0 && (
                                                        <div>
                                                          <strong style={{ color: '#b91c1c' }}>⚠️ Common Student Pitfalls & Areas of Difficulty:</strong>
                                                          <ul style={{ margin: '4px 0 0 0', paddingLeft: '20px' }}>
                                                            {displayData.summary.areasWhereStudentsStruggled.map((item, idx) => (
                                                              <li key={idx} style={{ marginBottom: '3px' }}>{item}</li>
                                                            ))}
                                                          </ul>
                                                        </div>
                                                      )}
                                                    </div>
                                                  </div>
                                                )}

                                                {/* Assessment Objectives Commentary */}
                                                {Array.isArray(displayData.assessmentObjectives) && displayData.assessmentObjectives.length > 0 && (
                                                  <div className="admin-questions-content">
                                                    <h6 className="admin-questions-summary__title">Assessment Objectives Commentary ({displayData.assessmentObjectives.length})</h6>
                                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                                      {displayData.assessmentObjectives.map((aoItem, idx) => (
                                                        <div key={idx} style={{
                                                          backgroundColor: '#ffffff',
                                                          border: '1px solid #e2e8f0',
                                                          borderRadius: '6px',
                                                          padding: '10px 12px'
                                                        }}>
                                                          <div style={{ fontWeight: '600', fontSize: '0.85rem', color: '#0f172a', marginBottom: '4px' }}>
                                                            {aoItem.ao}: {aoItem.title || ''}
                                                          </div>
                                                          {Array.isArray(aoItem.commonErrors) && aoItem.commonErrors.length > 0 && (
                                                            <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.82rem', color: '#475569', lineHeight: '1.45' }}>
                                                              {aoItem.commonErrors.map((err, eIdx) => (
                                                                <li key={eIdx}>{err}</li>
                                                              ))}
                                                            </ul>
                                                          )}
                                                        </div>
                                                      ))}
                                                    </div>
                                                  </div>
                                                )}

                                                {/* Individual Question Reports */}
                                                {questionsList.length > 0 && (
                                                  <div className="admin-questions-content">
                                                    <h6 className="admin-questions-summary__title">Question-by-Question Examiner Insights ({questionsList.length})</h6>
                                                    <div className="admin-questions-list">
                                                      {questionsList.map((q) => (
                                                        <div key={q.number} className="admin-question-item">
                                                          <div className="admin-question-main" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                                              <span className="admin-question-number">Q{q.number}</span>
                                                              <span className="admin-question-text" style={{ fontWeight: '600' }}>
                                                                Question {q.number} Examiner Commentary
                                                              </span>
                                                            </div>
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                                              {Array.isArray(q.assessmentObjectives) && q.assessmentObjectives.map((ao, aoIdx) => (
                                                                <span key={aoIdx} style={{
                                                                  padding: '2px 8px',
                                                                  borderRadius: '4px',
                                                                  backgroundColor: '#f0fdf4',
                                                                  color: '#15803d',
                                                                  border: '1px solid #bbf7d0',
                                                                  fontSize: '0.72rem',
                                                                  fontWeight: '600'
                                                                }}>
                                                                  {ao}
                                                                </span>
                                                              ))}
                                                              {q.maxMarks && (
                                                                <span className="admin-question-marks">[{q.maxMarks} marks]</span>
                                                              )}
                                                            </div>
                                                          </div>

                                                          <div style={{
                                                            marginTop: '10px',
                                                            display: 'flex',
                                                            flexDirection: 'column',
                                                            gap: '8px',
                                                            fontSize: '0.83rem',
                                                            lineHeight: '1.5'
                                                          }}>
                                                            {q.whatWorkedWell && (
                                                              <div style={{
                                                                padding: '8px 12px',
                                                                backgroundColor: '#f0fdf4',
                                                                border: '1px solid #bbf7d0',
                                                                borderRadius: '6px',
                                                                color: '#14532d'
                                                              }}>
                                                                <strong>✅ What Worked Well:</strong> {q.whatWorkedWell}
                                                              </div>
                                                            )}
                                                            {Array.isArray(q.commonPitfalls) && q.commonPitfalls.length > 0 && (
                                                              <div style={{
                                                                padding: '8px 12px',
                                                                backgroundColor: '#fef2f2',
                                                                border: '1px solid #fecaca',
                                                                borderRadius: '6px',
                                                                color: '#7f1d1d'
                                                              }}>
                                                                <strong>⚠️ Common Pitfalls & Misunderstandings:</strong>
                                                                <ul style={{ margin: '4px 0 0 0', paddingLeft: '18px' }}>
                                                                  {q.commonPitfalls.map((pit, pIdx) => (
                                                                    <li key={pIdx}>{pit}</li>
                                                                  ))}
                                                                </ul>
                                                              </div>
                                                            )}
                                                            {q.level3To4Separators && (
                                                              <div style={{
                                                                padding: '8px 12px',
                                                                backgroundColor: '#eff6ff',
                                                                border: '1px solid #bfdbfe',
                                                                borderRadius: '6px',
                                                                color: '#1e3a8a'
                                                              }}>
                                                                <strong>🚀 What Separated Level 4 from Level 3:</strong> {q.level3To4Separators}
                                                              </div>
                                                            )}
                                                          </div>
                                                        </div>
                                                      ))}
                                                    </div>
                                                  </div>
                                                )}

                                                {/* Metadata */}
                                                <div className="admin-metadata-section">
                                                  <h6>Metadata</h6>
                                                  <div className="metadata-info">
                                                    <p><strong>ID:</strong> {entry.id}</p>
                                                    <p><strong>Uploaded:</strong> {formatDate(entry.createdAt || entry.uploadedAt)}</p>
                                                    {entry.updatedAt && (
                                                      <p><strong>Last Updated:</strong> {formatDate(entry.updatedAt)}</p>
                                                    )}
                                                  </div>
                                                </div>
                                              </>
                                            );
                                          })()}

                                          <details style={{ marginTop: '16px' }}>
                                            <summary style={{ cursor: 'pointer', color: '#666' }}>View Raw Examiner Report Data</summary>
                                            <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', background: '#f5f5f5', padding: '16px', borderRadius: '4px', marginTop: '8px' }}>
                                              {JSON.stringify(entry, null, 2)}
                                            </pre>
                                          </details>
                                        </>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Query Tab */}
        {activeTab === 'query' && (
          <div className="admin-tab-content">
            <div className="admin-section-header">
              <h2 className="admin-section-header__title">Database Queries</h2>
              <p>Execute database operations and manage system data</p>
            </div>

            {/* Clear Sessions Panel */}
            <div className="admin-query-section">
              <div className="admin-query-header">
                <h3 className="admin-query-title">Clear All Sessions</h3>
                <p className="admin-query-description">Remove all chat session data from the database</p>
              </div>

              <div className="admin-query-content">
                <div className="admin-query-warning">
                  <div className="admin-query-warning-icon">⚠️</div>
                  <div className="admin-query-warning-text">
                    <strong>Warning:</strong> This action will permanently delete all chat sessions and conversation history from the database.
                  </div>
                </div>

                <div className="admin-query-details">
                  <h4 className="admin-query-details-title">This includes:</h4>
                  <ul className="admin-query-list">
                    <li><strong>subjectMarkingResults</strong> collection (Marking results)</li>
                    <li><strong>unifiedSessions</strong> collection (Chat sessions)</li>
                    <li>All conversation messages and AI responses</li>
                    <li>All uploaded images and annotations</li>
                  </ul>
                </div>

                <div className="admin-query-danger">
                  <strong>This action cannot be undone.</strong>
                </div>

                <div className="admin-query-actions">
                  <button
                    className="admin-btn admin-btn--danger"
                    onClick={clearAllSessions}
                    disabled={isClearingSessions}
                  >
                    <Trash2 size={16} />
                    {isClearingSessions ? 'Clearing Sessions...' : 'Clear All Sessions'}
                  </button>
                </div>
              </div>
            </div>


          </div>
        )}

        {/* Subscriptions Tab */}
        {activeTab === 'subscriptions' && (
          <div className="admin-tab-content">
            <div className="admin-section-header">
              <h2 className="admin-section-header__title">Subscription & Credit Management</h2>
              <p>View all subscribers and manage their subscriptions and credits</p>
            </div>

            {/* All Subscriptions List */}
            <div className="admin-subscription-list-section">
              {/* Subscription Metric Cards */}
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: '16px',
                marginBottom: '20px'
              }}>
                <div style={{
                  padding: '16px',
                  borderRadius: '10px',
                  backgroundColor: '#1f2937',
                  border: '1px solid #374151'
                }}>
                  <div style={{ color: '#9ca3af', fontSize: '13px', fontWeight: 500, marginBottom: '6px' }}>
                    Active Subscribers
                  </div>
                  <div style={{ fontSize: '26px', fontWeight: 'bold', color: '#10b981' }}>
                    {subscriptionMetrics.activeCount}
                  </div>
                </div>

                <div style={{
                  padding: '16px',
                  borderRadius: '10px',
                  backgroundColor: '#1f2937',
                  border: '1px solid #374151'
                }}>
                  <div style={{ color: '#9ca3af', fontSize: '13px', fontWeight: 500, marginBottom: '6px' }}>
                    Scheduled Churn / Downgrades
                  </div>
                  <div style={{
                    fontSize: '26px',
                    fontWeight: 'bold',
                    color: subscriptionMetrics.scheduledChurnCount > 0 ? '#f59e0b' : '#9ca3af'
                  }}>
                    {subscriptionMetrics.scheduledChurnCount}
                  </div>
                </div>

                <div style={{
                  padding: '16px',
                  borderRadius: '10px',
                  backgroundColor: '#1f2937',
                  border: '1px solid #374151'
                }}>
                  <div style={{ color: '#9ca3af', fontSize: '13px', fontWeight: 500, marginBottom: '6px' }}>
                    Estimated MRR
                  </div>
                  <div style={{ fontSize: '26px', fontWeight: 'bold', color: '#60a5fa' }}>
                    £{subscriptionMetrics.mrr}
                  </div>
                </div>
              </div>

              <div className="admin-subscription-list-header">
                <div>
                  <h3>Subscriptions ({subscriptionsPagination.total})</h3>
                  <div className="admin-filter-tabs" style={{ marginTop: '8px' }}>
                    <button
                      className={`admin-filter-tab ${subscriptionFilter === 'active' ? 'admin-filter-tab--active' : ''}`}
                      onClick={() => {
                        setSubscriptionFilter('active');
                        setSubscriptionsPage(1); // Reset to page 1 when filter changes
                      }}
                    >
                      Active Only
                    </button>
                    <button
                      className={`admin-filter-tab ${subscriptionFilter === 'scheduled' ? 'admin-filter-tab--active' : ''}`}
                      onClick={() => {
                        setSubscriptionFilter('scheduled');
                        setSubscriptionsPage(1);
                      }}
                    >
                      ⚠️ Scheduled Changes ({subscriptionMetrics.scheduledChurnCount})
                    </button>
                    <button
                      className={`admin-filter-tab ${subscriptionFilter === 'all' ? 'admin-filter-tab--active' : ''}`}
                      onClick={() => {
                        setSubscriptionFilter('all');
                        setSubscriptionsPage(1);
                      }}
                    >
                      All Statuses
                    </button>
                  </div>
                </div>
                <button
                  className="admin-btn admin-btn--primary"
                  onClick={async () => {
                    setLoadingList(true);
                    try {
                      let data;
                      try {
                        const res = await ApiClient.get(`/api/payment/list-subscriptions?page=${subscriptionsPage}&limit=20&status=${subscriptionFilter}`);
                        data = res.data;
                      } catch (err) {
                        const response = await fetch(`http://localhost:5001/api/payment/list-subscriptions?page=${subscriptionsPage}&limit=20&status=${subscriptionFilter}`);
                        if (response.ok) {
                          data = await response.json();
                        }
                      }
                      if (data) {
                        setSubscriptionsList(data.subscriptions);
                        setSubscriptionsPagination(data.pagination);
                        if (data.metrics) {
                          setSubscriptionMetrics(data.metrics);
                        }
                      }
                    } catch (error) {
                      console.error('Error loading subscriptions:', error);
                    } finally {
                      setLoadingList(false);
                    }
                  }}
                  disabled={loadingList}
                >
                  <RefreshCw size={16} />
                  {loadingList ? 'Loading...' : 'Refresh List'}
                </button>
              </div>

              {loadingList ? (
                <div className="admin-empty-state">
                  <p>Loading subscriptions...</p>
                </div>
              ) : subscriptionsList.length > 0 ? (
                <>
                  <div className="admin-subscriptions-table">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th className="admin-table__header">Email</th>
                          <th className="admin-table__header">Plan</th>
                          <th className="admin-table__header">Status</th>
                          <th className="admin-table__header">Amount</th>
                          <th className="admin-table__header">Token Balance</th>
                          <th className="admin-table__header">Period End</th>
                          <th className="admin-table__header">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {subscriptionsList.map((sub) => {
                          const now = Date.now();
                          const periodEndMs = sub.currentPeriodEnd * 1000;
                          const isExpired = periodEndMs < now;
                          const daysLeft = Math.ceil((periodEndMs - now) / (1000 * 60 * 60 * 24));

                          return (
                            <tr key={sub.id} className="admin-table__row">
                              <td className="admin-table__cell">
                                <span style={{ fontWeight: 500 }}>{sub.email}</span>
                              </td>
                              <td className="admin-table__cell" style={{ textTransform: 'capitalize' }}>
                                <span style={{ fontWeight: 600 }}>{sub.planId}</span>
                                {sub.billingCycle && (
                                  <span style={{ color: '#9CA3AF', fontSize: '11px', display: 'block', textTransform: 'lowercase' }}>
                                    {sub.billingCycle}
                                  </span>
                                )}
                              </td>
                              <td className="admin-table__cell">
                                <span className={`status-badge status-badge--${sub.status === 'active' ? 'success' : 'warning'}`}>
                                  {sub.status}
                                </span>
                                {sub.scheduledPlanId && (
                                  <div style={{ marginTop: '4px' }}>
                                    {sub.scheduledPlanId === 'free' ? (
                                      <span
                                        className="status-badge"
                                        style={{
                                          backgroundColor: 'rgba(239, 68, 68, 0.15)',
                                          color: '#F87171',
                                          border: '1px solid rgba(239, 68, 68, 0.3)',
                                          fontSize: '11px',
                                          padding: '2px 6px',
                                          whiteSpace: 'nowrap',
                                          display: 'inline-block'
                                        }}
                                      >
                                        ⚠️ Canceling {sub.scheduleEffectiveDate ? `on ${new Date(sub.scheduleEffectiveDate).toLocaleDateString()}` : 'at period end'}
                                      </span>
                                    ) : (
                                      <span
                                        className="status-badge"
                                        style={{
                                          backgroundColor: 'rgba(245, 158, 11, 0.15)',
                                          color: '#FBBF24',
                                          border: '1px solid rgba(245, 158, 11, 0.3)',
                                          fontSize: '11px',
                                          padding: '2px 6px',
                                          whiteSpace: 'nowrap',
                                          display: 'inline-block'
                                        }}
                                      >
                                        ⬇️ To {sub.scheduledPlanId} {sub.scheduleEffectiveDate ? `on ${new Date(sub.scheduleEffectiveDate).toLocaleDateString()}` : ''}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="admin-table__cell">
                                {(sub.amount / 100).toFixed(2)} {sub.currency?.toUpperCase()}
                              </td>
                              <td className="admin-table__cell">
                                {sub.credits ? (
                                  <span style={{
                                    fontWeight: 600,
                                    color: sub.credits.remainingCredits < 10 ? '#EF4444' : '#10B981'
                                  }}>
                                    {sub.credits.remainingCredits} / {sub.credits.totalCredits}
                                  </span>
                                ) : (
                                  <span style={{ color: '#9CA3AF' }}>—</span>
                                )}
                              </td>
                              <td className="admin-table__cell">
                                <div>{new Date(periodEndMs).toLocaleDateString()}</div>
                                {isExpired && sub.status === 'active' ? (
                                  <span style={{ color: '#EF4444', fontSize: '11px', fontWeight: 600, display: 'block' }}>
                                    ⚠️ Expired
                                  </span>
                                ) : !isExpired ? (
                                  <span style={{ color: '#9CA3AF', fontSize: '11px', display: 'block' }}>
                                    ({daysLeft}d left)
                                  </span>
                                ) : null}
                              </td>
                              <td className="admin-table__cell">
                                <button
                                  className="admin-btn admin-btn--secondary"
                                  style={{ padding: '6px 12px', fontSize: '13px' }}
                                  onClick={() => {
                                    setSearchUserId(sub.email || sub.userId);
                                    // Auto-load this user's data
                                    (async () => {
                                      setLoadingSubscription(true);
                                      try {
                                        const subResponse = await fetch(`http://localhost:5001/api/payment/user-subscription/${encodeURIComponent(sub.userId)}`);
                                        if (subResponse.ok) {
                                          const subData = await subResponse.json();
                                          setUserSubscription(subData.subscription);
                                        }
                                        const creditsResponse = await fetch(`http://localhost:5001/api/credits/${encodeURIComponent(sub.userId)}`);
                                        if (creditsResponse.ok) {
                                          setUserCredits(await creditsResponse.json());
                                        }
                                      } catch (error) {
                                        console.error('Error:', error);
                                      } finally {
                                        setLoadingSubscription(false);
                                      }
                                    })();
                                  }}
                                >
                                  Manage
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Pagination */}
                  <div className="admin-pagination">
                    <button
                      className="admin-btn admin-btn--secondary"
                      onClick={() => {
                        if (subscriptionsPage > 1) {
                          setSubscriptionsPage(subscriptionsPage - 1);
                        }
                      }}
                      disabled={subscriptionsPage === 1}
                    >
                      Previous
                    </button>
                    <span className="admin-pagination-info">
                      Page {subscriptionsPage} of {subscriptionsPagination.totalPages}
                    </span>
                    <button
                      className="admin-btn admin-btn--secondary"
                      onClick={() => {
                        if (subscriptionsPage < subscriptionsPagination.totalPages) {
                          setSubscriptionsPage(subscriptionsPage + 1);
                        }
                      }}
                      disabled={subscriptionsPage >= subscriptionsPagination.totalPages}
                    >
                      Next
                    </button>
                  </div>
                </>
              ) : (
                <div className="admin-empty-state">
                  <p>No subscriptions found. Click "Refresh List" to load subscribers.</p>
                </div>
              )}
            </div>

            {/* User Search */}
            <div className="admin-subscription-search">
              <h3>Search User</h3>
              <div className="admin-search-box">
                <input
                  type="text"
                  placeholder="Enter User ID or Email..."
                  value={searchUserId}
                  onChange={(e) => setSearchUserId(e.target.value)}
                  className="admin-search-input"
                />
                <button
                  className="admin-btn admin-btn--primary"
                  onClick={async () => {
                    if (!searchUserId.trim()) {
                      alert('Please enter a User ID or Email');
                      return;
                    }
                    setLoadingSubscription(true);
                    try {
                      const trimmedSearch = searchUserId.trim();
                      // Fetch subscription
                      const subResponse = await fetch(`http://localhost:5001/api/payment/user-subscription/${encodeURIComponent(trimmedSearch)}`);
                      if (subResponse.ok) {
                        const subData = await subResponse.json();
                        setUserSubscription(subData.subscription);
                      } else {
                        setUserSubscription(null);
                      }

                      // Fetch credits
                      const creditsResponse = await fetch(`http://localhost:5001/api/credits/${encodeURIComponent(trimmedSearch)}`);
                      if (creditsResponse.ok) {
                        const creditsData = await creditsResponse.json();
                        setUserCredits(creditsData);
                      } else {
                        setUserCredits(null);
                      }
                    } catch (error) {
                      console.error('Error fetching user data:', error);
                      alert('Failed to fetch user data');
                    } finally {
                      setLoadingSubscription(false);
                    }
                  }}
                  disabled={loadingSubscription}
                >
                  <Search size={16} />
                  {loadingSubscription ? 'Searching...' : 'Search'}
                </button>
              </div>
            </div>

            {/* Subscription Details */}
            {userSubscription && (
              <div className="admin-subscription-details">
                <h3>Subscription Details</h3>
                <div className="admin-details-grid">
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Email:</span>
                    <span className="admin-detail-value">{userSubscription.email}</span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Plan:</span>
                    <span className="admin-detail-value" style={{ textTransform: 'capitalize' }}>{userSubscription.planId}</span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Status:</span>
                    <span className="admin-detail-value" style={{ textTransform: 'capitalize' }}>{userSubscription.status}</span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Billing Cycle:</span>
                    <span className="admin-detail-value" style={{ textTransform: 'capitalize' }}>{userSubscription.billingCycle}</span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Amount:</span>
                    <span className="admin-detail-value">{(userSubscription.amount / 100).toFixed(2)} {userSubscription.currency.toUpperCase()}</span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Period End:</span>
                    <span className="admin-detail-value">{new Date(userSubscription.currentPeriodEnd * 1000).toLocaleDateString()}</span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Stripe Subscription ID:</span>
                    <span className="admin-detail-value" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <code style={{ fontSize: '12px' }}>{userSubscription.stripeSubscriptionId || 'None'}</code>
                      {userSubscription.stripeSubscriptionId && (
                        <button
                          type="button"
                          style={{ padding: '2px 6px', fontSize: '11px', cursor: 'pointer', background: 'transparent', border: '1px solid #cbd5e1', borderRadius: '4px' }}
                          onClick={() => copyToClipboard(userSubscription.stripeSubscriptionId, 'Stripe Subscription ID')}
                          title="Copy Stripe Subscription ID"
                        >
                          📋
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="admin-detail-item">
                    <span className="admin-detail-label">Stripe Customer ID:</span>
                    <span className="admin-detail-value" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <code style={{ fontSize: '12px' }}>{userSubscription.stripeCustomerId || 'None'}</code>
                      {userSubscription.stripeCustomerId && (
                        <button
                          type="button"
                          style={{ padding: '2px 6px', fontSize: '11px', cursor: 'pointer', background: 'transparent', border: '1px solid #cbd5e1', borderRadius: '4px' }}
                          onClick={() => copyToClipboard(userSubscription.stripeCustomerId, 'Stripe Customer ID')}
                          title="Copy Stripe Customer ID"
                        >
                          📋
                        </button>
                      )}
                    </span>
                  </div>
                  {userSubscription.scheduledPlanId && (
                    <div className="admin-detail-item" style={{ gridColumn: '1 / -1' }}>
                      <span className="admin-detail-label">Scheduled Change:</span>
                      <span className="admin-detail-value" style={{ color: '#f59e0b', fontWeight: 600 }}>
                        ⚠️ Downgrade to {userSubscription.scheduledPlanId} on {new Date(userSubscription.scheduleEffectiveDate).toLocaleDateString()}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Credit Management */}
            {userCredits && (() => {
              const targetUserId = userCredits?.userId || userSubscription?.userId || searchUserId.trim();
              return (
              <div className="admin-credits-management">
                <h3>Credit Management</h3>
                <div className="admin-credits-display">
                  <div className="admin-credit-stat">
                    <span className="admin-credit-label">Total Credits:</span>
                    <span className="admin-credit-value">{userCredits.totalCredits}</span>
                  </div>
                  <div className="admin-credit-stat">
                    <span className="admin-credit-label">Used Credits:</span>
                    <span className="admin-credit-value">{userCredits.usedCredits}</span>
                  </div>
                  <div className="admin-credit-stat">
                    <span className="admin-credit-label">Remaining Credits:</span>
                    <span className="admin-credit-value" style={{ color: userCredits.remainingCredits < 10 ? '#EF4444' : '#10B981', fontWeight: 600 }}>
                      {userCredits.remainingCredits}
                    </span>
                  </div>
                </div>

                <div className="admin-credit-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  <button
                    type="button"
                    className="admin-btn admin-btn--secondary"
                    style={{ background: '#2563eb', color: '#fff', border: 'none', display: 'flex', alignItems: 'center', gap: '6px' }}
                    onClick={() => handleVerifyStripeSync(targetUserId)}
                    disabled={syncingStripe}
                  >
                    🔄 {syncingStripe ? 'Syncing with Stripe...' : 'Verify & Sync with Stripe'}
                  </button>
                  <button
                    className="admin-btn admin-btn--danger"
                    onClick={async () => {
                      if (!targetUserId) {
                        alert('Missing user ID');
                        return;
                      }
                      if (!window.confirm('⚠️ WARNING: This is a HARD RESET.\n\nThis will:\n1. Cancel any active Stripe subscription/schedule\n2. Set plan to Free\n3. WIPE all credits to 10\n\nAre you sure completely reset this user?')) return;
                      try {
                        await ApiClient.post(`/api/admin/credits/${encodeURIComponent(targetUserId)}/reset`);
                        alert('User has been HARD RESET successfully.');
                        // Refetch credits
                        const creditsRes = await ApiClient.get(`/api/credits/${encodeURIComponent(targetUserId)}`);
                        setUserCredits(creditsRes.data);
                        // Also refetch subscription if looking at it
                        const subRes = await ApiClient.get(`/api/payment/user-subscription/${encodeURIComponent(targetUserId)}`);
                        setUserSubscription(subRes.data?.subscription || null);
                      } catch (error) {
                        console.error('Error resetting user:', error);
                        const message = error.response?.data?.details || error.response?.data?.error || 'Failed to reset user';
                        alert(message);
                      }
                    }}
                  >
                    Hard Reset User (Free + 10 Credits)
                  </button>

                  <div className="admin-adjust-credits">
                    <input
                      type="number"
                      step="any"
                      placeholder="Adjustment amount (+/-)"
                      value={adjustmentAmount}
                      onChange={(e) => setAdjustmentAmount(e.target.value)}
                      className="admin-adjust-input"
                    />
                    <button
                      className="admin-btn admin-btn--primary"
                      onClick={async () => {
                        if (!targetUserId) {
                          alert('Missing user ID');
                          return;
                        }
                        const amount = parseFloat(adjustmentAmount);
                        if (!Number.isFinite(amount) || amount === 0) {
                          alert('Please enter a valid non-zero adjustment amount');
                          return;
                        }
                        try {
                          const { data } = await ApiClient.post(
                            `/api/admin/credits/${encodeURIComponent(targetUserId)}/adjust`,
                            { adjustment: amount }
                          );
                          alert(`Credits adjusted by ${amount}!`);
                          setAdjustmentAmount('');

                          let updatedCredits = data?.credits;
                          if (!updatedCredits) {
                            const creditsRes = await ApiClient.get(`/api/credits/${encodeURIComponent(targetUserId)}`);
                            updatedCredits = creditsRes.data;
                          }
                          if (updatedCredits) {
                            setUserCredits(updatedCredits);
                            setSubscriptionsList((prev) =>
                              prev.map((sub) =>
                                sub.userId === targetUserId
                                  ? {
                                      ...sub,
                                      credits: {
                                        ...(sub.credits || {}),
                                        remainingCredits: updatedCredits.remainingCredits,
                                        totalCredits: updatedCredits.totalCredits,
                                        resetDate: updatedCredits.resetDate,
                                      },
                                    }
                                  : sub
                              )
                            );
                          }
                        } catch (error) {
                          console.error('Error adjusting credits:', error);
                          const message = error.response?.data?.details || error.response?.data?.error || 'Failed to adjust credits';
                          alert(message);
                        }
                      }}
                      disabled={!adjustmentAmount}
                    >
                      Adjust Credits
                    </button>
                  </div>
                </div>
              </div>
              );
            })()}

            {!userSubscription && !userCredits && !loadingSubscription && (
              <div className="admin-empty-state">
                <p>Search for a user to view and manage their subscription and credits</p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Floating Toast for Admin Re-mark Completion (visible even if modal was closed) */}
      {adminRemarkToast && (
        <div
          style={{
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            zIndex: 10000,
            maxWidth: '420px',
            background: '#1e293b',
            color: '#f8fafc',
            border: `1px solid ${adminRemarkToast.type === 'success' ? 'rgba(16, 185, 129, 0.6)' : 'rgba(239, 68, 68, 0.6)'}`,
            borderRadius: '10px',
            padding: '12px 14px',
            boxShadow: '0 12px 28px rgba(0,0,0,0.45)',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
            <strong style={{ fontSize: '13px', color: adminRemarkToast.type === 'success' ? '#34d399' : '#fca5a5' }}>
              {adminRemarkToast.type === 'success' ? '✓ Re-mark Complete' : '⚠️ Re-mark Failed'}
            </strong>
            <button
              type="button"
              onClick={() => setAdminRemarkToast(null)}
              style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '14px' }}
            >
              ✕
            </button>
          </div>
          <div style={{ fontSize: '12px', color: '#e2e8f0' }}>{adminRemarkToast.title}</div>
          <div style={{ fontSize: '12px', color: '#94a3b8' }}>{adminRemarkToast.text}</div>
          {adminRemarkToast.type === 'success' && (
            <a
              href={`/app/${encodeURIComponent(adminRemarkToast.sessionId)}`}
              style={{ fontSize: '12px', color: '#60a5fa', fontWeight: 600, textDecoration: 'none', marginTop: '2px' }}
            >
              Open Marked Chat
            </a>
          )}
        </div>
      )}

      {/* User Chat Sessions Recovery & Email Modal */}
      {selectedSessionsUser && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.65)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999,
            padding: '20px'
          }}
          onClick={() => setSelectedSessionsUser(null)}
        >
          <div
            style={{
              backgroundColor: '#1e293b',
              color: '#f8fafc',
              borderRadius: '12px',
              border: '1px solid #334155',
              width: '100%',
              maxWidth: '920px',
              maxHeight: '85vh',
              display: 'flex',
              flexDirection: 'column',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5)',
              overflow: 'hidden'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: '16px 20px',
                borderBottom: '1px solid #334155',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 600 }}>User Chat Sessions (Recovery & Email)</h3>
                <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                  {selectedSessionsUser.email} (UID: <code>{selectedSessionsUser.userId}</code>)
                </span>
              </div>
              <button
                type="button"
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#94a3b8',
                  cursor: 'pointer',
                  fontSize: '20px',
                  padding: '4px 8px'
                }}
                onClick={() => setSelectedSessionsUser(null)}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: '16px 20px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {sessionActionFeedback.__modal__ && (
                <div style={{ padding: '10px 12px', borderRadius: '8px', background: 'rgba(239, 68, 68, 0.15)', border: '1px solid rgba(239, 68, 68, 0.4)', color: '#fca5a5', fontSize: '13px' }}>
                  ⚠️ {sessionActionFeedback.__modal__.text}
                </div>
              )}

              {loadingUserSessions ? (
                <div style={{ textAlign: 'center', padding: '32px', color: '#94a3b8' }}>Loading sessions...</div>
              ) : userSessionsList.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '32px', color: '#94a3b8' }}>No chat sessions found.</div>
              ) : (
                userSessionsList.map((s) => {
                  const busyAction = sessionActionLoading[s.id];
                  const feedback = sessionActionFeedback[s.id];
                  return (
                    <div
                      key={s.id}
                      style={{
                        background: '#0f172a',
                        border: '1px solid #334155',
                        borderRadius: '10px',
                        padding: '14px 16px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px'
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontWeight: 600, fontSize: '14px', color: '#f8fafc', marginBottom: '4px' }}>
                            {s.title}
                          </div>
                          <div style={{ fontSize: '12px', color: '#94a3b8', display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }}>
                            <code>{s.id}</code>
                            <span>·</span>
                            <span>{formatDate(s.updatedAt)}</span>
                            <span>·</span>
                            <span>{s.messageCount} msgs</span>
                            {s.retryCount > 0 && (
                              <span style={{ background: 'rgba(239, 68, 68, 0.2)', color: '#fca5a5', padding: '1px 6px', borderRadius: '4px', fontWeight: 600 }}>
                                {s.retryCount} retries
                              </span>
                            )}
                            {s.scoreSummary ? (
                              <span style={{ background: 'rgba(16, 185, 129, 0.18)', color: '#34d399', padding: '1px 6px', borderRadius: '4px', fontWeight: 600 }}>
                                ✓ {s.scoreSummary}
                              </span>
                            ) : s.requiresMarkingScheme ? (
                              <span style={{ background: 'rgba(245, 158, 11, 0.18)', color: '#fbbf24', padding: '1px 6px', borderRadius: '4px', fontWeight: 600 }}>
                                Mark Scheme Required
                              </span>
                            ) : (
                              <span style={{ color: '#64748b' }}>Unmarked</span>
                            )}
                            {s.lastCompletionEmailSentAt && (
                              <span style={{ background: 'rgba(59, 130, 246, 0.18)', color: '#93c5fd', padding: '1px 6px', borderRadius: '4px' }}>
                                📧 Emailed {formatDate(s.lastCompletionEmailSentAt)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <a
                            href={`/app/${encodeURIComponent(s.id)}`}
                            style={{
                              padding: '6px 10px',
                              borderRadius: '6px',
                              border: '1px solid #475569',
                              color: '#e2e8f0',
                              textDecoration: 'none',
                              fontSize: '12px',
                              fontWeight: 500
                            }}
                          >
                            Open Chat
                          </a>

                          <button
                            type="button"
                            disabled={Boolean(busyAction) || !s.hasRecoverableFiles}
                            title={s.hasRecoverableFiles ? 'Clean up duplicate retries and run General Marking Scheme marking into this session (0 credits)' : 'No original uploaded file URL found in this session'}
                            onClick={() => handleAdminRemarkSession(s)}
                            style={{
                              padding: '6px 11px',
                              borderRadius: '6px',
                              border: '1px solid rgba(245, 158, 11, 0.5)',
                              background: 'rgba(245, 158, 11, 0.16)',
                              color: '#fde68a',
                              fontSize: '12px',
                              fontWeight: 600,
                              cursor: Boolean(busyAction) || !s.hasRecoverableFiles ? 'not-allowed' : 'pointer',
                              opacity: Boolean(busyAction) || !s.hasRecoverableFiles ? 0.5 : 1
                            }}
                          >
                            {busyAction === 'remark' ? '⏳ Re-marking...' : '🔄 Re-mark & Clean Up'}
                          </button>

                          <button
                            type="button"
                            disabled={Boolean(busyAction)}
                            title="Compose and send marked-result recovery email to the session owner"
                            onClick={() => handleOpenEmailComposer(s)}
                            style={{
                              padding: '6px 11px',
                              borderRadius: '6px',
                              border: '1px solid rgba(59, 130, 246, 0.55)',
                              background: 'rgba(59, 130, 246, 0.2)',
                              color: '#bfdbfe',
                              fontSize: '12px',
                              fontWeight: 600,
                              cursor: Boolean(busyAction) ? 'not-allowed' : 'pointer',
                              opacity: Boolean(busyAction) ? 0.5 : 1
                            }}
                          >
                            {busyAction === 'email' ? '⏳ Sending...' : '📧 Send Result Email'}
                          </button>
                        </div>
                      </div>

                      {emailComposerSessionId === s.id && (
                        <div
                          style={{
                            background: '#1e293b',
                            border: '1px solid rgba(59, 130, 246, 0.45)',
                            borderRadius: '8px',
                            padding: '10px 12px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px'
                          }}
                        >
                          <div style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>
                            Recovery note included in email to <code>{selectedSessionsUser?.email || s.userId}</code> (editable, leave blank to omit):
                          </div>
                          <textarea
                            rows={3}
                            value={emailDraftNote}
                            onChange={(e) => setEmailDraftNote(e.target.value)}
                            style={{
                              width: '100%',
                              boxSizing: 'border-box',
                              borderRadius: '6px',
                              border: '1px solid #475569',
                              background: '#0f172a',
                              color: '#f8fafc',
                              fontSize: '12px',
                              padding: '8px',
                              resize: 'vertical'
                            }}
                          />
                          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              onClick={() => setEmailComposerSessionId(null)}
                              style={{
                                padding: '5px 10px',
                                borderRadius: '6px',
                                border: '1px solid #475569',
                                background: 'transparent',
                                color: '#cbd5e1',
                                fontSize: '12px',
                                cursor: 'pointer'
                              }}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(busyAction)}
                              onClick={() => handleAdminSendCompletionEmail(s, emailDraftNote)}
                              style={{
                                padding: '5px 12px',
                                borderRadius: '6px',
                                border: '1px solid rgba(59, 130, 246, 0.7)',
                                background: '#2563eb',
                                color: '#ffffff',
                                fontSize: '12px',
                                fontWeight: 600,
                                cursor: Boolean(busyAction) ? 'not-allowed' : 'pointer'
                              }}
                            >
                              {busyAction === 'email' ? '⏳ Sending...' : 'Confirm & Send Email'}
                            </button>
                          </div>
                        </div>
                      )}

                      {feedback && (
                        <div
                          style={{
                            fontSize: '12px',
                            padding: '6px 10px',
                            borderRadius: '6px',
                            background: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                            color: feedback.type === 'success' ? '#6ee7b7' : '#fca5a5',
                            border: `1px solid ${feedback.type === 'success' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`
                          }}
                        >
                          {feedback.text}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* User Billing & Paywall Audit Trail Modal */}
      {selectedAuditUser && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.65)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999,
            padding: '20px'
          }}
          onClick={() => setSelectedAuditUser(null)}
        >
          <div
            style={{
              backgroundColor: '#1e293b',
              color: '#f8fafc',
              borderRadius: '12px',
              border: '1px solid #334155',
              width: '100%',
              maxWidth: '850px',
              maxHeight: '85vh',
              display: 'flex',
              flexDirection: 'column',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5)',
              overflow: 'hidden'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div
              style={{
                padding: '16px 20px',
                borderBottom: '1px solid #334155',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 600 }}>User Billing & Paywall Audit Trail</h3>
                <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                  {selectedAuditUser.email} (UID: <code>{selectedAuditUser.userId}</code>)
                </span>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  className="admin-btn admin-btn--primary"
                  style={{ fontSize: '12px', padding: '6px 12px' }}
                  onClick={() => handleManageUserSubscription(selectedAuditUser.userId)}
                >
                  Manage User Subscription
                </button>
                <button
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer',
                    fontSize: '20px',
                    padding: '4px 8px'
                  }}
                  onClick={() => setSelectedAuditUser(null)}
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Modal Summary Pill Bar */}
            <div
              style={{
                padding: '12px 20px',
                backgroundColor: '#0f172a',
                borderBottom: '1px solid #334155',
                display: 'flex',
                gap: '16px',
                flexWrap: 'wrap',
                fontSize: '12px'
              }}
            >
              <div><strong>Paywall Hits:</strong> {selectedAuditUser.paywallHits || 0}</div>
              <div><strong>Checkout Stage:</strong> {selectedAuditUser.checkoutStage}</div>
              <div><strong>Exit Survey Reason:</strong> {selectedAuditUser.churnReason || 'None'}</div>
              <div><strong>Total Events:</strong> {selectedAuditUser.billingAuditLog?.length || 0}</div>
            </div>

            {/* Timeline / Events Table */}
            <div style={{ padding: '16px 20px', overflowY: 'auto', flex: 1 }}>
              {selectedAuditUser.billingAuditLog && selectedAuditUser.billingAuditLog.length > 0 ? (
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid #334155', textAlign: 'left', color: '#94a3b8' }}>
                      <th style={{ padding: '8px', width: '160px' }}>Timestamp</th>
                      <th style={{ padding: '8px', width: '180px' }}>Event Type</th>
                      <th style={{ padding: '8px' }}>Source / Metadata Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedAuditUser.billingAuditLog.map((log, idx) => {
                      let badgeStyle = {
                        backgroundColor: 'rgba(148, 163, 184, 0.15)',
                        color: '#94a3b8',
                        border: '1px solid rgba(148, 163, 184, 0.3)'
                      };
                      if (log.eventType === 'paywall_viewed') {
                        badgeStyle = {
                          backgroundColor: 'rgba(239, 68, 68, 0.15)',
                          color: '#f87171',
                          border: '1px solid rgba(239, 68, 68, 0.3)'
                        };
                      } else if (log.eventType === 'pricing_page_viewed') {
                        badgeStyle = {
                          backgroundColor: 'rgba(59, 130, 246, 0.15)',
                          color: '#60a5fa',
                          border: '1px solid rgba(59, 130, 246, 0.3)'
                        };
                      } else if (log.eventType === 'checkout_session_created' || log.eventType === 'checkout_initiated') {
                        badgeStyle = {
                          backgroundColor: 'rgba(168, 85, 247, 0.15)',
                          color: '#c084fc',
                          border: '1px solid rgba(168, 85, 247, 0.3)'
                        };
                      } else if (log.eventType === 'checkout_canceled' || log.eventType === 'checkout_expired') {
                        badgeStyle = {
                          backgroundColor: 'rgba(245, 158, 11, 0.15)',
                          color: '#fbbf24',
                          border: '1px solid rgba(245, 158, 11, 0.3)'
                        };
                      } else if (log.eventType === 'payment_succeeded') {
                        badgeStyle = {
                          backgroundColor: 'rgba(16, 185, 129, 0.15)',
                          color: '#34d399',
                          border: '1px solid rgba(16, 185, 129, 0.3)'
                        };
                      } else if (log.eventType === 'payment_or_system_error') {
                        badgeStyle = {
                          backgroundColor: 'rgba(220, 38, 38, 0.25)',
                          color: '#fca5a5',
                          border: '1px solid #ef4444',
                          fontWeight: 700
                        };
                      }

                      return (
                        <tr key={log.id || idx} style={{ borderBottom: '1px solid #334155' }}>
                          <td style={{ padding: '8px', whiteSpace: 'nowrap', color: '#94a3b8' }}>
                            {new Date(log.timestamp).toLocaleString('en-GB')}
                          </td>
                          <td style={{ padding: '8px' }}>
                            <span
                              style={{
                                padding: '2px 8px',
                                borderRadius: '4px',
                                fontWeight: 600,
                                fontSize: '11px',
                                display: 'inline-block',
                                ...badgeStyle
                              }}
                            >
                              {log.eventType}
                            </span>
                          </td>
                          <td style={{ padding: '8px', wordBreak: 'break-word' }}>
                            {log.metadata?.errorMessage && (
                              <div style={{ color: '#F87171', fontWeight: 600, marginBottom: '2px' }}>
                                Error: {log.metadata.errorMessage}
                              </div>
                            )}
                            <div style={{ color: '#cbd5e1', fontSize: '11px', fontFamily: 'monospace' }}>
                              {Object.entries(log.metadata || {})
                                .filter(([k]) => k !== 'errorMessage')
                                .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
                                .join(' | ') || (log.metadata?.errorMessage ? '' : 'No additional metadata')}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <div style={{ textAlign: 'center', padding: '32px', color: '#94a3b8' }}>
                  No billing audit records found for this user.
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div
              style={{
                padding: '12px 20px',
                borderTop: '1px solid #334155',
                display: 'flex',
                justifyContent: 'flex-end'
              }}
            >
              <button
                className="admin-btn"
                style={{ padding: '6px 16px', background: '#334155', color: '#fff' }}
                onClick={() => setSelectedAuditUser(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminPage;

