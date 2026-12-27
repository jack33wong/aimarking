/**
 * UnifiedChatInput Component (TypeScript)
 * This component now correctly manages its own state and is fully typed.
 */
import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import imageCompression from 'browser-image-compression';
import { Plus, Brain, X, Check, Sparkles, Smartphone, UploadCloud, BookOpen, Library, Paperclip, FileText, AlertTriangle, AlertCircle, Lightbulb, Pencil, ChevronDown } from 'lucide-react';
import { useNavigate, useLocation } from 'react-router-dom';
import LandingPageUploadWidget from '../common/LandingPageUploadWidget';
import MobileUploadModal from '../upload/MobileUploadModal';
import ImageModeModal from '../common/ImageModeModal';
import { ModelSelector, SendButton } from '../focused';
import { useAuth } from '../../contexts/AuthContext';
import { useMarkingPage } from '../../contexts/MarkingPageContext';
import { useModels } from '../../contexts/ModelContext';
import { useSubscription } from '../../hooks/useSubscription';
import ApiClient from '../../services/apiClient';
import ConfigService from '../../services/configService';
import ConfirmationModal from '../common/ConfirmationModal';
import { mobileUploadService } from '../../services/MobileUploadService';
import { FileHandoff } from './FileHandoff';
import { useTelemetry } from '../../hooks/useTelemetry';
import { trackFunnelEvent, getLatestPreInspectSessionId, setLatestPreInspectSessionId } from '../../utils/funnelTracker';
import { getLandingExamContext, clearLandingExamContext } from '../../utils/landingContext';
import { FILE_CONSTRAINTS, validateSupportedUploadFiles, resizeImageToJpegViaCanvas } from '../../utils/fileUtils';
import {
  preInspectUploadedFiles,
  recomputePreInspectFromSummaries,
  setPendingPreInspectContext,
  type PreInspectFileSummary,
  type PreInspectMatchedPaper,
  type PreInspectResult,
  type PreInspectSuggestionAction,
} from '../../services/preInspectService';
import './UnifiedChatInput.css';

// Define the type for the props this component receives
interface UnifiedChatInputProps {
  mode: 'first-time' | 'follow-up';
  selectedModel: string;
  isProcessing: boolean;
  onModelChange: (model: string) => void;
  onAnalyzeImage: (file: File, text: string) => Promise<boolean> | any;
  onFollowUpImage: (file: File, text: string) => Promise<boolean> | any;
  onSendMessage: (text: string) => Promise<boolean> | any;
  // New props for multi-image support
  onAnalyzeMultiImage?: (files: File[], text: string) => Promise<boolean> | any;
  onFollowUpMultiImage?: (files: File[], text: string) => Promise<boolean> | any;
  currentSession?: any; // Session data to check if model selection should be disabled
  contextQuestionId?: string | null;
  setContextQuestionId?: (id: string | null) => void;
  isNegative?: boolean;
  isFollowUp?: boolean;
}

const UnifiedChatInput: React.FC<UnifiedChatInputProps> = ({
  mode,
  selectedModel,
  isProcessing,
  onModelChange,
  onAnalyzeImage,
  onFollowUpImage,
  onSendMessage,
  onAnalyzeMultiImage,
  onFollowUpMultiImage,
  currentSession,
  contextQuestionId,
  setContextQuestionId,
  isNegative = false,
  isFollowUp = false,
}) => {
  const {
    onGenerateModelAnswer,
    isModelAnswerMode: contextIsModelAnswerMode,
    setIsModelAnswerMode,
    isMarkingSchemeMode: contextIsMarkingSchemeMode,
    setIsMarkingSchemeMode,
    onExplainMarkingScheme,
    initialInput,
    setInitialInput,
    showModelAnswerConfirmation,
    setShowModelAnswerConfirmation,
    pendingModelAnswerPaper,
    setPendingModelAnswerPaper,
    pendingConfirmationMode,
    setPendingConfirmationMode,
    graceFollowUpStatus,
    creditsLoading = false,
    refreshCredits,
    setShowCreditsModal,
  } = useMarkingPage();

  // [FIX] Priority: Context State (User Toggles) should determine active mode.
  // We initialize these from the session's usageMode when the session changes.
  const isModelAnswerMode = contextIsModelAnswerMode;
  const isMarkingSchemeMode = contextIsMarkingSchemeMode;

  const location = useLocation();
  const navigate = useNavigate();
  const { logEvent } = useTelemetry();

  const handleNegativeCreditsRedirect = useCallback((source: string) => {
    logEvent('telemetry_events', {
      eventType: 'paywall_viewed',
      metadata: { source, isNegative: true }
    });
    navigate('/pricing', { state: { fromApp: true, source } });
  }, [logEvent, navigate]);
  const { user } = useAuth();
  const { checkPermission } = useSubscription();
  const { defaultModel } = useModels();
  const [canSelectModel, setCanSelectModel] = useState<boolean>(true); // Initialize with true, we'll check permission later
  const [chatInput, setChatInput] = useState<string>('');
  const [selectedPaper, setSelectedPaper] = useState<string | null>(null);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [selectedQualification, setSelectedQualification] = useState<string | null>(null);
  const [selectedBoard, setSelectedBoard] = useState<string | null>(null);
  const [selectedSubject, setSelectedSubject] = useState<string | null>(null);

  const isEnglishPaper = useCallback((paperStr: string) => {
    return /\b(8700|8702|1EN0|1ET0|J351|J352|C700|C720)\b|english/i.test(paperStr);
  }, []);

  const lastModeRef = useRef(mode);

  // [FIX] Reset context modes when entering fresh first-time mode (unless confirmation/redirect pending)
  useEffect(() => {
    if (mode === 'first-time' && lastModeRef.current !== 'first-time') {
      if (!showModelAnswerConfirmation && !pendingModelAnswerPaper) {
        setIsModelAnswerMode(false);
        setIsMarkingSchemeMode(false);
      }
    }
    lastModeRef.current = mode;
  }, [mode, setIsModelAnswerMode, setIsMarkingSchemeMode, showModelAnswerConfirmation, pendingModelAnswerPaper]);

  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageFiles, setImageFiles] = useState<File[]>([]);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [isExpanded, setIsExpanded] = useState<boolean>(false);
  const [isMultiImage, setIsMultiImage] = useState<boolean>(false);
  const [fileSizeWarning, setFileSizeWarning] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragCounterRef = useRef<number>(0);

  // On-attach Pre-Inspect State (fast 1-3 page preview for instant UX guidance + backend geometry reuse)
  const [preInspectResult, setPreInspectResult] = useState<PreInspectResult | null>(null);
  const [isPreInspecting, setIsPreInspecting] = useState<boolean>(false);
  const [preInspectTimedOut, setPreInspectTimedOut] = useState<boolean>(false);
  const [preInspectDismissed, setPreInspectDismissed] = useState<boolean>(false);
  const [userConfirmedPaper, setUserConfirmedPaper] = useState<PreInspectMatchedPaper | null>(null);
  const [preInspectRejected, setPreInspectRejected] = useState<boolean>(false);
  const [fileRolesByKey, setFileRolesByKey] = useState<Record<string, 'student_work' | 'mark_scheme' | 'question_paper'>>({});
  const [hasUserEditedFileRoles, setHasUserEditedFileRoles] = useState(false);
  const manualFileRoleKeysRef = useRef<Set<string>>(new Set());
  const [attachingProgress, setAttachingProgress] = useState<{ completed: number; total: number } | null>(null);
  const createdObjectUrlsRef = useRef<Set<string>>(new Set());

  const revokeObjectUrlIfOwned = useCallback((url?: string | null) => {
    if (!url || !createdObjectUrlsRef.current.has(url)) return;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    createdObjectUrlsRef.current.delete(url);
  }, []);

  const revokeAllCreatedObjectUrls = useCallback(() => {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      createdObjectUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      });
    }
    createdObjectUrlsRef.current.clear();
  }, []);

  const createPreviewUrlForFile = useCallback((file: File): Promise<string> => {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(file);
      createdObjectUrlsRef.current.add(url);
      return Promise.resolve(url);
    }
    return new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(typeof reader.result === 'string' ? reader.result : '');
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
  }, []);

  useEffect(() => {
    return () => {
      revokeAllCreatedObjectUrls();
    };
  }, [revokeAllCreatedObjectUrls]);
  const [isPaperPickerOpen, setIsPaperPickerOpen] = useState<boolean>(false);
  const [paperPickerQuery, setPaperPickerQuery] = useState<string>('');
  const paperPickerInputRef = useRef<HTMLInputElement>(null);
  const preInspectAbortRef = useRef<AbortController | null>(null);
  /** Per-file cached pre-inspect summaries keyed by `${name}:${size}:${lastModified}` so removing a file never re-inspects remaining files */
  const inspectedFileMapRef = useRef<Map<string, PreInspectFileSummary>>(new Map());
  const lastPreInspectTokenRef = useRef<string>('');

  const [showUpgradeModal, setShowUpgradeModal] = useState<boolean>(false);
  const [isMobileUploadOpen, setIsMobileUploadOpen] = useState<boolean>(false);
  const [mobileSessionId, setMobileSessionId] = useState<string>('');


  const [showImageMode, setShowImageMode] = useState<boolean>(false);
  const [activeImageIndex, setActiveImageIndex] = useState<number>(0);
  const [showAllUnfilteredPapers, setShowAllUnfilteredPapers] = useState<boolean>(false);
  const [paperActionError, setPaperActionError] = useState<string | null>(null);


  // Metadata & Autocomplete State
  interface LocalExamMetadata {
    boards: string[];
    qualifications: string[];
    tiers: string[];
    papers: string[];
    codes: string[];
    subjects?: string[];
    boardSubjects?: Record<string, string[]>;
    qualificationBoards?: Record<string, string[]>;
    qualificationBoardSubjects?: Record<string, Record<string, string[]>>;
    paperSubjects?: Record<string, string>;
    paperMeta?: Record<string, {
      qualification: string;
      board: string;
      subject: string;
      code: string;
      series: string;
      tier: string;
      hasFullPaper?: boolean;
      hasMarkScheme?: boolean;
      paperDocId?: string;
      schemeDocId?: string;
    }>;
  }
  const [metadata, setMetadata] = useState<LocalExamMetadata>({
    boards: [],
    qualifications: [],
    tiers: [],
    papers: [],
    codes: [],
    subjects: [],
    boardSubjects: {},
    qualificationBoards: {},
    qualificationBoardSubjects: {},
    paperSubjects: {},
    paperMeta: {},
  });

  const getMissingFullPaperError = useCallback((action: 'model_answer' | 'marking_scheme', paper: string | null): string | null => {
    if (!paper) return null;
    const pm = metadata.paperMeta?.[paper];
    if (pm?.hasFullPaper === false) {
      if (action === 'model_answer') {
        return "We have the official mark scheme for this paper, but the full question paper isn't in our library yet. Upload the plain full exam paper (PDF or photos) to generate model answers right away — we'll also add it to our library for next time.";
      }
      return "We have the official mark scheme for this paper, but the full question paper isn't in our library yet. Upload the plain full exam paper (PDF or photos) to explain the marking scheme right away — we'll also add it to our library for next time.";
    }
    return null;
  }, [metadata.paperMeta]);

  const normalizeSubjectName = useCallback((raw: string) => {
    const trimmed = raw.trim().replace(/\s+/g, ' ');
    if (!trimmed) return '';
    if (/^maths?$/i.test(trimmed)) return 'Mathematics';
    return trimmed
      .toLowerCase()
      .replace(/(^|[\s:\-\/(])([a-z])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`);
  }, []);

  const getPaperQualification = useCallback((paperStr: string) => {
    const metaQual = metadata.paperMeta?.[paperStr]?.qualification;
    if (metaQual) return metaQual;
    const knownQuals = [
      'International AS', 'A-Level', 'AS-Level', 'IGCSE', 'IAL',
      'O Level', 'National 5', 'Level 3', 'GCSE', 'IB', 'AP'
    ];
    for (const q of knownQuals) {
      if (paperStr.startsWith(`${q} `)) return q;
    }
    return 'GCSE';
  }, [metadata.paperMeta]);

  const getPaperBoard = useCallback((paperStr: string) => {
    const metaBoard = metadata.paperMeta?.[paperStr]?.board;
    if (metaBoard) return metaBoard;
    const firstPart = paperStr.split(' - ')[0] || '';
    const qual = getPaperQualification(paperStr);
    return firstPart.startsWith(`${qual} `) ? firstPart.slice(qual.length + 1).trim() : firstPart.trim();
  }, [metadata.paperMeta, getPaperQualification]);

  const getPaperSubject = useCallback((paperStr: string) => {
    const metaSubject = metadata.paperMeta?.[paperStr]?.subject;
    if (metaSubject) return normalizeSubjectName(metaSubject);
    const dbSubject = metadata.paperSubjects?.[paperStr];
    if (dbSubject) return normalizeSubjectName(dbSubject);
    return isEnglishPaper(paperStr) ? 'English Language' : 'Mathematics';
  }, [metadata.paperMeta, metadata.paperSubjects, isEnglishPaper, normalizeSubjectName]);

  const formatPaperDisplayLabel = useCallback((paperStr: string) => {
    const pm = metadata.paperMeta?.[paperStr];
    if (pm) {
      const subjectLabel = normalizeSubjectName(pm.subject || getPaperSubject(paperStr));
      const detailParts = [pm.board, pm.code, pm.series].filter(Boolean).join(' - ');
      const tierSuffix = pm.tier ? `, ${pm.tier}` : '';
      return `${pm.qualification} ${subjectLabel} · ${detailParts}${tierSuffix}`;
    }
    if (/math|english/i.test(paperStr)) return paperStr;
    const subjectLabel = getPaperSubject(paperStr);
    const qual = getPaperQualification(paperStr);
    if (paperStr.startsWith(`${qual} `)) {
      return `${qual} ${subjectLabel} · ${paperStr.slice(qual.length + 1)}`;
    }
    return `${subjectLabel} · ${paperStr}`;
  }, [metadata.paperMeta, normalizeSubjectName, getPaperSubject, getPaperQualification]);

  const parsePaperCardMeta = useCallback((paperStr: string) => {
    const pm = metadata.paperMeta?.[paperStr];
    if (pm) {
      const subjectLabel = normalizeSubjectName(pm.subject || getPaperSubject(paperStr));
      const board = (pm.board || '').trim();
      const code = (pm.code || '').trim();
      const title = `${board} ${code}`.trim();
      const subjectLine = `${pm.qualification} ${subjectLabel}`.trim();
      const seriesLine = [pm.series, pm.tier].filter(Boolean).join(' · ');
      const seriesWithTier = pm.tier ? `${pm.series}, ${pm.tier}` : pm.series;
      const subtitle = seriesWithTier ? `${subjectLine} · ${seriesWithTier}` : subjectLine;
      return { title, subtitle, board, code, subjectLine, seriesLine };
    }

    const subjectLabel = getPaperSubject(paperStr);
    const parts = paperStr.split(' - ').map((s) => s.trim());

    if (parts.length >= 2) {
      const qual = getPaperQualification(paperStr);
      let board = parts[0];
      if (board.startsWith(`${qual} `)) {
        board = board.slice(qual.length + 1).trim();
      }
      const code = parts[1];
      const series = parts.slice(2).join(' - ');
      const title = `${board} ${code}`.trim();
      const subjectLine = qual ? `${qual} ${subjectLabel}` : subjectLabel;
      const seriesLine = series.replace(/,\s*/g, ' · ');
      const subtitle = series ? `${subjectLine} · ${series}` : subjectLine;
      return { title, subtitle, board, code, subjectLine, seriesLine };
    }

    return {
      title: paperStr,
      subtitle: subjectLabel,
      board: '',
      code: '',
      subjectLine: subjectLabel,
      seriesLine: '',
    };
  }, [metadata.paperMeta, normalizeSubjectName, getPaperSubject, getPaperQualification]);

  const availableBoards = useMemo(() => {
    if (selectedQualification && metadata.qualificationBoards?.[selectedQualification]?.length) {
      return metadata.qualificationBoards[selectedQualification];
    }
    if (selectedQualification) {
      const unique = new Set<string>();
      (metadata.papers || []).forEach((p) => {
        if (getPaperQualification(p) === selectedQualification) {
          const b = getPaperBoard(p);
          if (b) unique.add(b);
        }
      });
      return Array.from(unique).sort();
    }
    return metadata.boards || [];
  }, [selectedQualification, metadata.qualificationBoards, metadata.boards, metadata.papers, getPaperQualification, getPaperBoard]);

  const availableSubjects = useMemo(() => {
    let rawList: string[] = [];
    if (selectedQualification && selectedBoard && metadata.qualificationBoardSubjects?.[selectedQualification]?.[selectedBoard]?.length) {
      rawList = metadata.qualificationBoardSubjects[selectedQualification][selectedBoard];
    } else if (selectedQualification && !selectedBoard && metadata.qualificationBoardSubjects?.[selectedQualification]) {
      rawList = Object.values(metadata.qualificationBoardSubjects[selectedQualification]).flat();
    } else if (!selectedQualification && selectedBoard && metadata.boardSubjects?.[selectedBoard]?.length) {
      rawList = metadata.boardSubjects[selectedBoard];
    } else if (!selectedQualification && !selectedBoard && metadata.subjects && metadata.subjects.length > 0) {
      rawList = metadata.subjects;
    } else {
      rawList = (metadata.papers || [])
        .filter((p) => (!selectedQualification || getPaperQualification(p) === selectedQualification) &&
                       (!selectedBoard || getPaperBoard(p).toLowerCase() === selectedBoard.toLowerCase()))
        .map((p) => getPaperSubject(p));
    }

    const unique = new Set<string>();
    rawList.forEach((s) => {
      const normalized = normalizeSubjectName(s);
      if (normalized) unique.add(normalized);
    });
    return Array.from(unique).sort();
  }, [selectedQualification, selectedBoard, metadata.qualificationBoardSubjects, metadata.boardSubjects, metadata.subjects, metadata.papers, getPaperQualification, getPaperBoard, getPaperSubject, normalizeSubjectName]);

  const handleQualificationSelect = (qual: string | null) => {
    setUnmatchedLandingExamLabel(null);
    setSelectedQualification(qual);
    setHighlightedIndex(-1);
    if (qual && selectedBoard) {
      const validBoards = metadata.qualificationBoards?.[qual];
      if (validBoards && !validBoards.includes(selectedBoard)) {
        setSelectedBoard(null);
      }
    }
    if (qual && selectedSubject) {
      const qBoards = metadata.qualificationBoardSubjects?.[qual];
      const validSubs = qBoards ? Object.values(qBoards).flat() : null;
      if (validSubs && !validSubs.includes(selectedSubject)) {
        setSelectedSubject(null);
      }
    }
  };

  const handleBoardSelect = (board: string | null) => {
    setUnmatchedLandingExamLabel(null);
    setSelectedBoard(board);
    setHighlightedIndex(-1);
    if (board && selectedSubject) {
      const boardSubs = selectedQualification
        ? metadata.qualificationBoardSubjects?.[selectedQualification]?.[board]
        : metadata.boardSubjects?.[board];
      if (boardSubs && !boardSubs.includes(selectedSubject)) {
        setSelectedSubject(null);
      }
    }
  };

  const [showAutocomplete, setShowAutocomplete] = useState<boolean>(false);
  const [isMetadataLoading, setIsMetadataLoading] = useState<boolean>(true);
  const [paperSuggestionDismissed, setPaperSuggestionDismissed] = useState<boolean>(false);
  const [unmatchedLandingExamLabel, setUnmatchedLandingExamLabel] = useState<string | null>(null);
  const [pendingDeepLinkCode, setPendingDeepLinkCode] = useState<string | null>(null);
  const landingContextAppliedRef = useRef<boolean>(false);
  const hasTrackedTypingRef = useRef<boolean>(false);
  const [showPlusMenu, setShowPlusMenu] = useState<boolean>(false);
  const [plusMenuOpenUpward, setPlusMenuOpenUpward] = useState<boolean>(false);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const [qpAction, setQpAction] = useState<'model_answer' | 'explain_ms' | 'mark'>('mark');
  const [showQpMenu, setShowQpMenu] = useState<boolean>(false);
  const [qpMenuOpenUpward, setQpMenuOpenUpward] = useState<boolean>(false);
  const qpMenuRef = useRef<HTMLDivElement>(null);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);

  useEffect(() => {
    if (!showQpMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (qpMenuRef.current && !qpMenuRef.current.contains(e.target as Node)) {
        setShowQpMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowQpMenu(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showQpMenu]);

  useEffect(() => {
    setQpAction(preInspectResult?.docType === 'question_paper' ? 'model_answer' : 'mark');
    setShowQpMenu(false);
  }, [preInspectResult]);

  useEffect(() => {
    if (!showPlusMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(e.target as Node)) {
        setShowPlusMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowPlusMenu(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showPlusMenu]);

  const normalizePaperSearch = useCallback((t: string) => {
    return t.toLowerCase()
      .replace(/\bmathematics\b/g, 'maths')
      .replace(/\benglish language\b/g, 'englang')
      .replace(/\beng lang\b/g, 'englang')
      .replace(/\benglish\b/g, 'englang')
      .replace(/\ba level\b/g, 'alevel')
      // Split concatenated month + 2/4-digit year (e.g. "nov2024" -> "nov 2024", "jun25" -> "jun 2025", "sum2024" -> "sum 2024")
      .replace(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|sum(?:mer)?|win(?:ter)?|aut(?:umn)?)(\d{2,4})\b/gi, (_, month, yr) => {
        const fullYear = yr.length === 2 ? `20${yr}` : yr;
        return `${month} ${fullYear}`;
      })
      .replace(/\bjan\b/g, 'january')
      .replace(/\bfeb\b/g, 'february')
      .replace(/\bmar\b/g, 'march')
      .replace(/\bapr\b/g, 'april')
      .replace(/\bjul\b/g, 'july')
      .replace(/\baug\b/g, 'august')
      .replace(/\bsep(?:t)?\b/g, 'september')
      .replace(/\boct\b/g, 'october')
      .replace(/\bnov\b/g, 'november')
      .replace(/\bdec\b/g, 'december')
      .replace(/\b(jun|june|may|sum|summer)\b/g, 'summer')
      .replace(/[-,/]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }, []);

  // Dynamic filtering logic using useMemo (Modern React)
  const filteredResults = useMemo(() => {
    if (mode !== 'first-time') return [];

    // If autocomplete is closed and no text/filters are active, skip computing suggestions
    if (!showAutocomplete && chatInput.trim().length === 0 && selectedTags.length === 0 && !selectedQualification && !selectedBoard && !selectedSubject && !unmatchedLandingExamLabel) {
      return [];
    }

    // If user arrived from an exam landing page whose qualification is not in the built-in DB yet
    // (e.g. SQA National 5, IB Diploma, AP), show 0 built-in papers rather than unrelated GCSE/A-Level papers.
    if (unmatchedLandingExamLabel && !selectedQualification && !selectedBoard && !selectedSubject) {
      return [];
    }

    let filtered = metadata.papers;

    if (selectedQualification) {
      filtered = filtered.filter((p) => getPaperQualification(p) === selectedQualification);
    }

    if (selectedBoard) {
      const boardLower = selectedBoard.toLowerCase();
      filtered = filtered.filter((p) => getPaperBoard(p).toLowerCase() === boardLower || p.toLowerCase().includes(boardLower));
    }

    if (selectedSubject) {
      const subjLower = selectedSubject.toLowerCase();
      filtered = filtered.filter((p) => getPaperSubject(p).toLowerCase() === subjLower);
    }

    // 1. Filter by ALL selected tags (Facet logic)
    if (selectedTags.length > 0) {
      filtered = filtered.filter((paper: string) =>
        selectedTags.every((tag: string) => paper.toLowerCase().includes(tag.toLowerCase()))
      );
    }

    // 2. Further filter by typing buffer (V17.5 Vocabulary-Based Resilience)
    if (chatInput.trim().length > 0) {
      const input = chatInput.trim();

      // Build vocabulary from all available metadata
      const vocabulary = new Set<string>();
      (metadata.boards || []).forEach(b => normalizePaperSearch(b).split(' ').forEach(w => w && vocabulary.add(w)));
      (metadata.qualifications || []).forEach(q => normalizePaperSearch(q).split(' ').forEach(w => w && vocabulary.add(w)));
      (metadata.tiers || []).forEach(t => normalizePaperSearch(t).split(' ').forEach(w => w && vocabulary.add(w)));
      (metadata.papers || []).forEach(p => {
        // Paper names contain codes and series
        normalizePaperSearch(p).split(' ').forEach(w => w && vocabulary.add(w));
      });

      const rawInputTokens = normalizePaperSearch(input).split(' ').filter(token => token.length > 0);
      // Filter out tokens that aren't in our valid vocabulary
      const inputTokens = Array.from(new Set(rawInputTokens.filter(k => vocabulary.has(k))));

      if (inputTokens.length > 0) {
        filtered = filtered.filter(p => {
          const paperTokens = normalizePaperSearch(p).split(' ').filter(token => token.length > 0);
          return inputTokens.every(it =>
            paperTokens.some(pt => {
              if (pt === it) return true;
              if (/^\d+$/.test(pt) && /^\d+$/.test(it)) return parseInt(pt) === parseInt(it);
              return pt.includes(it);
            })
          );
        });
      }
    }

    // Deduplicate papers that normalize to the same canonical series (e.g. "June 2024" vs "Summer 2024")
    const seenCanonical = new Map<string, string>();
    filtered.forEach((p: string) => {
      const key = normalizePaperSearch(p);
      const existing = seenCanonical.get(key);
      if (!existing) {
        seenCanonical.set(key, p);
      } else if (/\bsummer\b/i.test(existing) && /\b(june|may)\b/i.test(p)) {
        // Prefer specific month label ("June 2024" / "May 2023") over generic "Summer 2024"
        seenCanonical.set(key, p);
      }
    });
    const uniqueFiltered = Array.from(seenCanonical.values());

    return uniqueFiltered.sort((a: string, b: string) => {
      // Sort by Year and Month (Descending)
      const monthOrder: Record<string, number> = {
        'january': 1, 'february': 2, 'march': 3, 'april': 4, 'may': 5, 'june': 6, 'summer': 6,
        'july': 7, 'august': 8, 'september': 9, 'october': 10, 'november': 11, 'december': 12
      };

      const parseDate = (s: string) => {
        const parts = s.toLowerCase().split(' - ');
        if (parts.length < 3) return { year: 0, month: 0 };
        const datePart = parts[2].split(',')[0].trim();
        const [month, year] = datePart.split(' ');
        return {
          year: parseInt(year) || 0,
          month: monthOrder[month] || 0
        };
      };

      const dateA = parseDate(a);
      const dateB = parseDate(b);

      if (dateA.year !== dateB.year) return dateB.year - dateA.year;
      if (dateA.month !== dateB.month) return dateB.month - dateA.month;
      return a.localeCompare(b);
    });
  }, [metadata.papers, metadata.boards, metadata.qualifications, metadata.tiers, selectedTags, selectedQualification, selectedBoard, selectedSubject, unmatchedLandingExamLabel, getPaperQualification, getPaperBoard, getPaperSubject, chatInput, mode, showAutocomplete, normalizePaperSearch]);

  const isUnfilteredBrowse =
    !selectedQualification &&
    !selectedBoard &&
    !selectedSubject &&
    selectedTags.length === 0 &&
    !chatInput.trim();
  const visibleResults = (isUnfilteredBrowse && !showAllUnfilteredPapers)
    ? filteredResults.slice(0, 10)
    : filteredResults;
  const hiddenUnfilteredCount = filteredResults.length - visibleResults.length;
  const dropdownRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showHandoff, setShowHandoff] = useState<boolean>(false);
  const [handoffType, setHandoffType] = useState<'upload' | 'scan' | null>(null);
  const handoverProcessedRef = useRef(false);

  // Check model selection permission once subscribe hook is available
  useEffect(() => {
    setCanSelectModel(checkPermission('model_selection'));
  }, [checkPermission]);
  // Fetch metadata on mount
  useEffect(() => {
    const fetchMetadata = async () => {
      setIsMetadataLoading(true);
      try {
        const data = await ConfigService.getExamMetadata();
        setMetadata(data);
        setSelectedBoard((prev) => {
          if (!prev || !data?.boards?.length) return prev;
          const target = prev.toLowerCase();
          const match = data.boards.find((b: string) => {
            const bl = b.toLowerCase();
            return bl === target || bl.includes(target) || target.includes(bl);
          });
          return match || prev;
        });
      } catch (error) {
        console.error('Failed to fetch exam metadata:', error);
      } finally {
        setIsMetadataLoading(false);
      }
    };
    fetchMetadata();
  }, []);

  // Reset composer, past papers gallery, and landing context when user clicks "New Marking"
  useEffect(() => {
    const handleWorkspaceReset = () => {
      clearLandingExamContext();
      landingContextAppliedRef.current = true;
      setUnmatchedLandingExamLabel(null);
      setChatInput('');
      setSelectedPaper(null);
      setSelectedTags([]);
      setSelectedQualification(null);
      setSelectedBoard(null);
      setSelectedSubject(null);
      setShowAutocomplete(false);
      setPaperSuggestionDismissed(false);
      setIsModelAnswerMode(false);
      setIsMarkingSchemeMode(false);
      setPaperActionError(null);
    };
    window.addEventListener('workspaceReset', handleWorkspaceReset);
    return () => window.removeEventListener('workspaceReset', handleWorkspaceReset);
  }, [setIsModelAnswerMode, setIsMarkingSchemeMode]);

  // Auto-open and pre-filter Past Papers autocomplete from user's last visited SEO landing page
  useEffect(() => {
    if (mode !== 'first-time' || landingContextAppliedRef.current || isMetadataLoading) return;

    const params = new URLSearchParams(location.search);
    const hasDeepLink = Boolean(params.get('code') || params.get('action') || params.get('mode'));
    if (hasDeepLink || initialInput || pendingModelAnswerPaper || pendingDeepLinkCode || selectedPaper) return;

    const landingCtx = getLandingExamContext();
    if (!landingCtx) return;

    landingContextAppliedRef.current = true;

    // 1. Match qualification (including preset aliases like IAL -> International AS) against DB metadata
    const candidateQuals = [
      landingCtx.qualification,
      ...(Array.isArray(landingCtx.qualificationAliases) ? landingCtx.qualificationAliases : []),
    ]
      .map((q) => (q || '').trim().toLowerCase())
      .filter(Boolean);

    let matchedQual: string | null = null;
    for (const targetQual of candidateQuals) {
      const found = (metadata.qualifications || []).find((q: string) => q.toLowerCase() === targetQual);
      if (found) {
        matchedQual = found;
        break;
      }
    }

    // If the landing page specified a qualification that has no papers in DB yet (e.g. IB, AP, National 5, O Level),
    // do NOT fall back to filtering unrelated GCSE/A-Level papers — instead show a tailored cold-start prompt.
    if (candidateQuals.length > 0 && !matchedQual) {
      setUnmatchedLandingExamLabel(landingCtx.qualificationLabel || landingCtx.qualification || null);
      return;
    }

    // 2. Match board against boards available under the matched qualification (or all boards)
    const candidateBoards = matchedQual && metadata.qualificationBoards?.[matchedQual]?.length
      ? metadata.qualificationBoards[matchedQual]
      : (metadata.boards || []);
    const targetBoard = (landingCtx.board || '').trim().toLowerCase();
    const matchedBoard = targetBoard
      ? candidateBoards.find((b: string) => {
          const bl = b.toLowerCase();
          return bl === targetBoard || bl.includes(targetBoard) || targetBoard.includes(bl);
        }) || null
      : null;

    // 3. Match subject only if that subject actually exists under the matched qualification + board
    const candidateSubjects = matchedQual && matchedBoard && metadata.qualificationBoardSubjects?.[matchedQual]?.[matchedBoard]?.length
      ? metadata.qualificationBoardSubjects[matchedQual][matchedBoard]
      : matchedBoard && metadata.boardSubjects?.[matchedBoard]?.length
        ? metadata.boardSubjects[matchedBoard]
        : matchedQual && metadata.qualificationBoardSubjects?.[matchedQual]
          ? Object.values(metadata.qualificationBoardSubjects[matchedQual]).flat()
          : (metadata.subjects || []);
    const targetSubject = (landingCtx.subject || '').trim().toLowerCase();
    const matchedSubject = targetSubject
      ? candidateSubjects.find((s: string) => s.toLowerCase() === targetSubject) || null
      : null;

    if (!matchedQual && !matchedBoard && !matchedSubject) {
      setUnmatchedLandingExamLabel(landingCtx.qualificationLabel || landingCtx.board || null);
      return;
    }

    setUnmatchedLandingExamLabel(null);
    setSelectedQualification(matchedQual);
    setSelectedBoard(matchedBoard);
    setSelectedSubject(matchedSubject);
  }, [
    mode,
    isMetadataLoading,
    location.search,
    initialInput,
    pendingModelAnswerPaper,
    pendingDeepLinkCode,
    selectedPaper,
    metadata.qualifications,
    metadata.boards,
    metadata.subjects,
    metadata.boardSubjects,
    metadata.qualificationBoards,
    metadata.qualificationBoardSubjects
  ]);

  // Keep active filter pills scrolled into view on mobile horizontal strips
  useEffect(() => {
    if (!showAutocomplete || !dropdownRef.current) return;
    const activeTabs = dropdownRef.current.querySelectorAll<HTMLElement>(
      '.past-papers-tab.active, .past-papers-subtab.active'
    );
    activeTabs.forEach((el) => {
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
      }
    });
  }, [showAutocomplete, selectedQualification, selectedBoard, selectedSubject]);

  // V16.7 Sync input with initialInput from context (for redirection)
  useEffect(() => {
    if (initialInput) {
      setPendingDeepLinkCode(initialInput.trim());
      setChatInput(initialInput);
      setInitialInput(''); // Clear after syncing
    }
  }, [initialInput, setInitialInput]);

  // Autocomplete will now stay open as long as there is input (no outside-click close)


  // Filter suggestions based on input (never auto-open past paper list on typing)
  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const prevEmpty = chatInput.trim().length === 0;
    const value = e.target.value;
    setChatInput(value);
    if (mode === 'first-time') {
      setHighlightedIndex(-1);
      if (prevEmpty && value.trim().length > 0) {
        setPaperSuggestionDismissed(false);
        if (!hasTrackedTypingRef.current) {
          hasTrackedTypingRef.current = true;
          trackFunnelEvent('composer_text_typed', {
            mode,
            hasFiles: Boolean(imageFile || imageFiles.length > 0),
          }, user?.uid || null);
        }
      }
    }
  };

  const toggleFilterTag = (tag: string, categoryTags: string[] = []) => {
    const isSelected = selectedTags.some(t => t.toLowerCase() === tag.toLowerCase());

    setSelectedTags(prev => {
      if (isSelected) {
        // Toggle OFF
        return prev.filter(t => t.toLowerCase() !== tag.toLowerCase());
      } else {
        // Toggle ON: remove others in same category
        const filtered = prev.filter(t =>
          !categoryTags.some(ct => ct.toLowerCase() === t.toLowerCase())
        );
        return [...filtered, tag];
      }
    });

    setShowAutocomplete(true);
    setHighlightedIndex(-1);
  };

  const removeTag = (tagToRemove: string) => {
    setSelectedTags(prev => prev.filter(tag => tag !== tagToRemove));
    inputRef.current?.focus();
  };

  const combinedInput = React.useMemo(() => {
    const inputPart = chatInput.trim();
    if (selectedPaper) {
      return inputPart ? `${selectedPaper} ${inputPart}` : selectedPaper;
    }
    const tagsPart = selectedTags.length > 0 ? selectedTags.join(' ') : '';
    return tagsPart ? (inputPart ? `${tagsPart} ${inputPart}` : tagsPart) : inputPart;
  }, [selectedPaper, selectedTags, chatInput]);

  // V17.0: Normalize paper codes to ignore slashes/dashes/spaces for flexible matching
  const normalizeCode = useCallback((code: string) => {
    return code.toLowerCase().replace(/[^a-z0-9]/g, '');
  }, []);

  // V17.1: Token-based matching logic with month normalization
  const getMatchingPapers = useCallback((input: string) => {
    const trimmed = input.trim();
    if (!trimmed) return [];

    const vocabulary = new Set<string>();
    (metadata.boards || []).forEach(b => normalizePaperSearch(b).split(' ').forEach(w => w && vocabulary.add(w)));
    (metadata.qualifications || []).forEach(q => normalizePaperSearch(q).split(' ').forEach(w => w && vocabulary.add(w)));
    (metadata.tiers || []).forEach(t => normalizePaperSearch(t).split(' ').forEach(w => w && vocabulary.add(w)));
    (metadata.papers || []).forEach(p => {
      normalizePaperSearch(p).split(' ').forEach(w => w && vocabulary.add(w));
    });

    const rawInputTokens = normalizePaperSearch(trimmed).split(' ').filter(token => token.length > 0);
    const inputTokens = Array.from(new Set(rawInputTokens.filter(k => vocabulary.has(k))));

    if (inputTokens.length === 0) return [];

    let candidatePapers = metadata.papers;
    if (selectedBoard) {
      const boardLower = selectedBoard.toLowerCase();
      candidatePapers = candidatePapers.filter((p) => p.toLowerCase().includes(boardLower));
    }
    if (selectedSubject) {
      const subjLower = selectedSubject.toLowerCase();
      candidatePapers = candidatePapers.filter((p) => getPaperSubject(p).toLowerCase() === subjLower);
    }

    const matched = candidatePapers.filter((p: string) => {
      const paperTokens = normalizePaperSearch(p).split(' ').filter(token => token.length > 0);

      // Strict match on non-noisy keywords
      return inputTokens.every(it => {
        return paperTokens.some(pt => {
          if (pt === it) return true;
          if (/^\d+$/.test(pt) && /^\d+$/.test(it)) return parseInt(pt) === parseInt(it);
          return pt.includes(it);
        });
      });
    });

    // Deduplicate papers that normalize to the same canonical series (e.g. "June 2024" vs "Summer 2024")
    const seenCanonical = new Map<string, string>();
    matched.forEach((p: string) => {
      const key = normalizePaperSearch(p);
      const existing = seenCanonical.get(key);
      if (!existing) {
        seenCanonical.set(key, p);
      } else if (/\bsummer\b/i.test(existing) && /\b(june|may)\b/i.test(p)) {
        seenCanonical.set(key, p);
      }
    });

    return Array.from(seenCanonical.values()).sort((a: string, b: string) => {
      // Sort by Year and Month (Descending)
      const monthOrder: Record<string, number> = {
        'january': 1, 'february': 2, 'march': 3, 'april': 4, 'may': 5, 'june': 6, 'summer': 6,
        'july': 7, 'august': 8, 'september': 9, 'october': 10, 'november': 11, 'december': 12
      };

      const parseDate = (s: string) => {
        const parts = s.toLowerCase().split(' - ');
        if (parts.length < 3) return { year: 0, month: 0 };
        // Format is usually "Board - Code - Month Year, Tier"
        const datePart = parts[2].split(',')[0].trim(); // "november 2020"
        const [month, year] = datePart.split(' ');
        return {
          year: parseInt(year) || 0,
          month: monthOrder[month] || 0
        };
      };

      const dateA = parseDate(a);
      const dateB = parseDate(b);

      if (dateA.year !== dateB.year) return dateB.year - dateA.year;
      if (dateA.month !== dateB.month) return dateB.month - dateA.month;

      // Secondary sort by paper code/name if dates are identical
      return a.localeCompare(b);
    });
  }, [metadata.papers, metadata.boards, metadata.qualifications, metadata.tiers, selectedBoard, selectedSubject, getPaperSubject, normalizePaperSearch]);

  // Promote deep-linked paper code (e.g. /app?code=9701-22-MAY2022&mode=model) into a clean selectedPaper tile
  // once exam metadata has papers loaded, so cancelling the confirmation modal keeps the paper cleanly selected.
  useEffect(() => {
    if (mode !== 'first-time' || isMetadataLoading || metadata.papers.length === 0 || selectedPaper) return;
    const candidateCode = (pendingDeepLinkCode || pendingModelAnswerPaper || '').trim();
    if (!candidateCode || !/\d/.test(candidateCode)) return;

    const matches = getMatchingPapers(candidateCode);
    setPendingDeepLinkCode(null);
    if (matches.length === 1) {
      setSelectedPaper(matches[0]);
      setChatInput((prev) => (prev.trim().toLowerCase() === candidateCode.toLowerCase() ? '' : prev));
    }
  }, [mode, isMetadataLoading, metadata.papers.length, selectedPaper, pendingDeepLinkCode, pendingModelAnswerPaper, getMatchingPapers]);

  const isInvalidPreInspect = mode === 'first-time' && preInspectResult?.overallStatus === 'invalid';
  const isWaitingForPreInspect = mode === 'first-time' && isPreInspecting && !preInspectTimedOut;

  const graceFollowUpInfo = useMemo(() => {
    const limit = graceFollowUpStatus?.limit ?? 10;
    if (graceFollowUpStatus) {
      return {
        isMarkedSession: Boolean(graceFollowUpStatus.isMarkedSession),
        used: Number(graceFollowUpStatus.used || 0),
        limit,
        remaining: Math.max(0, Number(graceFollowUpStatus.remaining ?? (limit - Number(graceFollowUpStatus.used || 0)))),
      };
    }
    const sid = currentSession?.id ? String(currentSession.id) : '';
    const isMarkedSession = Boolean(
      sid &&
      !sid.startsWith('temp-') &&
      (
        sid.startsWith('sub-') ||
        currentSession?.messageType === 'Marking' ||
        currentSession?.usageMode === 'marking' ||
        (Array.isArray(currentSession?.messages) && currentSession.messages.some((m: any) => Boolean(m?.markingContext)))
      )
    );
    const used = Math.max(0, Number(currentSession?.graceFollowUpsUsed || 0));
    return {
      isMarkedSession,
      used,
      limit,
      remaining: Math.max(0, limit - used),
    };
  }, [graceFollowUpStatus, currentSession]);

  const canUseGraceFollowUp =
    mode === 'follow-up' &&
    isNegative &&
    !isModelAnswerMode &&
    !isMarkingSchemeMode &&
    graceFollowUpInfo.isMarkedSession &&
    graceFollowUpInfo.remaining > 0;

  const isTextSendBlocked = isNegative && !canUseGraceFollowUp;

  const canSend = useMemo(() => {
    if (isProcessing || isTextSendBlocked || attachingProgress !== null) return false;

    // 1. Specialized Mode Check (Model Answer / Marking Scheme)
    if (isModelAnswerMode || isMarkingSchemeMode) {
      if (isNegative) return false;
      if (mode === 'follow-up') return !!combinedInput.trim();
      const hasFiles = !!(imageFile || imageFiles.length > 0);
      if (selectedPaper) {
        return (
          metadata.paperMeta?.[selectedPaper]?.hasFullPaper !== false ||
          (hasFiles && !isInvalidPreInspect && !isWaitingForPreInspect)
        );
      }
      if (hasFiles) {
        return !isInvalidPreInspect && !isWaitingForPreInspect;
      }

      const trimmedInput = combinedInput.trim();
      if (!trimmedInput) return false;

      // Check for trusted links or pending redirects (exact match guaranteed)
      const params = new URLSearchParams(location.search);
      const paramMode = params.get('mode');
      const isFromTrustedLink = (paramMode === 'model' || paramMode === 'marking-scheme' || paramMode === 'markingscheme') && params.get('code');
      const isFromPendingRedirect = pendingModelAnswerPaper && trimmedInput === pendingModelAnswerPaper;
      if ((isFromTrustedLink && trimmedInput === params.get('code')) || isFromPendingRedirect) return true;

      // Unique match required for search, and typed text must include a paper code/number
      // (prevents generic board/subject words like "AQA" from enabling Send when a filter narrows to 1 paper)
      if (!/\d/.test(trimmedInput)) return false;
      const matches = getMatchingPapers(trimmedInput);
      if (matches.length !== 1) return false;
      return metadata.paperMeta?.[matches[0]]?.hasFullPaper !== false || (hasFiles && !isInvalidPreInspect && !isWaitingForPreInspect);
    }

    // 2. Standard Marking Mode Check
    const hasFiles = !!(imageFile || imageFiles.length > 0);

    if (mode === 'follow-up') {
      if (canUseGraceFollowUp) {
        // Exhausted-credit grace mode: text-only follow-ups & explain allowed, files strictly blocked
        return !hasFiles && !!combinedInput.trim();
      }
      // In follow-up chat, either text or files is sufficient
      return hasFiles || !!combinedInput.trim();
    } else {
      // First-time standard upload: FILES ARE MANDATORY; hold Send briefly while Pre-Inspect runs (4s fail-open timeout)
      // and block accidental Send on pre-inspect invalid/non-academic files
      return hasFiles && !isInvalidPreInspect && !isWaitingForPreInspect;
    }
  }, [isProcessing, isNegative, isTextSendBlocked, attachingProgress, canUseGraceFollowUp, isInvalidPreInspect, isWaitingForPreInspect, isModelAnswerMode, isMarkingSchemeMode, selectedPaper, combinedInput, imageFile, imageFiles.length, getMatchingPapers, metadata.paperMeta, location.search, mode]);

  const matchedPaper = useMemo(() => {
    if (mode !== 'first-time') return null;
    if (selectedPaper) return selectedPaper;
    const trimmed = combinedInput.trim();
    if (!trimmed || !/\d/.test(trimmed)) return null;
    const matches = getMatchingPapers(trimmed);
    return matches.length === 1 ? matches[0] : null;
  }, [mode, selectedPaper, combinedInput, getMatchingPapers]);

  const typedMatchingPaperCount = useMemo(() => {
    if (mode !== 'first-time' || selectedPaper) return 0;
    const trimmed = combinedInput.trim();
    if (!trimmed) return 0;
    return getMatchingPapers(trimmed).length;
  }, [mode, selectedPaper, combinedInput, getMatchingPapers]);

  const validationMessageType = useMemo(() => {
    if (!(isModelAnswerMode || isMarkingSchemeMode) || isFollowUp) return null;
    const hasFiles = !!(imageFile || imageFiles.length > 0);
    if (hasFiles) return null;
    if (selectedPaper && metadata.paperMeta?.[selectedPaper]?.hasFullPaper === false) return 'missing_full_paper';
    if (!chatInput.trim() || canSend) return null;

    const trimmed = combinedInput.trim();
    if (!selectedPaper && !/\d/.test(trimmed)) return 'too_generic';

    const matches = getMatchingPapers(combinedInput);
    if (matches.length === 0) return 'not_found';
    if (matches.length === 1 && metadata.paperMeta?.[matches[0]]?.hasFullPaper === false) return 'missing_full_paper';

    // Analyze matched papers for commonalities
    const tiers = new Set(matches.map(p => p.toLowerCase().includes('foundation') ? 'foundation' : 'higher'));
    const series = new Set(matches.map(p => {
      const parts = p.split(' - ');
      return parts.length >= 3 ? parts[2].split(',')[0].trim() : '';
    }));

    if (tiers.size > 1 && series.size === 1) return 'ambiguous_tier';
    if (series.size > 1 && tiers.size === 1) return 'ambiguous_series';
    if (matches.length > 1) return 'ambiguous_both';

    return 'not_found';
  }, [isModelAnswerMode, isMarkingSchemeMode, chatInput, combinedInput, selectedPaper, canSend, isFollowUp, getMatchingPapers, metadata.paperMeta, imageFile, imageFiles.length]);

  const showValidationWarning = useMemo(() => {
    if (!validationMessageType) return false;
    if (validationMessageType === 'missing_full_paper' && paperActionError) return false;
    return true;
  }, [validationMessageType, paperActionError]);

  useEffect(() => {
    if ((!selectedPaper && !chatInput.trim()) || Boolean(imageFile || imageFiles.length > 0) || mode !== 'first-time') {
      setPaperActionError(null);
    }
  }, [selectedPaper, chatInput, imageFile, imageFiles.length, mode]);

  const handleSuggestionClick = (suggestion: string) => {
    // Attach selected paper as a visual card inside the composer and auto-close the Past Papers panel
    // Do not auto-focus textarea so mobile virtual keyboard stays dismissed
    const activeAction: 'model_answer' | 'marking_scheme' | null = isModelAnswerMode
      ? 'model_answer'
      : isMarkingSchemeMode
        ? 'marking_scheme'
        : null;
    const missingErr = activeAction ? getMissingFullPaperError(activeAction, suggestion) : null;

    setSelectedPaper(suggestion);
    setSelectedTags([]);
    setChatInput('');
    setShowAutocomplete(false);
    setPaperSuggestionDismissed(false);

    if (missingErr && !(imageFile || imageFiles.length > 0)) {
      setPaperActionError(missingErr);
    } else {
      setPaperActionError(null);
    }
  };

  // Helper function to detect PDF files
  const isPDF = (file: File) => {
    return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  };

  const isSupportedAttachmentFile = (file: File): boolean => {
    if (!file) return false;
    const mime = (file.type || '').toLowerCase();
    if (
      mime === 'image/jpeg' ||
      mime === 'image/jpg' ||
      mime === 'image/png' ||
      mime === 'image/webp' ||
      mime === 'image/heic' ||
      mime === 'image/heif' ||
      mime === 'image/gif' ||
      mime === 'image/bmp' ||
      mime === 'image/tiff' ||
      mime === 'application/pdf'
    ) {
      return true;
    }
    return /\.(?:jpe?g|png|webp|heic|heif|gif|bmp|tiff?|pdf)$/i.test(file.name || '');
  };

  const LOCAL_FILE_PATH_REGEX =
    /(?:^|[\r\n\s])(?:\/Users\/[^\r\n]+\.(?:jpe?g|png|webp|gif|bmp|heic|heif|tiff?|pdf)|\/home\/[^\r\n]+\.(?:jpe?g|png|webp|gif|bmp|heic|heif|tiff?|pdf)|[A-Za-z]:\\[^\r\n]+\.(?:jpe?g|png|webp|gif|bmp|heic|heif|tiff?|pdf)|file:\/\/\/[^\r\n]+\.(?:jpe?g|png|webp|gif|bmp|heic|heif|tiff?|pdf))(?=$|[\r\n\s])/i;

  // PDF Preview Component
  const PDFPreview = ({ file, onRemove }: { file: File, onRemove: () => void }) => {
    const fileName = file.name.length > 20 ? file.name.substring(0, 20) + '...' : file.name;
    const fileSize = (file.size / 1024 / 1024).toFixed(1) + ' MB';

    return (
      <div className="pdf-preview-container">
        <div className="pdf-preview-content">
          <div className="pdf-icon-wrapper">
            <div className="pdf-icon" style={{ backgroundColor: 'rgb(250, 66, 62)' }}>
              <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" className="pdf-icon-svg">
                <path fillRule="evenodd" clipRule="evenodd" d="M11.2598 2.25191C11.8396 2.25191 12.2381 2.24808 12.6201 2.33981L12.8594 2.40719C13.0957 2.48399 13.3228 2.5886 13.5352 2.71871L13.6582 2.79879C13.9416 2.99641 14.1998 3.25938 14.5586 3.61813L15.5488 4.60836L15.833 4.89449C16.0955 5.16136 16.2943 5.38072 16.4482 5.6318L16.5703 5.84957C16.6829 6.07074 16.7691 6.30495 16.8271 6.54684L16.8574 6.69137C16.918 7.0314 16.915 7.39998 16.915 7.90719V13.0839C16.915 13.7728 16.9157 14.3301 16.8789 14.7802C16.8461 15.1808 16.781 15.5417 16.6367 15.8779L16.5703 16.0205C16.3049 16.5413 15.9008 16.9772 15.4053 17.2812L15.1865 17.4033C14.8099 17.5951 14.4041 17.6745 13.9463 17.7119C13.4961 17.7487 12.9391 17.749 12.25 17.749H7.75C7.06092 17.749 6.50395 17.7487 6.05371 17.7119C5.65317 17.6791 5.29227 17.6148 4.95606 17.4707L4.81348 17.4033C4.29235 17.1378 3.85586 16.7341 3.55176 16.2382L3.42969 16.0205C3.23787 15.6439 3.15854 15.2379 3.12109 14.7802C3.08432 14.3301 3.08496 13.7728 3.08496 13.0839V6.91695C3.08496 6.228 3.08433 5.67086 3.12109 5.22066C3.1585 4.76296 3.23797 4.35698 3.42969 3.98043C3.73311 3.38494 4.218 2.90008 4.81348 2.59664C5.19009 2.40484 5.59593 2.32546 6.05371 2.28805C6.50395 2.25126 7.06091 2.25191 7.75 2.25191H11.2598ZM7.75 3.58199C7.03896 3.58199 6.54563 3.58288 6.16211 3.61422C5.78642 3.64492 5.575 3.70168 5.41699 3.78219C5.0718 3.95811 4.79114 4.23874 4.61524 4.58395C4.53479 4.74193 4.47795 4.95354 4.44727 5.32906C4.41595 5.71254 4.41504 6.20609 4.41504 6.91695V13.0839C4.41504 13.7947 4.41594 14.2884 4.44727 14.6718C4.47798 15.0472 4.53477 15.259 4.61524 15.417L4.68555 15.5429C4.86186 15.8304 5.11487 16.0648 5.41699 16.2187L5.54688 16.2744C5.69065 16.3258 5.88016 16.3636 6.16211 16.3867C6.54563 16.418 7.03898 16.4189 7.75 16.4189H12.25C12.961 16.4189 13.4544 16.418 13.8379 16.3867C14.2135 16.356 14.425 16.2992 14.583 16.2187L14.709 16.1474C14.9963 15.9712 15.2308 15.7189 15.3848 15.417L15.4414 15.2861C15.4927 15.1425 15.5297 14.953 15.5527 14.6718C15.5841 14.2884 15.585 13.7947 15.585 13.0839V8.55758L13.3506 8.30953C12.2572 8.18804 11.3976 7.31827 11.2881 6.22359L11.0234 3.58199H7.75ZM12.6113 6.09176C12.6584 6.56193 13.0275 6.93498 13.4971 6.98727L15.5762 7.21871C15.5727 7.13752 15.5686 7.07109 15.5615 7.01266L15.5342 6.85738C15.5005 6.7171 15.4501 6.58135 15.3848 6.45309L15.3145 6.32711C15.2625 6.24233 15.1995 6.16135 15.0928 6.04488L14.6084 5.54879L13.6182 4.55856C13.2769 4.21733 13.1049 4.04904 12.9688 3.94234L12.8398 3.8525C12.7167 3.77705 12.5853 3.71637 12.4482 3.67184L12.3672 3.6484L12.6113 6.09176Z"></path>
              </svg>
            </div>
          </div>
          <div className="pdf-file-info">
            <div className="pdf-file-name">{fileName}</div>
            <div className="pdf-file-type">PDF • {fileSize}</div>
          </div>
        </div>
        <button className="pdf-remove-btn" onClick={onRemove} type="button" title="Remove PDF">
          ×
        </button>
      </div>
    );
  };

  const processFiles = useCallback(async (newFiles: File[]) => {
    if (newFiles.length === 0) return;
    // Block file selection while processing
    if (isProcessing) return;
    if (isNegative) {
      handleNegativeCreditsRedirect('file_attach_blocked');
      return;
    }

    const totalIncoming = newFiles.length;
    setIsExpanded(true);
    setShowAutocomplete(false);
    setAttachingProgress({ completed: 0, total: totalIncoming });

    try {
      // 0. Strict client-side format & magic-byte validation (bounded concurrency = 3, single-pass downscale for HEIC/BMP/GIF/TIFF)
      const {
        validFiles: validatedFiles,
        rejectedFiles,
        errorMessage: formatWarningMsg,
      } = await validateSupportedUploadFiles(newFiles, {
        concurrency: 3,
        onProgress: (done, total) => {
          setAttachingProgress({ completed: Math.min(done, total), total });
        },
      });

      for (const rejected of rejectedFiles) {
        trackFunnelEvent('client_file_rejected', {
          source: 'unified_chat_input',
          mode,
          reason: rejected.reason,
          fileName: rejected.file?.name || 'unknown',
          fileType: rejected.file?.type || 'unknown',
          fileSize: rejected.file?.size || 0,
        }, user?.uid || null);
      }

      // 1. Pre-deduplicate against existing files AND within the newly selected batch using original file name + original size
      const existingFiles: File[] = [...imageFiles, ...(imageFile ? [imageFile] : [])];
      const getOriginalSize = (f: File): number => (f as any)._originalSize ?? f.size;

      const seenKeys = new Set<string>(
        existingFiles.map(f => `${f.name}::${getOriginalSize(f)}`)
      );
      const deduplicatedNewFiles: File[] = [];
      const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024; // 50 MB per file (matches backend Firebase Storage limit)
      const MAX_TOTAL_BATCH_BYTES = 100 * 1024 * 1024; // 100 MB total per batch
      let runningBatchBytes = existingFiles.reduce((sum, f) => sum + (f.size || 0), 0);
      let sizeWarningMsg: string | null = formatWarningMsg;

      for (const file of validatedFiles) {
        const key = `${file.name}::${getOriginalSize(file)}`;
        if (seenKeys.has(key)) continue;

        if (file.size > MAX_SINGLE_FILE_BYTES) {
          const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
          sizeWarningMsg = `"${file.name}" (${sizeMB} MB) exceeds the 50 MB per-file limit and was skipped.`;
          trackFunnelEvent('client_file_rejected', {
            source: 'unified_chat_input',
            mode,
            reason: 'file_too_large',
            fileName: file.name || 'unknown',
            fileType: file.type || 'unknown',
            fileSize: file.size || 0,
          }, user?.uid || null);
          continue;
        }

        if (runningBatchBytes + file.size > MAX_TOTAL_BATCH_BYTES) {
          sizeWarningMsg = `Total upload size cannot exceed 100 MB per batch. "${file.name}" was skipped.`;
          trackFunnelEvent('client_file_rejected', {
            source: 'unified_chat_input',
            mode,
            reason: 'batch_too_large',
            fileName: file.name || 'unknown',
            fileType: file.type || 'unknown',
            fileSize: file.size || 0,
          }, user?.uid || null);
          continue;
        }

        seenKeys.add(key);
        runningBatchBytes += file.size;
        deduplicatedNewFiles.push(file);
      }

      setFileSizeWarning(sizeWarningMsg);
      if (deduplicatedNewFiles.length === 0) {
        if (existingFiles.length === 0) setIsExpanded(false);
        return;
      }

      // Helper: Detect Safari/WebKit silent canvas memory exhaustion that produces a solid-black JPEG (~70 KB)
      const isSolidBlackOrCorruptBlob = async (blob: Blob, originalSize: number): Promise<boolean> => {
        if (!blob || blob.size === 0) return true;
        // Solid-black 1875x2500 JPEG at q=0.85 is ~73 KB; only inspect suspiciously small outputs from larger photos
        if (originalSize > 150 * 1024 && blob.size < 100 * 1024) {
          try {
            const bitmap = await createImageBitmap(blob);
            const sampleCanvas = document.createElement('canvas');
            sampleCanvas.width = 8;
            sampleCanvas.height = 8;
            const ctx = sampleCanvas.getContext('2d');
            if (!ctx) {
              bitmap.close();
              return false;
            }
            ctx.drawImage(bitmap, 0, 0, 8, 8);
            bitmap.close();
            const { data } = ctx.getImageData(0, 0, 8, 8);
            for (let i = 0; i < data.length; i += 4) {
              if (data[i] > 5 || data[i + 1] > 5 || data[i + 2] > 5) {
                return false; // Found non-black pixel
              }
            }
            return true; // All 64 sampled pixels are completely black
          } catch {
            return false;
          }
        }
        return false;
      };

      const compressSingleFile = async (file: File): Promise<File> => {
        const origSize = getOriginalSize(file);
        // Skip PDFs, files already processed by OpenCV scanner, or images already downscaled/encoded in validation pass
        if (
          file.type === 'application/pdf' ||
          file.name.startsWith('mobile-scan-') ||
          (file as any)._alreadyCompressed
        ) {
          (file as any)._originalSize = origSize;
          return file;
        }

        // Skip re-encoding standard browser images already under 1.5 MB:
        // avoids multi-second Web Worker / canvas overhead and preserves lossless/original text clarity.
        const MAX_UNCOMPRESSED_BYTES = 1.5 * 1024 * 1024;
        const isStandardWebImage =
          file.type === 'image/jpeg' ||
          file.type === 'image/png' ||
          file.type === 'image/webp' ||
          (!file.type && /\.(jpe?g|png|webp)$/i.test(file.name));
        if (origSize <= MAX_UNCOMPRESSED_BYTES && isStandardWebImage) {
          (file as any)._originalSize = origSize;
          return file;
        }

        // Fast single-pass canvas resize (avoids multi-pass browser-image-compression search on 22 iPhone photos)
        try {
          const fastResized = await resizeImageToJpegViaCanvas(file, {
            maxWidthOrHeight: 2500,
            quality: 0.85,
            keepOriginalName: true,
          });
          if (fastResized) {
            if (await isSolidBlackOrCorruptBlob(fastResized, origSize)) {
              console.warn(`[Compression Guard] Detected blank/black canvas output for ${file.name} (${fastResized.size}B). Falling back to original file.`);
              (file as any)._originalSize = origSize;
              return file;
            }
            if (fastResized.size < file.size || (fastResized as any)._wasResized) {
              (fastResized as any)._originalSize = origSize;
              return fastResized;
            }
            (file as any)._originalSize = origSize;
            return file;
          }
        } catch {
          // Fall through to library compression fallback
        }

        const options = {
          maxSizeMB: 1.5,
          maxWidthOrHeight: 2500,
          useWebWorker: true,
          initialQuality: 0.85,
          alwaysKeepResolution: true // Prevents shrinking small images
        };

        try {
          const compressedBlob = await imageCompression(file, options);
          if (await isSolidBlackOrCorruptBlob(compressedBlob, origSize)) {
            console.warn(`[Compression Guard] Detected blank/black canvas output for ${file.name} (${compressedBlob.size}B). Falling back to original file.`);
            (file as any)._originalSize = origSize;
            return file;
          }
          const compressedFile = new File([compressedBlob], file.name, { type: 'image/jpeg' });
          (compressedFile as any)._originalSize = origSize;
          return compressedFile;
        } catch (error) {
          console.warn(`Compression failed for ${file.name}, using original.`, error);
          (file as any)._originalSize = origSize;
          return file;
        }
      };

      // 2. Compress in small batches of 3 to avoid exceeding Safari/WebKit's per-tab Canvas memory ceiling
      const COMPRESSION_CONCURRENCY = 3;
      const processedNewFiles: File[] = [];
      const needsCompressionCount = deduplicatedNewFiles.filter(
        (f) => !(f.type === 'application/pdf' || f.name.startsWith('mobile-scan-') || (f as any)._alreadyCompressed)
      ).length;
      if (needsCompressionCount > 0) {
        setAttachingProgress({ completed: 0, total: deduplicatedNewFiles.length });
      }
      for (let i = 0; i < deduplicatedNewFiles.length; i += COMPRESSION_CONCURRENCY) {
        const batch = deduplicatedNewFiles.slice(i, i + COMPRESSION_CONCURRENCY);
        const batchResults = await Promise.all(batch.map(compressSingleFile));
        processedNewFiles.push(...batchResults);
        if (needsCompressionCount > 0) {
          setAttachingProgress({
            completed: Math.min(i + batch.length, deduplicatedNewFiles.length),
            total: deduplicatedNewFiles.length,
          });
        }
      }

      // If we already have files and user selects more, add to existing
      if (existingFiles.length > 0) {
        const allFiles = [...existingFiles, ...processedNewFiles];
        const existingPreviews = isMultiImage
          ? previewImages
          : (imageFile && !isPDF(imageFile) && previewImage ? [previewImage] : []);
        const newImageFilesOnly = processedNewFiles.filter(file => !isPDF(file));
        const newPreviews = newImageFilesOnly.length > 0
          ? await Promise.all(newImageFilesOnly.map(createPreviewUrlForFile))
          : [];

        setImageFiles(allFiles);
        setImageFile(null);
        setPreviewImage(null);
        setPreviewImages([...existingPreviews, ...newPreviews]);
        setIsMultiImage(true);
      } else if (processedNewFiles.length === 1) {
        // Single file mode - but treat PDFs as multi-image for proper SSE handling
        const file = processedNewFiles[0];

        if (isPDF(file)) {
          // PDFs go through multi-image path for proper SSE handling
          setImageFile(null);
          setImageFiles([file]);
          setPreviewImage(null);
          setPreviewImages([]);
          setIsMultiImage(true);
        } else {
          // Regular images go through single image path
          const preview = await createPreviewUrlForFile(file);
          setImageFile(file);
          setImageFiles([]);
          setPreviewImages([]);
          setPreviewImage(preview);
          setIsMultiImage(false);
        }
      } else {
        // Multi-file mode (first selection)
        const imageFilesOnly = processedNewFiles.filter(file => !isPDF(file));
        const previews = imageFilesOnly.length > 0
          ? await Promise.all(imageFilesOnly.map(createPreviewUrlForFile))
          : [];

        setImageFile(null);
        setImageFiles(processedNewFiles);
        setPreviewImage(null);
        setPreviewImages(previews);
        setIsMultiImage(true);
      }

      trackFunnelEvent('file_attached', {
        source: 'unified_chat_input',
        mode,
        fileCount: processedNewFiles.length,
        totalFileCount: existingFiles.length + processedNewFiles.length,
        fileTypes: Array.from(new Set(processedNewFiles.map((f) => f.type || 'unknown'))).slice(0, 5),
      }, user?.uid || null);

      setIsExpanded(true);
      setShowAutocomplete(false);
    } finally {
      setAttachingProgress(null);
    }
  }, [imageFiles, imageFile, previewImage, previewImages, isMultiImage, isProcessing, isNegative, handleNegativeCreditsRedirect, mode, user?.uid, createPreviewUrlForFile]);

  // Restore stashed files when a guest cancels /login and returns to /app
  useEffect(() => {
    const handleRestoreStashedFiles = (e: Event) => {
      const detail = (e as CustomEvent<{ files?: File[]; customText?: string }>).detail;
      if (detail?.files && detail.files.length > 0) {
        processFiles(detail.files);
      }
      if (detail?.customText) {
        setChatInput(detail.customText);
      }
    };
    window.addEventListener('restoreStashedFiles', handleRestoreStashedFiles);
    return () => window.removeEventListener('restoreStashedFiles', handleRestoreStashedFiles);
  }, [processFiles]);

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (isNegative) return;
    const newFiles = Array.from(e.target.files || []);
    processFiles(newFiles);
    // Clear the input value so the same file can be selected again
    if (e.target) e.target.value = '';
  }, [processFiles, isNegative]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    if (isProcessing || isNegative) return;

    const clipboardData = e.clipboardData;
    if (!clipboardData) return;

    const pastedFiles: File[] = [];
    const seenKeys = new Set<string>();

    const addFileIfSupported = (file: File | null) => {
      if (!file || !isSupportedAttachmentFile(file)) return;
      const key = `${file.name}::${file.size}::${file.lastModified}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        pastedFiles.push(file);
      }
    };

    // 1. Check clipboardData.files first (multi-file Finder/Explorer paste)
    if (clipboardData.files && clipboardData.files.length > 0) {
      for (let i = 0; i < clipboardData.files.length; i++) {
        addFileIfSupported(clipboardData.files[i]);
      }
    }

    // 2. Also check clipboardData.items (screenshots and items with empty MIME type such as .JPG)
    if (clipboardData.items && clipboardData.items.length > 0) {
      for (let i = 0; i < clipboardData.items.length; i++) {
        const item = clipboardData.items[i];
        if (
          item.kind === 'file' ||
          item.type.indexOf('image') !== -1 ||
          item.type === 'application/pdf'
        ) {
          addFileIfSupported(item.getAsFile());
        }
      }
    }

    if (pastedFiles.length > 0) {
      // Prevent the default paste behavior (which might insert filenames or raw paths)
      e.preventDefault();
      processFiles(pastedFiles);
      return;
    }

    // 3. Intercept raw local file paths pasted from Finder/Explorer when browser blocks clipboard file access
    const pastedText = clipboardData.getData('text/plain');
    if (pastedText && LOCAL_FILE_PATH_REGEX.test(pastedText)) {
      e.preventDefault();
      setFileSizeWarning(
        'Browser security prevents pasting local file paths directly. Please drag and drop the files here or use "Add Files".'
      );
    }
  }, [processFiles, isProcessing, isNegative]);

  const isDragDropDisabled = isProcessing || isNegative;

  const handleDragEnter = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (isDragDropDisabled) return;
    dragCounterRef.current += 1;
    setIsDragging(true);
  }, [isDragDropDisabled]);

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = isDragDropDisabled ? 'none' : 'copy';
    }
  }, [isDragDropDisabled]);

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);

    if (isDragDropDisabled) return;

    const allDroppedFiles = Array.from(e.dataTransfer?.files || []);
    if (allDroppedFiles.length === 0) return;

    const supportedFiles = allDroppedFiles.filter(isSupportedAttachmentFile);
    if (supportedFiles.length > 0) {
      processFiles(supportedFiles);
    } else {
      for (const file of allDroppedFiles.slice(0, 5)) {
        trackFunnelEvent('client_file_rejected', {
          source: 'unified_chat_input',
          mode,
          reason: 'unsupported_drop_format',
          fileName: file.name || 'unknown',
          fileType: file.type || 'unknown',
          fileSize: file.size || 0,
        }, user?.uid || null);
      }
      setFileSizeWarning('Only image files (JPG, PNG, WEBP, HEIC, etc.) and PDFs are supported.');
    }
  }, [isDragDropDisabled, processFiles, mode, user?.uid]);

  const handleUploadClick = useCallback(() => {
    if (isNegative) {
      handleNegativeCreditsRedirect('upload_button_blocked');
      return;
    }
    trackFunnelEvent('file_picker_opened', { source: 'unified_chat_input', mode }, user?.uid || null);
    fileInputRef.current?.click();
  }, [isNegative, handleNegativeCreditsRedirect, mode, user?.uid]);

  const handleOpenCameraHandoff = useCallback(async () => {
    if (isNegative) {
      handleNegativeCreditsRedirect('camera_button_blocked');
      return;
    }
    let sessionId = mobileSessionId;
    if (!sessionId) {
      sessionId = mobileUploadService.generateSessionId();
      setMobileSessionId(sessionId);
      try {
        await mobileUploadService.createSession(sessionId);
      } catch (err) {
        console.error('Failed to create session:', err);
      }
    }

    // Save session ID for return flow
    localStorage.setItem('active_mobile_session_id', sessionId);

    // Clean Handoff and redirect
    setShowHandoff(false);
    // Clean URL
    window.history.replaceState({}, '', window.location.pathname);

    // Redirect to mobile camera page with return URL
    window.location.href = `/mobile-upload/${sessionId}?returnUrl=${encodeURIComponent(window.location.pathname)}`;
  }, [mobileSessionId, isNegative, navigate]);

  // V16.5: Restore session on return from camera
  useEffect(() => {
    const savedSessionId = localStorage.getItem('active_mobile_session_id');
    if (savedSessionId) {
      console.log('[MobileSync] Restoring active session:', savedSessionId);
      setMobileSessionId(savedSessionId);
    }
  }, []);

  const actionHandledRef = useRef(false);

  // Handle Action deep links (from Landing Page) via FileHandoff Bridge
  useEffect(() => {
    if (mode !== 'first-time') return;

    const params = new URLSearchParams(location.search);
    const action = params.get('action');

    if (!action) {
      actionHandledRef.current = false;
      return;
    }
    if (actionHandledRef.current) return;

    if (action === 'select' || action === 'upload') {
      setHandoffType('upload');
      setShowHandoff(true);
    } else if (action === 'scan') {
      // Direct detection of mobile to skip bridge on desktop
      const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

      if (isMobile) {
        setHandoffType('scan');
        setShowHandoff(true);
      } else {
        // Desktop: Show QR code modal immediately
        setIsMobileUploadOpen(true);
      }
    }

    // Clean URL via React Router so it doesn't re-trigger on remount
    navigate(location.pathname, { replace: true });
    actionHandledRef.current = true;
  }, [location.search, mode, navigate, location.pathname]);

  const removePreview = useCallback(() => {
    revokeAllCreatedObjectUrls();
    setPreviewImage(null);
    setImageFile(null);
    setPreviewImages([]);
    setImageFiles([]);
    setIsMultiImage(false);
    setIsExpanded(false);
    setFileSizeWarning(null);
    setFileRolesByKey({});
    setHasUserEditedFileRoles(false);
    manualFileRoleKeysRef.current.clear();
    const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
    if (fileInput) {
      fileInput.value = '';
    }
  }, [revokeAllCreatedObjectUrls]);

  const removeImageAtIndex = useCallback((indexToRemove: number) => {
    setFileSizeWarning(null);
    if (isMultiImage) {
      const removedFile = imageFiles[indexToRemove];
      const newFiles = imageFiles.filter((_, index) => index !== indexToRemove);
      let newPreviews = previewImages;
      if (removedFile && !isPDF(removedFile)) {
        const previewIdxToRemove = imageFiles.slice(0, indexToRemove).filter((f) => !isPDF(f)).length;
        const removedUrl = previewImages[previewIdxToRemove];
        revokeObjectUrlIfOwned(removedUrl);
        newPreviews = previewImages.filter((_, index) => index !== previewIdxToRemove);
      }

      if (newFiles.length === 0) {
        // No more files, reset everything
        revokeAllCreatedObjectUrls();
        setImageFiles([]);
        setPreviewImages([]);
        setIsMultiImage(false);
        setIsExpanded(false);
      } else if (newFiles.length === 1) {
        // Only one file left, switch to single image mode (keep PDFs in multi-image path? preserve preview safely)
        const onlyFile = newFiles[0];
        if (isPDF(onlyFile)) {
          setImageFiles(newFiles);
          setPreviewImages([]);
          setIsMultiImage(true);
        } else {
          setImageFile(onlyFile);
          setImageFiles([]);
          setPreviewImage(newPreviews[0] || null);
          setPreviewImages([]);
          setIsMultiImage(false);
        }
      } else {
        // Still multiple files
        setImageFiles(newFiles);
        setPreviewImages(newPreviews);
      }
    } else {
      // Single image mode
      removePreview();
    }
  }, [isMultiImage, imageFiles, previewImages, removePreview, revokeObjectUrlIfOwned, revokeAllCreatedObjectUrls]);

  // Trigger lightweight on-attach pre-inspect whenever files are attached in first-time mode
  const attachedFilesList = useMemo<File[]>(() => {
    if (isMultiImage && imageFiles.length > 0) return imageFiles;
    if (imageFile) return [imageFile];
    return [];
  }, [isMultiImage, imageFiles, imageFile]);

  const attachedFilesSignature = useMemo(
    () => attachedFilesList.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join('|'),
    [attachedFilesList]
  );

  useEffect(() => {
    if (preInspectAbortRef.current) {
      preInspectAbortRef.current.abort();
      preInspectAbortRef.current = null;
    }

    if (mode !== 'first-time' || attachedFilesList.length === 0 || isProcessing || isNegative) {
      setPreInspectResult(null);
      setLatestPreInspectSessionId(null);
      setIsPreInspecting(false);
      setPreInspectTimedOut(false);
      setPreInspectDismissed(false);
      setUserConfirmedPaper(null);
      setPreInspectRejected(false);
      setFileRolesByKey({});
      setHasUserEditedFileRoles(false);
      manualFileRoleKeysRef.current.clear();
      setIsPaperPickerOpen(false);
      setPaperPickerQuery('');
      if (attachedFilesList.length === 0) {
        inspectedFileMapRef.current.clear();
        lastPreInspectTokenRef.current = '';
        setPendingPreInspectContext({
          preInspectToken: null,
          allowGenericSubjectMarking: false,
          userConfirmedPaper: null,
          preInspectRejected: false,
        });
      }
      return;
    }

    // Wait for returning authenticated users' credit balance to resolve before firing pre-inspect
    // so credit-exhausted accounts don't trigger a wasted call during the initial credits fetch.
    if (Boolean(user) && creditsLoading) {
      return;
    }

    const fileKey = (f: File) => `${f.name}:${f.size}:${f.lastModified}`;
    const cachedSummaries = attachedFilesList.map((f) => inspectedFileMapRef.current.get(fileKey(f)));
    const allRemainingKnownInCache =
      cachedSummaries.length > 0 &&
      cachedSummaries.every((s): s is PreInspectFileSummary => Boolean(s));

    // ⚡ Instant 0ms local recomputation when every remaining file is already known from the previous batch
    // (including uninspected images beyond MAX_INSPECTED_IMAGES — zero network request, zero LLM call!)
    if (allRemainingKnownInCache && lastPreInspectTokenRef.current) {
      const localResult = recomputePreInspectFromSummaries(cachedSummaries, lastPreInspectTokenRef.current);
      setPreInspectDismissed(false);
      setIsPreInspecting(false);
      setPreInspectTimedOut(false);
      setUserConfirmedPaper(null);
      setPreInspectRejected(false);
      setFileRolesByKey({});
      setHasUserEditedFileRoles(false);
      manualFileRoleKeysRef.current.clear();
      setIsPaperPickerOpen(false);
      setPaperPickerQuery('');
      setPreInspectResult(localResult);
      setPendingPreInspectContext({
        preInspectToken: lastPreInspectTokenRef.current,
        userConfirmedPaper: null,
        preInspectRejected: false,
      });
      return;
    }

    setPreInspectDismissed(false);
    setPreInspectResult(null);
    setUserConfirmedPaper(null);
    setPreInspectRejected(false);
    setIsPaperPickerOpen(false);
    setPaperPickerQuery('');
    setPreInspectTimedOut(false);
    setIsPreInspecting(true);

    const controller = new AbortController();
    preInspectAbortRef.current = controller;

    // 4-second fail-open timeout so Send is never blocked indefinitely on slow networks
    const failOpenTimer = window.setTimeout(() => {
      if (!controller.signal.aborted) {
        setPreInspectTimedOut(true);
      }
    }, 4000);

    const alreadyInspectedIndices = new Set<number>();
    attachedFilesList.forEach((f, idx) => {
      const summary = inspectedFileMapRef.current.get(fileKey(f));
      if (summary?.sampledPages && summary.sampledPages.length > 0) {
        alreadyInspectedIndices.add(idx);
      }
    });

    const timer = window.setTimeout(async () => {
      try {
        const res = await preInspectUploadedFiles(attachedFilesList, {
          sessionId: currentSession?.id || null,
          signal: controller.signal,
          alreadyInspectedIndices,
        });
        if (!controller.signal.aborted) {
          window.clearTimeout(failOpenTimer);
          if (res?.preInspectToken) {
            lastPreInspectTokenRef.current = res.preInspectToken;
          }
          if (res?.perFileRoles && res.perFileRoles.length === attachedFilesList.length) {
            const autoRoles: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'> = {};
            attachedFilesList.forEach((f, idx) => {
              const summary = res.perFileRoles[idx];
              if (summary) {
                const k = fileKey(f);
                inspectedFileMapRef.current.set(k, summary);
                if (summary.inspected !== false) {
                  if (summary.role === 'mark_scheme') autoRoles[k] = 'mark_scheme';
                  else if (summary.role === 'question_paper') autoRoles[k] = 'question_paper';
                  else autoRoles[k] = 'student_work';
                }
              }
            });
            setFileRolesByKey((prev) => {
              const next = { ...prev };
              for (const [k, r] of Object.entries(autoRoles)) {
                if (!next[k]) next[k] = r;
              }
              return next;
            });
          }
          setPreInspectResult(res);
          setIsPreInspecting(false);
          setPreInspectTimedOut(false);
        }
      } catch (err: any) {
        if (!controller.signal.aborted && err?.name !== 'AbortError') {
          window.clearTimeout(failOpenTimer);
          setPreInspectResult(null);
          setIsPreInspecting(false);
          setPreInspectTimedOut(false);
          if (err?.credits_exhausted) {
            refreshCredits?.();
            setShowCreditsModal?.(true);
          }
        }
      }
    }, 50);

    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(failOpenTimer);
      controller.abort();
    };
  }, [attachedFilesSignature, mode, isProcessing, isNegative, creditsLoading, user?.uid, refreshCredits, setShowCreditsModal]);

  const selectedPaperAsMatched = useMemo<PreInspectMatchedPaper | null>(() => {
    if (!selectedPaper) return null;
    const pm = metadata.paperMeta?.[selectedPaper];
    const cardMeta = parsePaperCardMeta(selectedPaper);
    return pm
      ? {
          board: pm.board,
          qualification: pm.qualification,
          subject: normalizeSubjectName(pm.subject || getPaperSubject(selectedPaper)),
          paperCode: pm.code,
          examSeries: pm.series,
          displayLabel: [pm.board, pm.code, pm.series].filter(Boolean).join(' · ') || cardMeta.title,
        }
      : {
          board: getPaperBoard(selectedPaper),
          qualification: getPaperQualification(selectedPaper),
          subject: getPaperSubject(selectedPaper),
          paperCode: selectedPaper.split(' - ')[1]?.trim() || cardMeta.title,
          examSeries: selectedPaper.split(' - ').slice(2).join(' - ').trim() || undefined,
          displayLabel: cardMeta.title,
        };
  }, [selectedPaper, metadata.paperMeta, parsePaperCardMeta, normalizeSubjectName, getPaperSubject, getPaperBoard, getPaperQualification]);

  const effectiveMatchedPaper = useMemo<PreInspectMatchedPaper | null>(() => {
    if (preInspectRejected && !selectedPaperAsMatched) return null;
    if (userConfirmedPaper) return userConfirmedPaper;
    if (selectedPaperAsMatched) return selectedPaperAsMatched;
    if (preInspectResult?.matchedPaper) return preInspectResult.matchedPaper;
    if (preInspectResult?.markSchemeSource === 'db_official' && preInspectResult.paperCode) {
      return {
        board: preInspectResult.examBoard,
        subject: preInspectResult.subject,
        paperCode: preInspectResult.paperCode,
        examSeries: preInspectResult.examSeries,
        displayLabel: [preInspectResult.examBoard, preInspectResult.paperCode, preInspectResult.examSeries]
          .filter(Boolean)
          .join(' · '),
      };
    }
    return null;
  }, [preInspectRejected, userConfirmedPaper, selectedPaperAsMatched, preInspectResult]);

  const effectiveMarkSchemeSource = useMemo<'db_official' | 'user_attached' | 'none'>(() => {
    if (userConfirmedPaper || selectedPaperAsMatched) return 'db_official';
    if (preInspectResult?.markSchemeSource === 'user_attached') return 'user_attached';
    if (preInspectRejected) return 'none';
    return preInspectResult?.markSchemeSource || 'none';
  }, [userConfirmedPaper, selectedPaperAsMatched, preInspectRejected, preInspectResult]);

  const hasQpMarkScheme = Boolean(preInspectResult?.hasMarkScheme || effectiveMarkSchemeSource !== 'none');
  const showActionPill =
    mode === 'first-time' &&
    attachedFilesList.length > 0 &&
    !isModelAnswerMode &&
    !isMarkingSchemeMode &&
    !isProcessing;
  const effectiveQpAction: 'model_answer' | 'explain_ms' | 'mark' =
    qpAction === 'explain_ms' && !hasQpMarkScheme
      ? (preInspectResult?.docType === 'question_paper' ? 'model_answer' : 'mark')
      : qpAction;

  const getComposerPlaceholder = useCallback((): string => {
    if (effectiveQpAction !== 'mark') {
      return 'Add a note (e.g. Q1–Q3)';
    }
    if (effectiveMarkSchemeSource !== 'none') {
      return 'Add a marking note';
    }
    return 'Add a note or paste a mark scheme';
  }, [effectiveQpAction, effectiveMarkSchemeSource]);

  const runPaperAction = useCallback(async (
    action: 'generate_model_answer' | 'explain_marking_scheme',
    instructions?: string
  ): Promise<boolean> => {
    if (isNegative) {
      handleNegativeCreditsRedirect(`pre_inspect_${action}`);
      return false;
    }
    const resolvedKey = selectedPaper || matchedPaper || '';
    const pm = resolvedKey ? metadata.paperMeta?.[resolvedKey] : undefined;
    const targetPaper = selectedPaper || matchedPaper || effectiveMatchedPaper?.displayLabel || '';
    const displayLabel = selectedPaper
      ? formatPaperDisplayLabel(selectedPaper)
      : (effectiveMatchedPaper?.displayLabel || attachedFilesList[0]?.name || 'Uploaded exam paper');
    const trimmedInstructions = typeof instructions === 'string' ? instructions.trim().slice(0, 500) : '';
    const extraOpts = {
      ...(pm?.paperDocId ? { paperDocId: pm.paperDocId } : {}),
      ...(pm?.schemeDocId ? { schemeDocId: pm.schemeDocId } : {}),
      ...(lastPreInspectTokenRef.current ? { preInspectToken: lastPreInspectTokenRef.current } : {}),
      ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
    };
    const result = action === 'generate_model_answer'
      ? await (onGenerateModelAnswer as any)(targetPaper, displayLabel, attachedFilesList, extraOpts)
      : await (onExplainMarkingScheme as any)(targetPaper, displayLabel, attachedFilesList, extraOpts);
    if (result !== false) {
      clearLandingExamContext();
      landingContextAppliedRef.current = true;
      setChatInput('');
      setSelectedPaper(null);
      setSelectedTags([]);
      setShowAutocomplete(false);
      setPaperSuggestionDismissed(false);
      setIsModelAnswerMode(false);
      setIsMarkingSchemeMode(false);
      setQpAction('mark');
      setShowQpMenu(false);
      revokeAllCreatedObjectUrls();
      setPreviewImage(null);
      setImageFile(null);
      setPreviewImages([]);
      setImageFiles([]);
      setIsMultiImage(false);
      setIsExpanded(false);
      setFileSizeWarning(null);
      setPreInspectResult(null);
      setLatestPreInspectSessionId(null);
      setIsPreInspecting(false);
      setPreInspectTimedOut(false);
      setPreInspectDismissed(false);
      setUserConfirmedPaper(null);
      setPreInspectRejected(false);
      setFileRolesByKey({});
      setHasUserEditedFileRoles(false);
      manualFileRoleKeysRef.current.clear();
      setIsPaperPickerOpen(false);
      setPaperPickerQuery('');
      const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
      if (fileInput) fileInput.value = '';
      return true;
    }
    return false;
  }, [
    isNegative, handleNegativeCreditsRedirect, selectedPaper, matchedPaper, metadata.paperMeta,
    effectiveMatchedPaper, formatPaperDisplayLabel, attachedFilesList, onGenerateModelAnswer,
    onExplainMarkingScheme, setIsModelAnswerMode, setIsMarkingSchemeMode, revokeAllCreatedObjectUrls
  ]);

  const handleSendClick = useCallback(async (overrideText?: string, bypassInvalidGuard = false) => {
    const hasAttachedFiles = Boolean(imageFile || imageFiles.length > 0);
    const blockedByCredits = isTextSendBlocked || (isNegative && hasAttachedFiles);
    const canBypassInvalid =
      bypassInvalidGuard && !isProcessing && !isNegative && hasAttachedFiles;
    if ((!canSend && !canBypassInvalid) || blockedByCredits) {
      if (blockedByCredits) {
        handleNegativeCreditsRedirect('send_button_blocked');
      }
      return;
    }
    if (showActionPill && effectiveQpAction !== 'mark') {
      const noteText = typeof overrideText === 'string' ? overrideText.trim() : chatInput.trim();
      await runPaperAction(
        effectiveQpAction === 'explain_ms' ? 'explain_marking_scheme' : 'generate_model_answer',
        noteText
      );
      return;
    }
    if (mode === 'first-time') {
      clearLandingExamContext();
      landingContextAppliedRef.current = true;
    }
    // Abort any in-flight pre-inspect request once the user submits
    if (preInspectAbortRef.current) {
      preInspectAbortRef.current.abort();
      preInspectAbortRef.current = null;
    }
    const shouldAutoGenericRubric =
      preInspectResult?.docType === 'missing_mark_scheme' &&
      preInspectResult?.looksLikePastPaper === false &&
      !preInspectResult?.hasMarkScheme &&
      !userConfirmedPaper;
    const resolvedFileRoles: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'> = {};
    attachedFilesList.forEach((f, idx) => {
      const k = `${f.name}:${f.size}:${f.lastModified}`;
      if (!manualFileRoleKeysRef.current.has(k)) return;
      const r = fileRolesByKey[k];
      if (r) {
        resolvedFileRoles[String(idx)] = r;
        resolvedFileRoles[f.name.trim().toLowerCase()] = r;
      }
    });
    setPendingPreInspectContext({
      preInspectToken: lastPreInspectTokenRef.current || null,
      userConfirmedPaper,
      preInspectRejected,
      fileRoles: Object.keys(resolvedFileRoles).length > 0 ? resolvedFileRoles : null,
      ...(shouldAutoGenericRubric ? { allowGenericSubjectMarking: true } : {}),
    });
    setIsPreInspecting(false);
    setPreInspectTimedOut(false);
    setIsPaperPickerOpen(false);
    const textToSend = typeof overrideText === 'string' ? overrideText : combinedInput;
    const fileToSend = imageFile;
    const filesToSend = imageFiles;

    const markingFileCount = (isMultiImage && filesToSend.length > 0)
      ? filesToSend.length
      : (fileToSend ? 1 : 0);

    if (markingFileCount > 0) {
      trackFunnelEvent('marking_submit_clicked', {
        type: 'funnel',
        isGuest: !user,
        fileCount: markingFileCount,
        hasMarkScheme: Boolean(preInspectResult?.hasMarkScheme),
        preInspectSessionId: preInspectResult?.preInspectSessionId || getLatestPreInspectSessionId() || null
      }, user?.uid || null);
    }

    let success = true;

    if (mode === 'first-time' && (isModelAnswerMode || isMarkingSchemeMode) && attachedFilesList.length > 0) {
      const resolvedKey = selectedPaper || matchedPaper || '';
      const pm = resolvedKey ? metadata.paperMeta?.[resolvedKey] : undefined;
      const targetPaper = selectedPaper || matchedPaper || preInspectResult?.matchedPaper?.displayLabel || textToSend;
      const displayLabel = selectedPaper
        ? formatPaperDisplayLabel(selectedPaper)
        : (targetPaper || attachedFilesList[0]?.name || 'Uploaded exam paper');
      const extraOpts = {
        ...(pm?.paperDocId ? { paperDocId: pm.paperDocId } : {}),
        ...(pm?.schemeDocId ? { schemeDocId: pm.schemeDocId } : {}),
        ...(lastPreInspectTokenRef.current ? { preInspectToken: lastPreInspectTokenRef.current } : {}),
      };
      const result = isModelAnswerMode
        ? await (onGenerateModelAnswer as any)(targetPaper, displayLabel, attachedFilesList, extraOpts)
        : await (onExplainMarkingScheme as any)(targetPaper, displayLabel, attachedFilesList, extraOpts);
      if (result === false) success = false;
    } else if (isMultiImage && filesToSend.length > 0) {
      // Multi-image mode
      const handler = mode === 'first-time' ? onAnalyzeMultiImage : onFollowUpMultiImage;
      if (handler) {
        const result = await (handler as any)(filesToSend, textToSend);
        if (result === false) success = false;
      } else {
        // Fallback: Process each file individually using single image handlers
        for (let i = 0; i < filesToSend.length; i++) {
          const file = filesToSend[i];
          const singleHandler = mode === 'first-time' ? onAnalyzeImage : onFollowUpImage;
          const fileText = filesToSend.length > 1 ? `${textToSend} (File ${i + 1}/${filesToSend.length})` : textToSend;
          const result = await (singleHandler as any)(file, fileText);
          if (result === false) {
            success = false;
            break;
          }
        }
      }
    } else if (fileToSend) {
      // Single image mode
      const handler = mode === 'first-time' ? onAnalyzeImage : onFollowUpImage;
      const result = await (handler as any)(fileToSend, textToSend);
      if (result === false) success = false;
    } else if (textToSend) {
      // Text only
      if (isFollowUp) {
        const result = await (onSendMessage as any)(textToSend);
        if (result === false) success = false;
      } else if (isModelAnswerMode) {
        const pm = (selectedPaper || matchedPaper) ? metadata.paperMeta?.[selectedPaper || matchedPaper || ''] : undefined;
        const extraOpts = {
          ...(pm?.paperDocId ? { paperDocId: pm.paperDocId } : {}),
          ...(pm?.schemeDocId ? { schemeDocId: pm.schemeDocId } : {}),
          ...(lastPreInspectTokenRef.current ? { preInspectToken: lastPreInspectTokenRef.current } : {}),
        };
        const result = await (onGenerateModelAnswer as any)(textToSend, undefined, [], extraOpts);
        if (result === false) success = false;
      } else if (isMarkingSchemeMode) {
        const pm = (selectedPaper || matchedPaper) ? metadata.paperMeta?.[selectedPaper || matchedPaper || ''] : undefined;
        const extraOpts = {
          ...(pm?.paperDocId ? { paperDocId: pm.paperDocId } : {}),
          ...(pm?.schemeDocId ? { schemeDocId: pm.schemeDocId } : {}),
          ...(lastPreInspectTokenRef.current ? { preInspectToken: lastPreInspectTokenRef.current } : {}),
        };
        const result = await (onExplainMarkingScheme as any)(textToSend, undefined, [], extraOpts);
        if (result === false) success = false;
      } else {
        const result = await (onSendMessage as any)(textToSend);
        if (result === false) success = false;
      }
    }

    if (success) {
      clearLandingExamContext();
      landingContextAppliedRef.current = true;
      setUnmatchedLandingExamLabel(null);
      setChatInput('');
      setSelectedPaper(null);
      setSelectedTags([]);
      setSelectedQualification(null);
      setSelectedBoard(null);
      setSelectedSubject(null);
      setShowAutocomplete(false);
      setPaperSuggestionDismissed(false);
      setIsModelAnswerMode(false);
      setIsMarkingSchemeMode(false);
      setQpAction('mark');
      setShowQpMenu(false);
      revokeAllCreatedObjectUrls();
      setPreviewImage(null);
      setImageFile(null);
      setPreviewImages([]);
      setImageFiles([]);
      setIsMultiImage(false);
      setIsExpanded(false);
      setFileSizeWarning(null);
      setPreInspectResult(null);
      setLatestPreInspectSessionId(null);
      setIsPreInspecting(false);
      setPreInspectTimedOut(false);
      setPreInspectDismissed(false);
      setUserConfirmedPaper(null);
      setPreInspectRejected(false);
      setFileRolesByKey({});
      setHasUserEditedFileRoles(false);
      manualFileRoleKeysRef.current.clear();
      setIsPaperPickerOpen(false);
      setPaperPickerQuery('');

      // Finalize Mobile Session if it exists
      if (mobileSessionId) {
        mobileUploadService.cleanupSession(mobileSessionId);
        setMobileSessionId('');
      }

      // Clear the file input element to prevent duplicate uploads
      const fileInput = document.getElementById('unified-file-input') as HTMLInputElement;
      if (fileInput) {
        fileInput.value = '';
      }
    }
  }, [
    canSend, isNegative, isTextSendBlocked, isProcessing, combinedInput, imageFile, imageFiles, isMultiImage, mode,
    onAnalyzeImage, onFollowUpImage, onAnalyzeMultiImage, onFollowUpMultiImage, onSendMessage,
    onGenerateModelAnswer, onExplainMarkingScheme, isModelAnswerMode, isMarkingSchemeMode, handleNegativeCreditsRedirect,
    user, preInspectResult, userConfirmedPaper, preInspectRejected, attachedFilesList, formatPaperDisplayLabel, selectedPaper, matchedPaper, metadata.paperMeta,
    showActionPill, effectiveQpAction, chatInput, runPaperAction
  ]);

  const preInspectPickerOptions = useMemo(() => {
    const allPapers = metadata.papers || [];
    if (allPapers.length === 0) return [];
    const normCode = (c?: string) => String(c || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
    const activeCode = normCode(effectiveMatchedPaper?.paperCode || preInspectResult?.paperCode);
    const activeSubject = (effectiveMatchedPaper?.subject || preInspectResult?.subject || '').toLowerCase();
    const trimmed = paperPickerQuery.trim();

    if (!trimmed) {
      const sameCode: string[] = [];
      const sameSubject: string[] = [];
      const others: string[] = [];
      for (const paperStr of allPapers) {
        const pm = metadata.paperMeta?.[paperStr];
        const pCode = normCode(pm?.code);
        const pSubj = (pm?.subject || getPaperSubject(paperStr) || '').toLowerCase();
        if (activeCode && (pCode === activeCode || normCode(paperStr).includes(activeCode))) {
          sameCode.push(paperStr);
        } else if (activeSubject && pSubj && pSubj.includes(activeSubject)) {
          sameSubject.push(paperStr);
        } else {
          others.push(paperStr);
        }
      }
      // Pin sibling series of the same paper code at the very top for 2-click, zero-typing year fixes
      return [...sameCode.slice(0, 6), ...sameSubject.slice(0, 4), ...others.slice(0, 4)].slice(0, 8);
    }

    const qNorm = normalizePaperSearch(trimmed);
    const tokens = qNorm.split(' ').filter(Boolean);
    return allPapers
      .filter((paperStr) => {
        const pm = metadata.paperMeta?.[paperStr];
        const haystack = normalizePaperSearch(
          [paperStr, pm?.board, pm?.code, pm?.series, pm?.subject, pm?.qualification, pm?.tier]
            .filter(Boolean)
            .join(' ')
        );
        return tokens.every((tok) => haystack.includes(tok));
      })
      .slice(0, 8);
  }, [
    metadata.papers,
    metadata.paperMeta,
    effectiveMatchedPaper,
    preInspectResult?.paperCode,
    preInspectResult?.subject,
    paperPickerQuery,
    getPaperSubject,
    normalizePaperSearch,
  ]);

  const handleOpenPaperPicker = useCallback(() => {
    setPaperPickerQuery('');
    setIsPaperPickerOpen(true);
    window.setTimeout(() => {
      paperPickerInputRef.current?.focus();
    }, 20);
  }, []);

  const handleSelectPreInspectPaper = useCallback((paperStr: string) => {
    const pm = metadata.paperMeta?.[paperStr];
    const cardMeta = parsePaperCardMeta(paperStr);
    const picked: PreInspectMatchedPaper = pm
      ? {
          board: pm.board,
          qualification: pm.qualification,
          subject: normalizeSubjectName(pm.subject || getPaperSubject(paperStr)),
          paperCode: pm.code,
          examSeries: pm.series,
          displayLabel: [pm.board, pm.code, pm.series].filter(Boolean).join(' · ') || cardMeta.title,
        }
      : {
          board: getPaperBoard(paperStr),
          qualification: getPaperQualification(paperStr),
          subject: getPaperSubject(paperStr),
          paperCode: paperStr.split(' - ')[1]?.trim() || cardMeta.title,
          examSeries: paperStr.split(' - ').slice(2).join(' - ').trim() || undefined,
          displayLabel: cardMeta.title,
        };
    setUserConfirmedPaper(picked);
    setPreInspectRejected(false);
    setIsPaperPickerOpen(false);
    setPaperPickerQuery('');
    setPendingPreInspectContext({
      preInspectToken: lastPreInspectTokenRef.current || null,
      userConfirmedPaper: picked,
      preInspectRejected: false,
    });
  }, [metadata.paperMeta, parsePaperCardMeta, normalizeSubjectName, getPaperSubject, getPaperBoard, getPaperQualification]);

  const handleRejectPreInspectPaper = useCallback(() => {
    setUserConfirmedPaper(null);
    setPreInspectRejected(true);
    setIsPaperPickerOpen(false);
    setPaperPickerQuery('');
    setPendingPreInspectContext({
      preInspectToken: lastPreInspectTokenRef.current || null,
      userConfirmedPaper: null,
      preInspectRejected: true,
    });
  }, []);

  const handleOpenPastPapersGalleryFromPreInspect = useCallback(() => {
    setIsPaperPickerOpen(false);
    const detectedSubj = (preInspectResult?.subject || '').trim().toLowerCase();
    if (detectedSubj && Array.isArray(metadata.subjects) && metadata.subjects.length > 0) {
      const matchedSubject = metadata.subjects.find(
        (s) => s.toLowerCase() === detectedSubj || s.toLowerCase().includes(detectedSubj) || detectedSubj.includes(s.toLowerCase())
      );
      if (matchedSubject) {
        setSelectedSubject(matchedSubject);
      }
    }
    setShowAutocomplete(true);
  }, [preInspectResult?.subject, metadata.subjects]);

  const handlePreInspectAction = useCallback(async (suggestion: PreInspectSuggestionAction) => {
    if (suggestion.action === 'select_paper') {
      if (mode === 'first-time') {
        handleOpenPastPapersGalleryFromPreInspect();
      } else {
        handleOpenPaperPicker();
      }
      return;
    }
    if (suggestion.action === 'attach_file') {
      const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
      fileInput?.click();
      return;
    }
    if (suggestion.action === 'replace_file') {
      removePreview();
      const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
      if (fileInput) {
        fileInput.value = '';
        fileInput.click();
      }
      return;
    }
    if (suggestion.action === 'prefill') {
      setChatInput(suggestion.prompt || '');
      setPreInspectDismissed(true);
      inputRef.current?.focus();
      return;
    }
    if (suggestion.action === 'generate_model_answer' || suggestion.action === 'explain_marking_scheme') {
      await runPaperAction(suggestion.action);
      return;
    }
    if (suggestion.action === 'submit_generic_rubric') {
      setPendingPreInspectContext({
        preInspectToken: preInspectResult?.preInspectToken || null,
        allowGenericSubjectMarking: true,
      });
      void handleSendClick(suggestion.prompt ?? combinedInput);
      return;
    }
    if (suggestion.action === 'submit') {
      void handleSendClick(typeof suggestion.prompt === 'string' ? suggestion.prompt : combinedInput);
    }
  }, [
    mode, handleOpenPastPapersGalleryFromPreInspect, handleOpenPaperPicker, removePreview, preInspectResult,
    handleSendClick, combinedInput, runPaperAction
  ]);

  useEffect(() => {
    if (matchedPaper || showAutocomplete || unmatchedLandingExamLabel) {
      setPaperSuggestionDismissed(false);
    }
  }, [matchedPaper, showAutocomplete, selectedQualification, selectedBoard, selectedSubject, unmatchedLandingExamLabel]);

  const handlePaperSuggestionAction = useCallback((action: 'model_answer' | 'marking_scheme' | 'upload' | 'scan' | 'browse_papers') => {
    const panelSource = matchedPaper
      ? 'matched_paper'
      : showAutocomplete
        ? 'past_papers_open'
        : chatInput.trim().length > 0
          ? 'typing_helper'
          : unmatchedLandingExamLabel
            ? 'landing_exam_cold_start'
            : 'cold_start';

    if (action === 'browse_papers') {
      trackFunnelEvent('past_papers_opened', {
        source: panelSource,
        examContext: unmatchedLandingExamLabel || selectedQualification || null,
      }, user?.uid || null);
      setShowAutocomplete(true);
      return;
    }
    if (isNegative) {
      handleNegativeCreditsRedirect(`paper_suggestion_${action}`);
      return;
    }
    if (action === 'upload') {
      trackFunnelEvent('paper_suggestion_action_clicked', {
        action,
        source: panelSource,
        examContext: unmatchedLandingExamLabel || selectedQualification || null,
      }, user?.uid || null);
      setPaperActionError(null);
      setIsModelAnswerMode(false);
      setIsMarkingSchemeMode(false);
      handleUploadClick();
      return;
    }
    if (action === 'scan') {
      trackFunnelEvent('paper_suggestion_action_clicked', {
        action,
        source: panelSource,
        examContext: unmatchedLandingExamLabel || selectedQualification || null,
      }, user?.uid || null);
      setPaperActionError(null);
      setIsModelAnswerMode(false);
      setIsMarkingSchemeMode(false);
      const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
      if (isMobile) {
        handleOpenCameraHandoff();
      } else {
        trackFunnelEvent('mobile_qr_modal_opened', { source: panelSource }, user?.uid || null);
        setIsMobileUploadOpen(true);
      }
      return;
    }
    if (!matchedPaper || isProcessing) return;

    const missingErr = getMissingFullPaperError(action, matchedPaper);
    if (missingErr && attachedFilesList.length === 0) {
      if (!selectedPaper) {
        setSelectedPaper(matchedPaper);
        setChatInput('');
      }
      if (action === 'model_answer') {
        setIsMarkingSchemeMode(false);
        setIsModelAnswerMode(true);
      } else {
        setIsModelAnswerMode(false);
        setIsMarkingSchemeMode(true);
      }
      setPaperActionError(missingErr);
      trackFunnelEvent('paper_suggestion_action_clicked', {
        action,
        paper: matchedPaper,
        source: panelSource,
        missingFullPaper: true,
      }, user?.uid || null);
      return;
    }

    setPaperActionError(null);

    trackFunnelEvent('paper_suggestion_action_clicked', {
      action,
      paper: matchedPaper,
      source: panelSource,
    }, user?.uid || null);

    if (action === 'model_answer') {
      if (!selectedPaper) {
        setSelectedPaper(matchedPaper);
        setChatInput('');
      }
      setIsMarkingSchemeMode(false);
      setIsModelAnswerMode(true);
      if (typeof window !== 'undefined' && window.innerWidth > 768) {
        inputRef.current?.focus();
      }
    } else if (action === 'marking_scheme') {
      if (!selectedPaper) {
        setSelectedPaper(matchedPaper);
        setChatInput('');
      }
      setIsModelAnswerMode(false);
      setIsMarkingSchemeMode(true);
      if (typeof window !== 'undefined' && window.innerWidth > 768) {
        inputRef.current?.focus();
      }
    }
  }, [
    isNegative,
    handleNegativeCreditsRedirect,
    setIsModelAnswerMode,
    setIsMarkingSchemeMode,
    handleUploadClick,
    handleOpenCameraHandoff,
    getMissingFullPaperError,
    matchedPaper,
    showAutocomplete,
    chatInput,
    unmatchedLandingExamLabel,
    selectedQualification,
    isProcessing,
    user?.uid,
    attachedFilesList.length,
    selectedPaper,
  ]);

  const handleKeyPress = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!canSend || isTextSendBlocked) {
        if (isTextSendBlocked) {
          handleNegativeCreditsRedirect('send_button_blocked');
        }
        return;
      }
      handleSendClick();
    } else if (e.key === 'Backspace' && chatInput === '' && selectedTags.length > 0) {
      // If user presses Backspace with empty input, remove the last tag
      removeTag(selectedTags[selectedTags.length - 1]);
    }
  };

  const handleModelSelection = useCallback((newModel: string) => {
    // Follow-up model is not allowed to change; it must stay the same as the session's first selected model
    if (currentSession && currentSession.messages && currentSession.messages.length > 0) {
      return;
    }
    // If user is trying to change away from defaultModel, check permissions
    if (newModel !== defaultModel && !canSelectModel) {
      setShowUpgradeModal(true);
      return;
    }
    onModelChange(newModel);
  }, [canSelectModel, onModelChange, defaultModel, currentSession]);

  // V16.4: Background Mobile Sync Logic
  const handleMobileImages = useCallback(async (imageUrls: string[]) => {
    try {
      const newFiles: File[] = [];
      for (let i = 0; i < imageUrls.length; i++) {
        const url = imageUrls[i];
        const response = await fetch(url);
        const blob = await response.blob();
        const filename = `mobile-scan-${Date.now()}-${i}.jpg`;
        newFiles.push(new File([blob], filename, { type: 'image/jpeg' }));
      }

      // Collect existing files/previews
      let currentFiles: File[] = [];
      let currentPreviews: string[] = [];

      // If we already had a single image, convert it to the array
      if (imageFile) {
        currentFiles = [imageFile];
        currentPreviews = [previewImage!];
      } else if (imageFiles.length > 0) {
        currentFiles = [...imageFiles];
        currentPreviews = [...previewImages];
      }

      const combinedFiles = [...currentFiles, ...newFiles];
      const combinedPreviews = [...currentPreviews, ...imageUrls];

      if (combinedFiles.length === 1) {
        setImageFile(combinedFiles[0]);
        setImageFiles([]);
        setPreviewImage(combinedPreviews[0]);
        setPreviewImages([]);
        setIsMultiImage(false);
      } else {
        setImageFiles(combinedFiles);
        setImageFile(null);
        setPreviewImage(null);
        setPreviewImages(combinedPreviews);
        setIsMultiImage(true);
      }
      setIsExpanded(true);

      // Cleanup session persistence after successful receipt
      localStorage.removeItem('active_mobile_session_id');
    } catch (err) {
      console.error('Failed to process mobile images:', err);
    }
  }, [imageFile, imageFiles, previewImage, previewImages, setImageFile, setImageFiles, setPreviewImage, setPreviewImages, setIsMultiImage, setIsExpanded]);

  // The actual background listener
  useEffect(() => {
    if (!mobileSessionId) return;

    console.log("[MobileSync] Background listener active for:", mobileSessionId);
    const unsubscribe = mobileUploadService.listenToSession(mobileSessionId, (session) => {
      if (session && session.status === 'completed' && session.imageUrls && session.imageUrls.length > 0) {
        console.log("[MobileSync] Batch detected in background!");
        handleMobileImages(session.imageUrls);
        // Reset immediately for the next batch
        mobileUploadService.resetSession(mobileSessionId);
      }
    });

    return () => unsubscribe();
  }, [mobileSessionId, handleMobileImages]);

  const handleError = (error: Error) => {
    console.error("Component Error:", error);
  };

  const selectedPaperMeta = useMemo(
    () => (selectedPaper ? parsePaperCardMeta(selectedPaper) : null),
    [selectedPaper, parsePaperCardMeta]
  );

  const activeFilterLabel = [selectedQualification, selectedBoard, selectedSubject].filter(Boolean).join(' · ');
  const activeExamLabel = activeFilterLabel || unmatchedLandingExamLabel;
  // Hide generic exam filter pill once a specific paper or Model Answer / Mark Scheme mode is active
  // (avoids redundant double pills wrapping awkwardly next to "+" on mobile)
  const showInlineExamPill = Boolean(
    activeExamLabel &&
    !showAutocomplete &&
    !selectedPaper &&
    !isModelAnswerMode &&
    !isMarkingSchemeMode
  );
  const isCompactPill =
    mode === 'first-time' &&
    !selectedPaper &&
    !imageFile &&
    imageFiles.length === 0 &&
    !isModelAnswerMode &&
    !isMarkingSchemeMode &&
    !showInlineExamPill &&
    !isExpanded &&
    !isNegative &&
    !chatInput.includes('\n') &&
    chatInput.length < 44;

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (chatInput) {
      el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
    }
  }, [chatInput, mode, isCompactPill]);
  const preInspectSelectedPaperMismatch = useMemo(() => {
    if (mode !== 'first-time' || !(isModelAnswerMode || isMarkingSchemeMode)) return null;
    if (!selectedPaper || attachedFilesList.length === 0) return null;
    const detected =
      preInspectResult?.matchedPaper ||
      (preInspectResult?.paperCode || preInspectResult?.examSeries
        ? {
            board: preInspectResult.examBoard,
            paperCode: preInspectResult.paperCode,
            examSeries: preInspectResult.examSeries,
            displayLabel: [preInspectResult.examBoard, preInspectResult.paperCode, preInspectResult.examSeries]
              .filter(Boolean)
              .join(' · '),
          }
        : null);
    if (!detected?.paperCode && !detected?.examSeries) return null;
    const selectedMeta = metadata.paperMeta?.[selectedPaper];
    if (!selectedMeta) return null;

    const normCode = (c?: string) => String(c || '').trim().toUpperCase().replace(/[\s\-_]+/g, '/');
    const selCode = normCode(selectedMeta.code);
    const detCode = normCode(detected.paperCode);
    const codeDiffers = Boolean(selCode && detCode && selCode !== detCode);

    const parseSeries = (s?: string) => {
      const str = String(s || '').toLowerCase();
      const yr = str.match(/\b(20\d{2})\b/)?.[1] || '';
      const isJan = /\bjan(?:uary)?\b/.test(str);
      const isMayJun = /\b(?:may|june?|summer)\b/.test(str);
      const isOctNov = /\b(?:oct(?:ober)?|nov(?:ember)?|autumn|winter)\b/.test(str);
      const season = isJan ? 'jan' : isMayJun ? 'mayjun' : isOctNov ? 'octnov' : '';
      return { yr, season };
    };
    const selS = parseSeries(selectedMeta.series);
    const detS = parseSeries(detected.examSeries);
    const isUkBoard = /edexcel|aqa|ocr|wjec|eduqas|ccea/i.test(selectedMeta.board || detected.board || '');
    const isCovid2020Pair =
      isUkBoard &&
      selS.yr === '2020' &&
      detS.yr === '2020' &&
      ((selS.season === 'mayjun' && detS.season === 'octnov') ||
        (selS.season === 'octnov' && detS.season === 'mayjun'));
    const seriesConflicts =
      !isCovid2020Pair &&
      (Boolean(selS.yr && detS.yr && selS.yr !== detS.yr) ||
        Boolean(selS.season && detS.season && selS.season !== detS.season));

    if (!codeDiffers && !seriesConflicts) return null;

    const matchingCatalogKey =
      (metadata.papers || []).find((pKey) => {
        const pm = metadata.paperMeta?.[pKey];
        if (!pm) return false;
        if (detCode && normCode(pm.code) !== detCode) return false;
        if (detS.yr || detS.season) {
          const pmS = parseSeries(pm.series);
          if (detS.yr && pmS.yr !== detS.yr) return false;
          if (detS.season && pmS.season !== detS.season) return false;
        }
        return true;
      }) || null;

    const detectedLabel =
      [detected.board, detected.paperCode, detected.examSeries].filter(Boolean).join(' · ') ||
      detected.displayLabel;
    const selectedLabel = [selectedMeta.board, selectedMeta.code, selectedMeta.series].filter(Boolean).join(' · ');

    return { detectedLabel, selectedLabel, matchingCatalogKey };
  }, [
    mode,
    isModelAnswerMode,
    isMarkingSchemeMode,
    selectedPaper,
    attachedFilesList.length,
    preInspectResult?.matchedPaper,
    preInspectResult?.paperCode,
    preInspectResult?.examSeries,
    preInspectResult?.examBoard,
    metadata.paperMeta,
    metadata.papers,
  ]);

  const showColdStarterList =
    mode === 'first-time' &&
    !showAutocomplete &&
    !isProcessing &&
    attachedFilesList.length === 0 &&
    !matchedPaper &&
    !isModelAnswerMode &&
    !isMarkingSchemeMode &&
    chatInput.trim().length === 0;

  return (
    <>
      {mode === 'first-time' && !showAutocomplete && (
        <div className={`chat-title-section ${isExpanded ? 'shift-up' : ''}`}>
          <div className="gemini-hero-sparkle" aria-hidden="true">
            <Sparkles size={24} className="greeting-sparkle" />
          </div>
          <p className="chat-title-greeting">
            What are we marking today?
          </p>
        </div>
      )}

      {mode === 'first-time' && showAutocomplete && (() => {
        const isUnmatchedExamActive = Boolean(
          unmatchedLandingExamLabel && !selectedQualification && !selectedBoard && !selectedSubject
        );
        const hasActiveGalleryFilter = Boolean(
          selectedQualification || selectedBoard || selectedSubject || unmatchedLandingExamLabel || selectedTags.length > 0 || chatInput.trim()
        );
        const showQualificationRow = metadata.qualifications.length > 1 || selectedQualification !== null || isUnmatchedExamActive;
        const showBoardRow = !isUnmatchedExamActive && (availableBoards.length > 1 || selectedBoard !== null);
        const showSubjectRow = !isUnmatchedExamActive && (availableSubjects.length > 1 || selectedSubject !== null);
        const byomsScopeLabel =
          [selectedQualification, selectedBoard, selectedSubject].filter(Boolean).join(' ') ||
          unmatchedLandingExamLabel ||
          '';

        return (
        <div className="past-papers-gallery" ref={dropdownRef}>
          {/* Compact header bar: count + Reset + dedicated Close button */}
          <div className="past-papers-gallery-header">
            <div className="past-papers-gallery-heading">
              <span className="past-papers-gallery-title">Past Papers</span>
              {!isMetadataLoading && (
                <span className="past-papers-gallery-count">· {filteredResults.length}</span>
              )}
            </div>
            <div className="past-papers-gallery-header-actions">
              {hasActiveGalleryFilter && (
                <button
                  type="button"
                  className="past-papers-reset-btn"
                  onClick={() => {
                    clearLandingExamContext();
                    setUnmatchedLandingExamLabel(null);
                    setSelectedQualification(null);
                    setSelectedBoard(null);
                    setSelectedSubject(null);
                    setSelectedTags([]);
                    setChatInput('');
                    setHighlightedIndex(-1);
                  }}
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                className="autocomplete-close-btn"
                onClick={() => setShowAutocomplete(false)}
                title="Close Past Papers"
                aria-label="Close Past Papers"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Level 1: Qualifications / Exam Levels (loaded dynamically from DB) */}
          {showQualificationRow && (
            <div className="past-papers-gallery-top">
              <div className="past-papers-tabs" role="tablist" aria-label="Exam levels">
                <button
                  type="button"
                  role="tab"
                  aria-selected={selectedQualification === null && !isUnmatchedExamActive}
                  className={`past-papers-tab ${selectedQualification === null && !isUnmatchedExamActive ? 'active' : ''}`}
                  onClick={() => handleQualificationSelect(null)}
                >
                  All Levels
                </button>
                {metadata.qualifications.map((qual: string) => (
                  <button
                    key={qual}
                    type="button"
                    role="tab"
                    aria-selected={selectedQualification === qual}
                    className={`past-papers-tab ${selectedQualification === qual ? 'active' : ''}`}
                    onClick={() => handleQualificationSelect(selectedQualification === qual ? null : qual)}
                  >
                    {qual}
                  </button>
                ))}
                {isUnmatchedExamActive && unmatchedLandingExamLabel && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={true}
                    className="past-papers-tab active"
                    onClick={() => {
                      clearLandingExamContext();
                      setUnmatchedLandingExamLabel(null);
                    }}
                  >
                    {unmatchedLandingExamLabel}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Level 2: Exam Boards (hidden when only 1 board exists and none selected) */}
          {showBoardRow && (
            <div className="past-papers-subfilters" role="tablist" aria-label="Exam boards">
              <button
                type="button"
                role="tab"
                aria-selected={selectedBoard === null}
                className={`${showQualificationRow ? 'past-papers-subtab' : 'past-papers-tab'} ${selectedBoard === null ? 'active' : ''}`}
                onClick={() => handleBoardSelect(null)}
              >
                All Boards
              </button>
              {availableBoards.map((board: string) => (
                <button
                  key={board}
                  type="button"
                  role="tab"
                  aria-selected={selectedBoard === board}
                  className={`${showQualificationRow ? 'past-papers-subtab' : 'past-papers-tab'} ${selectedBoard === board ? 'active' : ''}`}
                  onClick={() => handleBoardSelect(selectedBoard === board ? null : board)}
                >
                  {board}
                </button>
              ))}
            </div>
          )}

          {/* Level 3: Subjects (hidden when only 1 subject exists and none selected) */}
          {showSubjectRow && (
            <div className="past-papers-subfilters" role="tablist" aria-label="Subjects">
              <button
                type="button"
                role="tab"
                aria-selected={selectedSubject === null}
                className={`past-papers-subtab ${selectedSubject === null ? 'active' : ''}`}
                onClick={() => {
                  setSelectedSubject(null);
                  setHighlightedIndex(-1);
                }}
              >
                All Subjects
              </button>
              {availableSubjects.map((subject: string) => (
                <button
                  type="button"
                  key={subject}
                  role="tab"
                  aria-selected={selectedSubject === subject}
                  className={`past-papers-subtab ${selectedSubject === subject ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedSubject(selectedSubject === subject ? null : subject);
                    setHighlightedIndex(-1);
                  }}
                >
                  {subject}
                </button>
              ))}
            </div>
          )}

          {/* Scannable 2-column list items */}
          {isMetadataLoading && metadata.papers.length === 0 ? (
            <div className="past-papers-empty">
              Loading past papers...
            </div>
          ) : visibleResults.length > 0 ? (
            <div className="autocomplete-results-list past-papers-list">
              {visibleResults.map((result: string, index: number) => {
                const isSelected = selectedPaper === result;
                const pm = metadata.paperMeta?.[result];
                const cardMeta = parsePaperCardMeta(result);
                const qualLabel = pm?.qualification || getPaperQualification(result);
                const subjLabel = normalizeSubjectName(pm?.subject || getPaperSubject(result));
                const tierLabel = pm?.tier || '';
                const seriesLabel = pm?.series || (result.split(' - ').slice(2).join(' - ').split(',')[0]?.trim() || '');
                const metaParts = [
                  [qualLabel, subjLabel].filter(Boolean).join(' '),
                  tierLabel,
                ].filter(Boolean).join(' · ');

                const isIncompleteResources = Boolean(pm && (pm.hasFullPaper === false || pm.hasMarkScheme === false));
                const resourceTitle = isIncompleteResources
                  ? (pm?.hasFullPaper === false
                    ? 'Official mark scheme ready — upload the plain full question paper to generate model answers or explain the mark scheme, or upload your completed answers to mark'
                    : 'Question paper only (mark scheme not yet in library)')
                  : undefined;

                return (
                  <div
                    key={result}
                    className={`autocomplete-item past-paper-row ${index === highlightedIndex ? 'highlighted' : ''} ${isSelected ? 'selected' : ''}`}
                    title={resourceTitle}
                    onClick={() => handleSuggestionClick(result)}
                  >
                    <FileText size={13} className={`suggestion-icon${isIncompleteResources ? ' suggestion-icon--dim' : ''}`} />
                    <div className="past-paper-row-main">
                      <span className="past-paper-row-title">{cardMeta.title}</span>
                      {metaParts && <span className="past-paper-row-meta">{metaParts}</span>}
                    </div>
                    <div className="past-paper-row-right">
                      {seriesLabel && <span className="past-paper-row-series">{seriesLabel}</span>}
                      {isSelected && <Check size={13} className="check-icon" />}
                    </div>
                  </div>
                );
              })}
              {hiddenUnfilteredCount > 0 && (
                <button
                  type="button"
                  className="past-papers-show-all-btn"
                  onClick={() => setShowAllUnfilteredPapers(true)}
                >
                  Showing 10 most recent of {filteredResults.length} papers · Show all
                </button>
              )}
              {filteredResults.length <= 3 && (
                <button
                  type="button"
                  className="past-papers-byoms-row"
                  onClick={() => handlePaperSuggestionAction('upload')}
                >
                  <Paperclip size={13} className="pre-inspect-row-icon" />
                  <span>
                    Don&apos;t see your {byomsScopeLabel ? `${byomsScopeLabel} ` : ''}paper? Upload it with the official mark scheme (free)
                  </span>
                </button>
              )}
            </div>
          ) : (
            <div className="past-papers-empty">
              <p className="past-papers-empty-text">
                {isUnmatchedExamActive && unmatchedLandingExamLabel
                  ? `No ${unmatchedLandingExamLabel} past papers in the built-in library yet.`
                  : 'No matching past papers found. Try clearing a filter or typing another paper code.'}
              </p>
              <button
                type="button"
                className="past-papers-byoms-row"
                onClick={() => handlePaperSuggestionAction('upload')}
              >
                <Paperclip size={13} className="pre-inspect-row-icon" />
                <span>
                  Don&apos;t see your {byomsScopeLabel ? `${byomsScopeLabel} ` : ''}paper? Upload it with the official mark scheme (free)
                </span>
              </button>
            </div>
          )}
        </div>
        );
      })()}

      <div className={`followup-chat-input-bar ${isExpanded ? 'expanded' : ''} ${mode}`}>
        <div className="followup-input-wrapper">
          {mode !== 'first-time' && contextQuestionId && (
            <div className="context-chip-container">
              <div className="context-chip">
                <Brain size={12} />
                <span className="chip-label">Question {contextQuestionId} Focused</span>
                <span className="chip-sublabel">AUTO</span>
                <button
                  onClick={() => setContextQuestionId?.(null)}
                  className="context-chip-close"
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          )}
          {mode === 'first-time' && !isProcessing && attachedFilesList.length > 0 && (!preInspectDismissed || isInvalidPreInspect) && (isPreInspecting || preInspectResult) && (
            <div className="pre-inspect-panel" role="status" aria-live="polite">
              {isPreInspecting ? (
                <div className="pre-inspect-loading-row">
                  <Sparkles size={13} className="pre-inspect-spin" />
                  <span>
                    {preInspectTimedOut
                      ? `Still checking ${attachedFilesList.length > 1 ? 'files' : 'file'} — you can send now`
                      : `Checking ${attachedFilesList.length > 1 ? 'files' : 'file'}…`}
                  </span>
                </div>
              ) : preInspectResult ? (
                <>
                  {(() => {
                    const truncateMiddleFileName = (name: string, maxLen = 24): string => {
                      if (name.length <= maxLen) return name;
                      const dotIdx = name.lastIndexOf('.');
                      const ext = dotIdx > 0 && name.length - dotIdx <= 6 ? name.slice(dotIdx) : '';
                      const keepEnd = Math.max(4, ext.length + 4);
                      const keepStart = Math.max(6, maxLen - keepEnd - 1);
                      return `${name.slice(0, keepStart)}…${name.slice(name.length - keepEnd)}`;
                    };
                    const userSelectedMsFileName = hasUserEditedFileRoles
                      ? (attachedFilesList.find(
                          (f) => fileRolesByKey[`${f.name}:${f.size}:${f.lastModified}`] === 'mark_scheme'
                        )?.name || null)
                      : (preInspectResult.attachedMarkSchemeFileName || null);
                    const isWarn = Boolean(
                      (preInspectResult.isWarning && effectiveMarkSchemeSource !== 'db_official') ||
                      isInvalidPreInspect
                    );
                    const isOfficialDbMs = !isWarn && effectiveMarkSchemeSource === 'db_official' && !(hasUserEditedFileRoles && Boolean(userSelectedMsFileName));
                    const isUserAttachedMs =
                      !isWarn &&
                      (hasUserEditedFileRoles
                        ? Boolean(userSelectedMsFileName)
                        : effectiveMarkSchemeSource === 'user_attached');
                    const isReadySuccess =
                      !isWarn &&
                      !isUserAttachedMs &&
                      (isOfficialDbMs || preInspectResult.overallStatus === 'ready');
                    const hasSelectPaperSuggestion =
                      !isOfficialDbMs &&
                      Boolean(preInspectResult.suggestions?.some((s) => s.action === 'select_paper'));
                    const hasPastPaperIdentity = Boolean(
                      effectiveMatchedPaper ||
                      preInspectResult.examBoard ||
                      preInspectResult.paperCode ||
                      preInspectResult.examSeries
                    );
                    const canChangePaper =
                      !isInvalidPreInspect &&
                      !isUserAttachedMs &&
                      !hasSelectPaperSuggestion &&
                      (metadata.papers?.length || 0) > 0 &&
                      (isOfficialDbMs || (preInspectResult.overallStatus === 'ready' && hasPastPaperIdentity));
                    const canAttachOptionalMs =
                      isReadySuccess &&
                      !isOfficialDbMs &&
                      !canChangePaper &&
                      !preInspectResult.hasMarkScheme &&
                      !(preInspectResult.suggestions || []).some((s) => s.action === 'attach_file');

                    const officialLabel = effectiveMatchedPaper
                      ? [
                          effectiveMatchedPaper.paperCode,
                          effectiveMatchedPaper.examSeries,
                          effectiveMatchedPaper.subject,
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : preInspectResult.bannerTitle;

                    const userMsTitle = userSelectedMsFileName
                      ? [preInspectResult.paperCode, preInspectResult.subject, truncateMiddleFileName(userSelectedMsFileName)].filter(Boolean).join(' · ')
                      : preInspectResult.bannerTitle;

                    const titleClassName = isWarn
                      ? 'pre-inspect-title pre-inspect-title--warning'
                      : isReadySuccess
                        ? `pre-inspect-title function-success${isOfficialDbMs ? ' pre-inspect-title--official-muted' : ''}`
                        : isUserAttachedMs
                          ? 'pre-inspect-title pre-inspect-title--user-ms'
                          : 'pre-inspect-title';

                    return (
                      <div className="pre-inspect-header">
                        <div className="pre-inspect-title-group">
                          {isOfficialDbMs && (
                            <span
                              className="pre-inspect-badge pre-inspect-badge--official"
                              title="Matched from preview pages — verified against every question during marking"
                            >
                              <Check size={11} />
                              Official MS
                            </span>
                          )}
                          {isReadySuccess && !isOfficialDbMs && (
                            <Check size={14} className="pre-inspect-ready-icon function-success" aria-hidden="true" />
                          )}
                          {isUserAttachedMs && (
                            <span className="pre-inspect-badge pre-inspect-badge--user">
                              <FileText size={11} />
                              Your MS
                            </span>
                          )}
                          <span
                            className={titleClassName}
                            title={
                              isOfficialDbMs
                                ? 'Matched from preview pages — verified against every question during marking'
                                : isUserAttachedMs && userSelectedMsFileName
                                  ? `Using your attached mark scheme: ${userSelectedMsFileName}`
                                  : undefined
                            }
                            onClick={canChangePaper ? () => (isPaperPickerOpen ? setIsPaperPickerOpen(false) : handleOpenPaperPicker()) : undefined}
                            style={canChangePaper ? { cursor: 'pointer' } : undefined}
                          >
                            {isOfficialDbMs
                              ? officialLabel
                              : isUserAttachedMs
                                ? userMsTitle
                                : preInspectRejected
                                  ? `${[preInspectResult.examBoard, preInspectResult.subject].filter(Boolean).join(' · ') || 'Paper'} · Will auto-detect during marking`
                                  : preInspectResult.bannerTitle}
                          </span>
                        </div>
                        <div className="pre-inspect-header-actions">
                          {canChangePaper && (
                            <button
                              type="button"
                              className="pre-inspect-change-btn"
                              onClick={() => (isPaperPickerOpen ? setIsPaperPickerOpen(false) : handleOpenPaperPicker())}
                            >
                              {isPaperPickerOpen ? 'Close' : isOfficialDbMs ? 'Change' : 'Select paper'}
                            </button>
                          )}
                          {canAttachOptionalMs && (
                            <button
                              type="button"
                              className="pre-inspect-change-btn"
                              onClick={() => {
                                const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
                                fileInput?.click();
                              }}
                            >
                              + Mark scheme
                            </button>
                          )}
                          {!isInvalidPreInspect && !isReadySuccess && (
                            <button
                              type="button"
                              className="pre-inspect-dismiss"
                              onClick={() => setPreInspectDismissed(true)}
                              title="Dismiss"
                              aria-label="Dismiss"
                            >
                              <X size={14} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {isPaperPickerOpen && (
                    <div className="pre-inspect-picker" role="dialog" aria-label="Change detected past paper">
                      <input
                        ref={paperPickerInputRef}
                        type="text"
                        className="pre-inspect-picker-input"
                        value={paperPickerQuery}
                        onChange={(e) => setPaperPickerQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.stopPropagation();
                            setIsPaperPickerOpen(false);
                          }
                        }}
                        placeholder="Search past paper (e.g. 1MA1/2H, 9701/22, June 2023)..."
                      />
                      <div className="pre-inspect-picker-list">
                        {preInspectPickerOptions.length > 0 ? (
                          preInspectPickerOptions.map((paperStr) => {
                            const card = parsePaperCardMeta(paperStr);
                            return (
                              <button
                                key={paperStr}
                                type="button"
                                className="pre-inspect-picker-item"
                                onClick={() => handleSelectPreInspectPaper(paperStr)}
                              >
                                <span className="pre-inspect-picker-item-title">{card.title}</span>
                                <span className="pre-inspect-picker-item-sub">{card.subtitle}</span>
                              </button>
                            );
                          })
                        ) : (
                          <div className="pre-inspect-picker-empty">No matching official paper in DB</div>
                        )}
                      </div>
                      <div className="pre-inspect-picker-footer">
                        <button
                          type="button"
                          className="pre-inspect-picker-escape"
                          onClick={handleRejectPreInspectPaper}
                        >
                          Not in list — auto-detect during marking
                        </button>
                        <button
                          type="button"
                          className="pre-inspect-picker-escape"
                          onClick={() => {
                            setIsPaperPickerOpen(false);
                            const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
                            fileInput?.click();
                          }}
                        >
                          Attach my own mark scheme
                        </button>
                      </div>
                    </div>
                  )}

                  {(() => {
                    const detectedSubjLower = (preInspectResult.subject || '').trim().toLowerCase();
                    const hasCatalogSubjectMatch =
                      !detectedSubjLower ||
                      !Array.isArray(metadata.subjects) ||
                      metadata.subjects.length === 0 ||
                      metadata.subjects.some((s) => {
                        const sl = s.toLowerCase();
                        return sl === detectedSubjLower || sl.includes(detectedSubjLower) || detectedSubjLower.includes(sl);
                      });
                    const visibleSuggestions = (preInspectResult.suggestions || []).filter((suggestion) => {
                      if (
                        showActionPill &&
                        preInspectResult?.docType === 'question_paper' &&
                        (suggestion.action === 'generate_model_answer' ||
                          suggestion.action === 'explain_marking_scheme' ||
                          suggestion.action === 'attach_file')
                      ) {
                        return false;
                      }
                      if (
                        effectiveMarkSchemeSource === 'db_official' &&
                        (suggestion.action === 'attach_file' ||
                          suggestion.action === 'submit_generic_rubric' ||
                          suggestion.action === 'select_paper')
                      ) {
                        return false;
                      }
                      if (
                        (isModelAnswerMode || isMarkingSchemeMode) &&
                        (suggestion.action === 'attach_file' ||
                          suggestion.action === 'generate_model_answer' ||
                          suggestion.action === 'explain_marking_scheme')
                      ) {
                        return false;
                      }
                      if (suggestion.action === 'select_paper' && !hasCatalogSubjectMatch) {
                        return false;
                      }
                      return true;
                    });
                    if (isPaperPickerOpen || visibleSuggestions.length === 0) return null;
                    return (
                      <div className="pre-inspect-list" onMouseDown={(e) => e.preventDefault()}>
                        {visibleSuggestions.map((suggestion) => (
                          <button
                            key={suggestion.id}
                            type="button"
                            className="pre-inspect-list-row"
                            onClick={() => handlePreInspectAction(suggestion)}
                          >
                            <Lightbulb size={14} className="pre-inspect-row-icon" />
                            <span>{suggestion.label}</span>
                          </button>
                        ))}
                      </div>
                    );
                  })()}
                  {isInvalidPreInspect && (
                    <div className="pre-inspect-invalid-override">
                      <button
                        type="button"
                        className="pre-inspect-override-link"
                        onClick={() => handleSendClick(undefined, true)}
                      >
                        This is my homework — mark anyway
                      </button>
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}

          {mode === 'first-time' && !isProcessing && attachedFilesList.length === 0 && !paperSuggestionDismissed && !isModelAnswerMode && !isMarkingSchemeMode && (matchedPaper || (!showAutocomplete && chatInput.trim().length > 0)) && (
            <div className="pre-inspect-panel" role="status" aria-live="polite">
              {matchedPaper ? (
                <>
                  <div className="pre-inspect-header">
                    <span className="pre-inspect-title">
                      What would you like to do with {selectedPaperMeta ? `${selectedPaperMeta.title} (${selectedPaperMeta.subtitle})` : formatPaperDisplayLabel(matchedPaper)}?
                    </span>
                    <button
                      type="button"
                      className="pre-inspect-dismiss"
                      onClick={() => setPaperSuggestionDismissed(true)}
                      title="Dismiss"
                      aria-label="Dismiss"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <div className="pre-inspect-list" onMouseDown={(e) => e.preventDefault()}>
                    <button
                      type="button"
                      className="pre-inspect-list-row"
                      onClick={() => handlePaperSuggestionAction('model_answer')}
                    >
                      <Sparkles size={14} className="pre-inspect-row-icon" />
                      <span>Generate model answers for this paper</span>
                    </button>
                    <button
                      type="button"
                      className="pre-inspect-list-row"
                      onClick={() => handlePaperSuggestionAction('marking_scheme')}
                    >
                      <BookOpen size={14} className="pre-inspect-row-icon" />
                      <span>Explain the official marking scheme</span>
                    </button>
                    <button
                      type="button"
                      className="pre-inspect-list-row"
                      onClick={() => handlePaperSuggestionAction('upload')}
                    >
                      <Paperclip size={14} className="pre-inspect-row-icon" />
                      <span>Upload your completed answers to mark (PDF or photos)</span>
                    </button>
                    <button
                      type="button"
                      className="pre-inspect-list-row"
                      onClick={() => handlePaperSuggestionAction('scan')}
                    >
                      <Smartphone size={14} className="pre-inspect-row-icon" />
                      <span>Scan your handwritten answers with camera</span>
                    </button>
                    {!showAutocomplete && (
                      <button
                        type="button"
                        className="pre-inspect-list-row"
                        onClick={() => handlePaperSuggestionAction('browse_papers')}
                      >
                        <Library size={14} className="pre-inspect-row-icon" />
                        <span>Choose a different past paper</span>
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="pre-inspect-header">
                    <span className="pre-inspect-title">
                      {typedMatchingPaperCount > 0
                        ? `Found ${typedMatchingPaperCount} matching past papers — select one or attach your answers`
                        : 'To mark your work, attach your paper (PDF or photos) — no need to type first'}
                    </span>
                    <button
                      type="button"
                      className="pre-inspect-dismiss"
                      onClick={() => setPaperSuggestionDismissed(true)}
                      title="Dismiss"
                      aria-label="Dismiss"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <div className="pre-inspect-list" onMouseDown={(e) => e.preventDefault()}>
                    {typedMatchingPaperCount > 0 && (
                      <button
                        type="button"
                        className="pre-inspect-list-row"
                        onClick={() => handlePaperSuggestionAction('browse_papers')}
                      >
                        <Library size={14} className="pre-inspect-row-icon" />
                        <span>Browse {typedMatchingPaperCount} matching past papers for model answers or mark schemes</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="pre-inspect-list-row"
                      onClick={() => handlePaperSuggestionAction('upload')}
                    >
                      <Paperclip size={14} className="pre-inspect-row-icon" />
                      <span>Upload your completed answers to mark (PDF or photos · mark scheme optional &amp; free)</span>
                    </button>
                    <button
                      type="button"
                      className="pre-inspect-list-row"
                      onClick={() => handlePaperSuggestionAction('scan')}
                    >
                      <Smartphone size={14} className="pre-inspect-row-icon" />
                      <span>Scan your handwritten answers with camera</span>
                    </button>
                    {typedMatchingPaperCount === 0 && (
                      <button
                        type="button"
                        className="pre-inspect-list-row"
                        onClick={() => handlePaperSuggestionAction('browse_papers')}
                      >
                        <Library size={14} className="pre-inspect-row-icon" />
                        <span>Browse built-in past papers for model answers or mark schemes</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {preInspectSelectedPaperMismatch && (
            <div
              className="paper-action-error-banner paper-action-error-banner--prompt"
              role="alert"
              aria-live="polite"
            >
              <AlertTriangle size={15} className="paper-action-error-icon" />
              <div className="paper-action-error-body">
                <span className="paper-action-error-text">
                  Uploaded file looks like <strong>{preInspectSelectedPaperMismatch.detectedLabel}</strong>, which doesn&apos;t match your selected paper ({preInspectSelectedPaperMismatch.selectedLabel}).
                </span>
                {preInspectSelectedPaperMismatch.matchingCatalogKey && (
                  <button
                    type="button"
                    className="paper-action-upload-btn"
                    onClick={() => {
                      setSelectedPaper(preInspectSelectedPaperMismatch.matchingCatalogKey);
                      setPaperActionError(null);
                    }}
                  >
                    <span>Switch to {preInspectSelectedPaperMismatch.detectedLabel}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {paperActionError && (() => {
            const activeTargetPaper = selectedPaper || matchedPaper;
            const isMissingFullPaperPrompt = Boolean(
              mode === 'first-time' &&
              (isModelAnswerMode || isMarkingSchemeMode) &&
              activeTargetPaper &&
              metadata.paperMeta?.[activeTargetPaper]?.hasFullPaper === false &&
              attachedFilesList.length === 0
            );
            return (
              <div
                className={`paper-action-error-banner${isMissingFullPaperPrompt ? ' paper-action-error-banner--prompt' : ''}`}
                role={isMissingFullPaperPrompt ? 'status' : 'alert'}
                aria-live={isMissingFullPaperPrompt ? 'polite' : 'assertive'}
              >
                {isMissingFullPaperPrompt ? (
                  <UploadCloud size={15} className="paper-action-error-icon" />
                ) : (
                  <AlertCircle size={15} className="paper-action-error-icon" />
                )}
                <div className="paper-action-error-body">
                  <span className="paper-action-error-text">{paperActionError}</span>
                  {isMissingFullPaperPrompt && (
                    <button
                      type="button"
                      className="paper-action-upload-btn"
                      onClick={() => handleUploadClick()}
                    >
                      <Paperclip size={13} />
                      <span>Upload plain paper</span>
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="paper-action-error-dismiss"
                  onClick={() => setPaperActionError(null)}
                  title="Dismiss"
                  aria-label="Dismiss error"
                >
                  <X size={14} />
                </button>
              </div>
            );
          })()}

          <div
            className={`followup-single-line-container ${isCompactPill ? 'compact-pill' : ''} ${isExpanded ? 'expanded' : ''} ${isTextSendBlocked ? 'negative-credits' : ''} ${isDragging ? 'drag-over' : ''}`}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {isNegative && (
              <div className={`negative-credits-warning ${canUseGraceFollowUp ? 'grace-followup-info' : ''}`}>
                <span className="warning-icon">{canUseGraceFollowUp ? '💬' : '⚠️'}</span>
                <span>
                  {canUseGraceFollowUp
                    ? `Out of marking credits · ${graceFollowUpInfo.remaining} free follow-up question${graceFollowUpInfo.remaining === 1 ? '' : 's'} left on this paper.`
                    : mode === 'follow-up' && graceFollowUpInfo.isMarkedSession && graceFollowUpInfo.remaining === 0
                      ? `You've used all ${graceFollowUpInfo.limit} free follow-up questions on this paper. Please top up or upgrade to continue.`
                      : 'You have insufficient credits. Please top up or upgrade to continue.'}
                </span>
                <button
                  className="warning-action-btn"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    handleNegativeCreditsRedirect('chat_banner_topup');
                  }}
                >
                  Top Up
                </button>
              </div>
            )}

            {attachingProgress !== null && (
              <div className="composer-attaching-progress" role="status" aria-live="polite">
                <div className="composer-attaching-progress-row">
                  <Sparkles size={13} className="pre-inspect-spin" />
                  <span>
                    Preparing {attachingProgress.total === 1 ? 'file' : 'files'}… {attachingProgress.completed} / {attachingProgress.total}
                  </span>
                </div>
                <div className="composer-attaching-progress-track" aria-hidden="true">
                  <div
                    className="composer-attaching-progress-fill"
                    style={{
                      width: `${attachingProgress.total > 0 ? Math.min(100, Math.round((attachingProgress.completed / attachingProgress.total) * 100)) : 0}%`
                    }}
                  />
                </div>
              </div>
            )}

            {isExpanded && attachedFilesList.length >= 2 && (() => {
              const pdfCount = attachedFilesList.filter((f) => isPDF(f)).length;
              const photoCount = attachedFilesList.length - pdfCount;
              const isMixed = photoCount > 0 && pdfCount > 0;
              return (
                <div className="composer-attachments-header">
                  <span className="composer-attachments-count">
                    {isMixed ? (
                      <>
                        <strong>{attachedFilesList.length} files attached</strong>
                        <span className="composer-attachments-breakdown">
                          ({photoCount} {photoCount === 1 ? 'photo' : 'photos'} · {pdfCount} {pdfCount === 1 ? 'PDF' : 'PDFs'})
                        </span>
                      </>
                    ) : pdfCount === 0 ? (
                      <strong>{photoCount} photos attached</strong>
                    ) : (
                      <strong>{pdfCount} PDFs attached</strong>
                    )}
                  </span>
                  <button
                    type="button"
                    className="composer-attachments-clear-btn"
                    disabled={isProcessing}
                    onClick={(e) => {
                      e.stopPropagation();
                      removePreview();
                    }}
                  >
                    Clear all
                  </button>
                </div>
              );
            })()}

            {((mode === 'first-time' && selectedPaper && selectedPaperMeta) ||
              (isExpanded && ((previewImage || previewImages.length > 0) || (imageFile && isPDF(imageFile)) || (imageFiles.length > 0 && imageFiles.some(file => isPDF(file)))))) && (
              <div className="composer-attachments-strip">
                {mode === 'first-time' && selectedPaper && selectedPaperMeta && (
                  <div
                    className="attachment-tile paper-tile"
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      if (!isProcessing) {
                        setShowAutocomplete((prev) => !prev);
                      }
                    }}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !isProcessing) {
                        e.preventDefault();
                        setShowAutocomplete((prev) => !prev);
                      }
                    }}
                    title={`${selectedPaperMeta.title} · ${selectedPaperMeta.subtitle} (click to change paper)`}
                  >
                    <span className="attachment-tile-badge">PAPER</span>
                    <div className="attachment-tile-footer">
                      <span className="attachment-tile-title">
                        {selectedPaperMeta.board && selectedPaperMeta.code ? (
                          <>
                            <span className="attachment-tile-board">{selectedPaperMeta.board}</span>{' '}
                            <span className="attachment-tile-code">{selectedPaperMeta.code}</span>
                          </>
                        ) : (
                          selectedPaperMeta.title
                        )}
                      </span>
                      <span className="attachment-tile-sub">{selectedPaperMeta.subjectLine || selectedPaperMeta.subtitle}</span>
                      {selectedPaperMeta.seriesLine && (
                        <span className="attachment-tile-series">{selectedPaperMeta.seriesLine}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="attachment-tile-remove"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedPaper(null);
                      }}
                      title="Remove attached paper"
                    >
                      <X size={12} />
                    </button>
                  </div>
                )}

                {isExpanded && isMultiImage && imageFiles.map((file, index) => {
                  const fKey = `${file.name}:${file.size}:${file.lastModified}`;
                  const currentRole = fileRolesByKey[fKey] || 'student_work';
                  const roleLabel = currentRole === 'mark_scheme' ? 'Scheme' : currentRole === 'question_paper' ? 'Question' : 'Student';
                  const cycleRole = (e: React.MouseEvent) => {
                    e.stopPropagation();
                    const nextRole =
                      currentRole === 'student_work'
                        ? 'mark_scheme'
                        : currentRole === 'mark_scheme'
                          ? 'question_paper'
                          : 'student_work';
                    setFileRolesByKey((prev) => ({ ...prev, [fKey]: nextRole }));
                    manualFileRoleKeysRef.current.add(fKey);
                    setHasUserEditedFileRoles(true);
                  };
                  if (isPDF(file)) {
                    return (
                      <div key={`pdf-${index}`} className="attachment-tile pdf-tile has-role-pill" title={`${file.name} (click role pill to switch)`}>
                        <div className="attachment-tile-pdf-header">
                          <span className="attachment-tile-pdf-icon">
                            <FileText size={11} />
                          </span>
                          <span className="attachment-tile-badge">PDF</span>
                        </div>
                        <div className="attachment-tile-footer">
                          <span className="attachment-tile-filename">{file.name.replace(/\.pdf$/i, '')}</span>
                          <button
                            type="button"
                            className={`attachment-tile-role-pill role-${currentRole}`}
                            onClick={cycleRole}
                            title="Click to change file role"
                          >
                            {roleLabel}
                          </button>
                        </div>
                        <button
                          type="button"
                          className="attachment-tile-remove"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeImageAtIndex(index);
                          }}
                          title="Remove PDF"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  }
                  const imageIndex = imageFiles.slice(0, index).filter(f => !isPDF(f)).length;
                  const preview = previewImages[imageIndex];
                  return (
                    <div key={`img-${index}`} className="attachment-tile image-tile">
                      <img
                        src={preview}
                        alt={`Page ${index + 1}`}
                        className="attachment-tile-img"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveImageIndex(imageIndex);
                          setShowImageMode(true);
                        }}
                      />
                      <button
                        type="button"
                        className={`attachment-tile-role-pill is-overlay role-${currentRole}`}
                        onClick={cycleRole}
                        title="Click to change file role"
                      >
                        {roleLabel}
                      </button>
                      <button
                        type="button"
                        className="attachment-tile-remove"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeImageAtIndex(index);
                        }}
                        title="Remove image"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}

                {isExpanded && !isMultiImage && imageFile && isPDF(imageFile) && (() => {
                  const fKey = `${imageFile.name}:${imageFile.size}:${imageFile.lastModified}`;
                  const currentRole = fileRolesByKey[fKey] || 'student_work';
                  const roleLabel = currentRole === 'mark_scheme' ? 'Scheme' : currentRole === 'question_paper' ? 'Question' : 'Student';
                  const cycleRole = (e: React.MouseEvent) => {
                    e.stopPropagation();
                    const nextRole =
                      currentRole === 'student_work'
                        ? 'mark_scheme'
                        : currentRole === 'mark_scheme'
                          ? 'question_paper'
                          : 'student_work';
                    setFileRolesByKey((prev) => ({ ...prev, [fKey]: nextRole }));
                    manualFileRoleKeysRef.current.add(fKey);
                    setHasUserEditedFileRoles(true);
                  };
                  return (
                    <div className="attachment-tile pdf-tile has-role-pill" title={`${imageFile.name} (click role pill to switch)`}>
                      <div className="attachment-tile-pdf-header">
                        <span className="attachment-tile-pdf-icon">
                          <FileText size={11} />
                        </span>
                        <span className="attachment-tile-badge">PDF</span>
                      </div>
                      <div className="attachment-tile-footer">
                        <span className="attachment-tile-filename">{imageFile.name.replace(/\.pdf$/i, '')}</span>
                        <button
                          type="button"
                          className={`attachment-tile-role-pill role-${currentRole}`}
                          onClick={cycleRole}
                          title="Click to change file role"
                        >
                          {roleLabel}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="attachment-tile-remove"
                        onClick={(e) => {
                          e.stopPropagation();
                          removePreview();
                        }}
                        title="Remove PDF"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })()}

                {isExpanded && !isMultiImage && !(imageFile && isPDF(imageFile)) && previewImage && (() => {
                  const fKey = imageFile ? `${imageFile.name}:${imageFile.size}:${imageFile.lastModified}` : '';
                  const currentRole = (fKey && fileRolesByKey[fKey]) || 'student_work';
                  const roleLabel = currentRole === 'mark_scheme' ? 'Scheme' : currentRole === 'question_paper' ? 'Question' : 'Student';
                  const cycleRole = (e: React.MouseEvent) => {
                    e.stopPropagation();
                    if (!fKey) return;
                    const nextRole =
                      currentRole === 'student_work'
                        ? 'mark_scheme'
                        : currentRole === 'mark_scheme'
                          ? 'question_paper'
                          : 'student_work';
                    setFileRolesByKey((prev) => ({ ...prev, [fKey]: nextRole }));
                    manualFileRoleKeysRef.current.add(fKey);
                    setHasUserEditedFileRoles(true);
                  };
                  return (
                    <div className="attachment-tile image-tile">
                      <img
                        src={previewImage}
                        alt="Preview"
                        className="attachment-tile-img"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveImageIndex(0);
                          setShowImageMode(true);
                        }}
                      />
                      {imageFile && (
                        <button
                          type="button"
                          className={`attachment-tile-role-pill is-overlay role-${currentRole}`}
                          onClick={cycleRole}
                          title="Click to change file role"
                        >
                          {roleLabel}
                        </button>
                      )}
                      <button
                        type="button"
                        className="attachment-tile-remove"
                        onClick={(e) => {
                          e.stopPropagation();
                          removePreview();
                        }}
                        title="Remove image"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })()}
              </div>
            )}
            <div className="followup-controls-row">
              <div className="followup-text-wrapper">
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={chatInput}
                  onChange={handleInputChange}
                  onKeyPress={handleKeyPress}
                  onPaste={handlePaste}
                  placeholder={
                    isProcessing
                      ? "AI is processing..."
                      : mode === 'follow-up'
                        ? "Ask a follow-up question about your marks..."
                        : (isModelAnswerMode || isMarkingSchemeMode) && attachedFilesList.length > 0
                          ? "Plain paper attached — press Enter or click ↑..."
                          : (isModelAnswerMode || isMarkingSchemeMode) &&
                              (selectedPaper || matchedPaper) &&
                              metadata.paperMeta?.[selectedPaper || matchedPaper || '']?.hasFullPaper === false
                            ? "Upload or drop the plain full exam paper (PDF or photos)..."
                            : selectedPaper && isModelAnswerMode
                              ? "Press Enter or click ↑ to generate model answer..."
                              : selectedPaper && isMarkingSchemeMode
                                ? "Press Enter or click ↑ to explain mark scheme..."
                                : selectedPaper && !(imageFile || imageFiles.length > 0)
                                  ? (paperSuggestionDismissed
                                      ? "Upload your answers to mark, or choose an action below..."
                                      : "Upload your answers to mark, or choose an action above...")
                                  : isModelAnswerMode
                                    ? "Search or select a past paper (e.g. 1MA1/2H, 8700/1)..."
                                    : isMarkingSchemeMode
                                      ? "Search or select a past paper (e.g. 1MA1/2H, 8700/1)..."
                                      : (imageFile || imageFiles.length > 0)
                                        ? getComposerPlaceholder()
                                        : "Drop a paper or enter a code..."
                  }
                  disabled={isProcessing}
                  className="followup-text-input"
                />
                {fileSizeWarning && (
                  <div className="input-validation-message">
                    <span className="warning-icon">⚠️</span>
                    <span>{fileSizeWarning}</span>
                  </div>
                )}
                {showValidationWarning && (
                  <div className="input-validation-message">
                    <span className="warning-icon">⚠️</span>
                    <span>
                      {(() => {
                        switch (validationMessageType) {
                          case 'too_generic':
                            return 'Please select a specific paper from Past Papers or enter a paper code (e.g. 8700/1, 1MA1/2H).';
                          case 'ambiguous_tier':
                            return 'Multiple papers found. Please specify the tier (e.g., Higher or Foundation).';
                          case 'ambiguous_series':
                            return 'Multiple papers found. Please specify the year/series (e.g., June 2022).';
                          case 'ambiguous_both':
                            return 'Multiple papers found. Please select a specific paper from Past Papers.';
                          case 'missing_full_paper':
                            return "Full question paper isn't in our library yet — upload the plain full exam paper (PDF or photos) to generate model answers or explain the official mark scheme.";
                          case 'not_found':
                          default:
                            return 'Please select a valid exam paper to continue';
                        }
                      })()}
                    </span>
                  </div>
                )}
              </div>
              <div className="followup-buttons-row">
                <div className="followup-left-buttons">
                  {mode === 'first-time' ? (
                    <>
                    <div className="plus-menu-anchor" ref={plusMenuRef}>
                      <button
                        type="button"
                        className={`followup-upload-button add-files-btn plus-menu-trigger ${showPlusMenu ? 'open' : ''} ${isNegative ? 'disabled' : ''}`}
                        onClick={() => {
                          if (isNegative) {
                            handleNegativeCreditsRedirect('plus_menu_blocked');
                            return;
                          }
                          if (!showPlusMenu) {
                            const rect = plusMenuRef.current?.getBoundingClientRect();
                            const spaceBelow = rect ? window.innerHeight - rect.bottom : 400;
                            setPlusMenuOpenUpward(spaceBelow < 300);
                            trackFunnelEvent('plus_menu_opened', { mode }, user?.uid || null);
                          }
                          setShowPlusMenu((prev) => !prev);
                        }}
                        disabled={isProcessing || isNegative}
                        title={
                          isNegative
                            ? "You have exhausted your credits. Please top up to continue."
                            : "Upload files, scan, browse past papers, or switch modes"
                        }
                        aria-expanded={showPlusMenu}
                        aria-haspopup="menu"
                      >
                        <span className="btn-icon plus-menu-icon">
                          <Plus size={20} />
                        </span>
                      </button>

                      {showPlusMenu && (
                        <div className={`plus-dropdown-menu ${plusMenuOpenUpward ? 'open-upward' : ''}`} role="menu">
                          <button
                            type="button"
                            className="plus-dropdown-item"
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              if (!(isModelAnswerMode || isMarkingSchemeMode)) {
                                setIsModelAnswerMode(false);
                                setIsMarkingSchemeMode(false);
                              }
                              handleUploadClick();
                            }}
                          >
                            <Paperclip size={16} className="plus-dropdown-icon" />
                            <span className="plus-dropdown-text">
                              <span className="plus-dropdown-label">Upload files</span>
                              <span className="plus-dropdown-hint">PDF or photos · Mark scheme optional &amp; free</span>
                            </span>
                          </button>

                          <button
                            type="button"
                            className="plus-dropdown-item"
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              setIsModelAnswerMode(false);
                              setIsMarkingSchemeMode(false);
                              const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
                              if (isMobile) {
                                handleOpenCameraHandoff();
                              } else {
                                trackFunnelEvent('mobile_qr_modal_opened', { source: 'plus_menu' }, user?.uid || null);
                                setIsMobileUploadOpen(true);
                              }
                            }}
                          >
                            <Smartphone size={16} className="plus-dropdown-icon" />
                            <span className="plus-dropdown-text">
                              <span className="plus-dropdown-label">Scan with Camera</span>
                            </span>
                          </button>

                          <button
                            type="button"
                            className={`plus-dropdown-item ${showAutocomplete ? 'active' : ''}`}
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              setShowAutocomplete((prev) => {
                                if (!prev) {
                                  trackFunnelEvent('past_papers_opened', { source: 'plus_menu' }, user?.uid || null);
                                }
                                return !prev;
                              });
                            }}
                          >
                            <Library size={16} className="plus-dropdown-icon" />
                            <span className="plus-dropdown-text">
                              <span className="plus-dropdown-label">Past Papers</span>
                            </span>
                            {showAutocomplete && <Check size={14} className="plus-dropdown-check" />}
                          </button>

                          <div className="plus-dropdown-divider" />

                          <button
                            type="button"
                            className={`plus-dropdown-item ${isModelAnswerMode ? 'active' : ''}`}
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              const newVal = !isModelAnswerMode;
                              if (newVal) {
                                const missingErr = getMissingFullPaperError('model_answer', selectedPaper || matchedPaper);
                                if (missingErr && attachedFilesList.length === 0) {
                                  if (!selectedPaper && matchedPaper) {
                                    setSelectedPaper(matchedPaper);
                                    setChatInput('');
                                  }
                                  setIsMarkingSchemeMode(false);
                                  setIsModelAnswerMode(true);
                                  setPaperActionError(missingErr);
                                  return;
                                }
                              }
                              setPaperActionError(null);
                              setIsModelAnswerMode(newVal);
                              if (newVal) {
                                setIsMarkingSchemeMode(false);
                                if (!selectedPaper) setShowAutocomplete(true);
                                inputRef.current?.focus();
                              }
                            }}
                          >
                            <Sparkles size={16} className="plus-dropdown-icon" />
                            <span className="plus-dropdown-text">
                              <span className="plus-dropdown-label">Generate Model Answer</span>
                            </span>
                            {isModelAnswerMode && <Check size={14} className="plus-dropdown-check" />}
                          </button>

                          <button
                            type="button"
                            className={`plus-dropdown-item ${isMarkingSchemeMode ? 'active' : ''}`}
                            role="menuitem"
                            onClick={() => {
                              setShowPlusMenu(false);
                              const newVal = !isMarkingSchemeMode;
                              if (newVal) {
                                const missingErr = getMissingFullPaperError('marking_scheme', selectedPaper || matchedPaper);
                                if (missingErr && attachedFilesList.length === 0) {
                                  if (!selectedPaper && matchedPaper) {
                                    setSelectedPaper(matchedPaper);
                                    setChatInput('');
                                  }
                                  setIsModelAnswerMode(false);
                                  setIsMarkingSchemeMode(true);
                                  setPaperActionError(missingErr);
                                  return;
                                }
                              }
                              setPaperActionError(null);
                              setIsMarkingSchemeMode(newVal);
                              if (newVal) {
                                setIsModelAnswerMode(false);
                                if (!selectedPaper) setShowAutocomplete(true);
                                inputRef.current?.focus();
                              }
                            }}
                          >
                            <BookOpen size={16} className="plus-dropdown-icon" />
                            <span className="plus-dropdown-text">
                              <span className="plus-dropdown-label">Explain Mark Scheme</span>
                            </span>
                            {isMarkingSchemeMode && <Check size={14} className="plus-dropdown-check" />}
                          </button>
                        </div>
                      )}
                    </div>

                    {showActionPill && (
                      <div className="composer-mode-pill-anchor" ref={qpMenuRef}>
                        <button
                          type="button"
                          className={`composer-mode-pill${showQpMenu ? ' open' : ''}`}
                          onClick={() => {
                            if (!showQpMenu) {
                              const rect = qpMenuRef.current?.getBoundingClientRect();
                              const spaceBelow = rect ? window.innerHeight - rect.bottom : 400;
                              setQpMenuOpenUpward(spaceBelow < 220);
                            }
                            setShowQpMenu((prev) => !prev);
                          }}
                          aria-haspopup="menu"
                          aria-expanded={showQpMenu}
                          aria-label="Action"
                        >
                          {effectiveQpAction === 'mark' && (
                            <>
                              <Pencil size={13} className="composer-mode-pill-icon" />
                              <span className="composer-mode-pill-label">Mark paper</span>
                            </>
                          )}
                          {effectiveQpAction === 'model_answer' && (
                            <>
                              <Sparkles size={13} className="composer-mode-pill-icon" />
                              <span className="composer-mode-pill-label">Model answers</span>
                            </>
                          )}
                          {effectiveQpAction === 'explain_ms' && (
                            <>
                              <BookOpen size={13} className="composer-mode-pill-icon" />
                              <span className="composer-mode-pill-label">Explain mark scheme</span>
                            </>
                          )}
                          <ChevronDown size={13} className="composer-mode-pill-chevron" />
                        </button>

                        {showQpMenu && (
                          <div className={`plus-dropdown-menu${qpMenuOpenUpward ? ' open-upward' : ''}`} role="menu">
                            <button
                              type="button"
                              className={`plus-dropdown-item${effectiveQpAction === 'mark' ? ' active' : ''}`}
                              role="menuitem"
                              onClick={() => {
                                setQpAction('mark');
                                setShowQpMenu(false);
                              }}
                            >
                              <Pencil size={15} className="plus-dropdown-icon" />
                              <span className="plus-dropdown-text">
                                <span className="plus-dropdown-label">Mark paper</span>
                              </span>
                              {effectiveQpAction === 'mark' && <Check size={14} className="plus-dropdown-check" />}
                            </button>

                            <button
                              type="button"
                              className={`plus-dropdown-item${effectiveQpAction === 'model_answer' ? ' active' : ''}`}
                              role="menuitem"
                              onClick={() => {
                                setQpAction('model_answer');
                                setShowQpMenu(false);
                              }}
                            >
                              <Sparkles size={15} className="plus-dropdown-icon" />
                              <span className="plus-dropdown-text">
                                <span className="plus-dropdown-label">Model answers</span>
                              </span>
                              {effectiveQpAction === 'model_answer' && <Check size={14} className="plus-dropdown-check" />}
                            </button>

                            {hasQpMarkScheme && (
                              <button
                                type="button"
                                className={`plus-dropdown-item${effectiveQpAction === 'explain_ms' ? ' active' : ''}`}
                                role="menuitem"
                                onClick={() => {
                                  setQpAction('explain_ms');
                                  setShowQpMenu(false);
                                }}
                              >
                                <BookOpen size={15} className="plus-dropdown-icon" />
                                <span className="plus-dropdown-text">
                                  <span className="plus-dropdown-label">Explain mark scheme</span>
                                </span>
                                {effectiveQpAction === 'explain_ms' && <Check size={14} className="plus-dropdown-check" />}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {!isProcessing && (imageFile || imageFiles.length > 0) && (!showActionPill || effectiveQpAction === 'mark') && (
                      <div className="quick-instruction-chips">
                        {[
                          { label: 'Strict', phrase: 'Mark strictly.' },
                          { label: 'Attempted only', phrase: 'Only mark attempted questions.' }
                        ].map(({ label, phrase }) => {
                          const isActive = chatInput.toLowerCase().includes(phrase.toLowerCase().replace(/\.$/, ''));
                          return (
                            <button
                              key={label}
                              type="button"
                              aria-pressed={isActive}
                              className={`quick-instruction-chip${isActive ? ' is-active' : ''}`}
                              onClick={() => {
                                setChatInput((prev) => {
                                  const clean = prev.trim();
                                  const regex = new RegExp(`\\s*${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
                                  if (regex.test(clean)) {
                                    return clean.replace(regex, '').trim();
                                  }
                                  return clean ? `${clean} ${phrase}` : phrase;
                                });
                              }}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {showInlineExamPill && activeExamLabel && (
                      <span className="inline-mode-pill inline-mode-pill--exam" title={activeExamLabel}>
                        <Sparkles size={13} className="inline-mode-pill-icon" />
                        <span className="inline-mode-pill-label">{activeExamLabel}</span>
                        <button
                          type="button"
                          className="inline-mode-pill-remove"
                          onClick={() => {
                            clearLandingExamContext();
                            setSelectedQualification(null);
                            setSelectedBoard(null);
                            setSelectedSubject(null);
                            setUnmatchedLandingExamLabel(null);
                          }}
                          title="Clear exam filter"
                          aria-label="Clear exam filter"
                        >
                          <X size={12} />
                        </button>
                      </span>
                    )}

                    {isModelAnswerMode && (
                      <span className="inline-mode-pill">
                        <Sparkles size={14} />
                        <span>Model Answer</span>
                        <button
                          type="button"
                          className="inline-mode-pill-remove"
                          onClick={() => setIsModelAnswerMode(false)}
                          title="Exit Model Answer mode"
                        >
                          <X size={12} />
                        </button>
                      </span>
                    )}

                    {isMarkingSchemeMode && (
                      <span className="inline-mode-pill">
                        <BookOpen size={14} />
                        <span>Mark Scheme</span>
                        <button
                          type="button"
                          className="inline-mode-pill-remove"
                          onClick={() => setIsMarkingSchemeMode(false)}
                          title="Exit Mark Scheme mode"
                        >
                          <X size={12} />
                        </button>
                      </span>
                    )}
                  </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={`followup-upload-button add-files-btn ${isNegative ? 'disabled' : ''}`}
                        onClick={handleUploadClick}
                        disabled={isProcessing || isNegative}
                        title={
                          isNegative
                            ? "Out of credits — top up to upload or mark new papers"
                            : "Upload PDF or photos · Mark scheme optional (free, doesn't count toward page limit)"
                        }
                      >
                        <span className="btn-icon"><Plus size={16} /></span>
                        <span className="btn-text">Add Files</span>
                      </button>

                      <button
                        type="button"
                        className={`followup-upload-button mobile-scan-btn scan-camera-btn ${isNegative ? 'disabled' : ''}`}
                        onClick={() => {
                          if (isNegative) {
                            handleNegativeCreditsRedirect('camera_button_blocked');
                            return;
                          }
                          const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
                          if (isMobile) {
                            handleOpenCameraHandoff();
                          } else {
                            setIsMobileUploadOpen(true);
                          }
                        }}
                        disabled={isProcessing || isNegative}
                        title={isNegative ? "Out of credits — top up to upload or mark new papers" : "Scan from Mobile"}
                      >
                        <span className="btn-icon"><Smartphone size={16} /></span>
                        <span className="btn-text">Scan with Camera</span>
                      </button>

                      {!isMarkingSchemeMode && (
                        <button
                          type="button"
                          className={`followup-upload-button mode-toggle-btn model-answer-btn ${isModelAnswerMode ? 'active' : ''} ${isNegative ? 'disabled' : ''}`}
                          onClick={() => {
                            if (isNegative) {
                              handleNegativeCreditsRedirect('mode_toggle_blocked');
                              return;
                            }
                            const newVal = !isModelAnswerMode;
                            if (newVal) {
                              const missingErr = getMissingFullPaperError('model_answer', selectedPaper || matchedPaper);
                              if (missingErr && attachedFilesList.length === 0) {
                                if (!selectedPaper && matchedPaper) {
                                  setSelectedPaper(matchedPaper);
                                  setChatInput('');
                                }
                                setIsMarkingSchemeMode(false);
                                setIsModelAnswerMode(true);
                                setPaperActionError(missingErr);
                                return;
                              }
                            }
                            setPaperActionError(null);
                            setIsModelAnswerMode(newVal);
                            if (newVal) setIsMarkingSchemeMode(false);
                          }}
                          disabled={isProcessing || isNegative}
                          title={isNegative ? "You have exhausted your credits. Please top up to continue." : (isModelAnswerMode ? "Switch to Normal Mode" : "Generate Model Answer")}
                        >
                          <span className="btn-icon"><Sparkles size={15} /></span>
                          <span className="btn-text">Generate Model Answer</span>
                        </button>
                      )}

                      {!isModelAnswerMode && (
                        <button
                          type="button"
                          className={`followup-upload-button mode-toggle-btn marking-scheme-btn ${isMarkingSchemeMode ? 'active' : ''} ${isNegative ? 'disabled' : ''}`}
                          onClick={() => {
                            if (isNegative) {
                              handleNegativeCreditsRedirect('mode_toggle_blocked');
                              return;
                            }
                            const newVal = !isMarkingSchemeMode;
                            if (newVal) {
                              const missingErr = getMissingFullPaperError('marking_scheme', selectedPaper || matchedPaper);
                              if (missingErr && attachedFilesList.length === 0) {
                                if (!selectedPaper && matchedPaper) {
                                  setSelectedPaper(matchedPaper);
                                  setChatInput('');
                                }
                                setIsModelAnswerMode(false);
                                setIsMarkingSchemeMode(true);
                                setPaperActionError(missingErr);
                                return;
                              }
                            }
                            setPaperActionError(null);
                            setIsMarkingSchemeMode(newVal);
                            if (newVal) setIsModelAnswerMode(false);
                          }}
                          disabled={isProcessing || isNegative}
                          title={isNegative ? "You have exhausted your credits. Please top up to continue." : (isMarkingSchemeMode ? "Switch to Normal Mode" : "Explain Mark Scheme")}
                        >
                          <span className="btn-icon"><BookOpen size={15} /></span>
                          <span className="btn-text">Explain Mark Scheme</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
                <div className="followup-right-buttons">
                  {/* 👇 Disable model selection if session exists and has messages (model cannot be changed after session creation) */}
                  <ModelSelector
                    selectedModel={selectedModel}
                    onModelChange={handleModelSelection}
                    disabled={isProcessing || (currentSession && currentSession.messages && currentSession.messages.length > 0)}
                    size={mode === 'first-time' ? 'main' : 'small'}
                    dropdownDirection={mode === 'first-time' ? 'down' : 'up'}
                    onError={handleError}
                  />
                  {/* 👇 FIX 2: Added the required `onError` prop. */}
                  {/* 👇 SendButton disabled logic updated to check combinedInput */}
                  <SendButton
                    onClick={() => handleSendClick()}
                    disabled={!canSend || isTextSendBlocked}
                    loading={isProcessing}
                    variant={(imageFile || imageFiles.length > 0) && !isInvalidPreInspect ? 'success' : 'primary'}
                    size={mode === 'first-time' ? 'main' : 'small'}
                    onError={handleError}
                  />
                </div>
              </div>
            </div>

            {mode === 'first-time' && matchedPaper && paperSuggestionDismissed && !(imageFile || imageFiles.length > 0) && !isModelAnswerMode && !isMarkingSchemeMode && (
              <div className="composer-bottom-action-strip">
                <button
                  type="button"
                  className="composer-strip-btn primary"
                  onClick={() => handlePaperSuggestionAction('upload')}
                  disabled={isProcessing || isNegative}
                >
                  <Paperclip size={14} />
                  <span>Upload Answers</span>
                </button>

                <button
                  type="button"
                  className="composer-strip-btn"
                  onClick={() => handlePaperSuggestionAction('scan')}
                  disabled={isProcessing || isNegative}
                >
                  <Smartphone size={14} />
                  <span>Scan</span>
                </button>

                <button
                  type="button"
                  className="composer-strip-btn"
                  onClick={() => handlePaperSuggestionAction('model_answer')}
                  disabled={isProcessing || isNegative}
                >
                  <Sparkles size={14} />
                  <span>Model Answer</span>
                </button>

                <button
                  type="button"
                  className="composer-strip-btn"
                  onClick={() => handlePaperSuggestionAction('marking_scheme')}
                  disabled={isProcessing || isNegative}
                >
                  <BookOpen size={14} />
                  <span>Explain Mark Scheme</span>
                </button>
              </div>
            )}
          </div>

          {showColdStarterList && (
            <div className="gemini-starter-list" aria-label="Quick actions">
              <button
                type="button"
                className="gemini-starter-item"
                onClick={() => handlePaperSuggestionAction('upload')}
              >
                <Paperclip size={15} className="gemini-starter-icon" />
                <span className="gemini-starter-text">
                  {unmatchedLandingExamLabel
                    ? `Upload ${unmatchedLandingExamLabel} paper & mark scheme`
                    : 'Upload paper (PDF or photos)'}
                </span>
              </button>
              <button
                type="button"
                className="gemini-starter-item"
                onClick={() => handlePaperSuggestionAction('scan')}
              >
                <Smartphone size={15} className="gemini-starter-icon" />
                <span className="gemini-starter-text">Scan with camera</span>
              </button>
              <button
                type="button"
                className="gemini-starter-item"
                onClick={() => handlePaperSuggestionAction('browse_papers')}
              >
                <Library size={15} className="gemini-starter-icon" />
                <span className="gemini-starter-text">
                  {activeExamLabel
                    ? `Browse ${activeExamLabel} past papers`
                    : 'Browse past papers'}
                </span>
              </button>
            </div>
          )}

          {mode === 'first-time' && !showAutocomplete && (isModelAnswerMode || isMarkingSchemeMode) && canSend && (
            <div className="composer-below-section">
              <p className="composer-capability-note">
                {attachedFilesList.length > 0
                  ? `Ready — press Enter or click ↑ to ${isModelAnswerMode ? 'generate model answers' : 'explain mark scheme'} (we'll also add this paper to our library)`
                  : `Ready — press Enter or click ↑ to ${isModelAnswerMode ? 'generate model answer' : 'explain mark scheme'}`}
              </p>
            </div>
          )}
        </div>
      </div>

      <input ref={fileInputRef} id="unified-file-input" type="file" accept={FILE_CONSTRAINTS.ACCEPT_ATTR} multiple onChange={handleFileChange} style={{ display: 'none' }} disabled={isProcessing || isNegative} />

      <MobileUploadModal
        isOpen={isMobileUploadOpen}
        onClose={() => setIsMobileUploadOpen(false)}
        onImageReceived={handleMobileImages}
        sessionIdProp={mobileSessionId}
        onSessionCreated={setMobileSessionId}
      />

      {showHandoff && (
        <FileHandoff
          initialType={handoffType}
          onFilesSelected={(files) => processFiles(files)}
          onClose={() => {
            setShowHandoff(false);
            setHandoffType(null);
          }}
          onOpenCamera={handleOpenCameraHandoff}
        />
      )}

      {/* Enterprise Upgrade Modal */}
      <ConfirmationModal
        isOpen={showUpgradeModal}
        onClose={() => setShowUpgradeModal(false)}
        onConfirm={() => {
          setShowUpgradeModal(false);
          navigate('/pricing', { state: { fromApp: true, source: 'model_picker_modal' } });
        }}
        title="Upgrade Plan"
        message="Custom model selection is available on Pro and Ultra plans. Would you like to upgrade now and unlock all powerful AI models?"
        confirmText="View Plans"
        cancelText="Maybe Later"
        variant="primary"
      />

      {/* Render Image Mode Modal */}
      {showImageMode && (
        <ImageModeModal
          isOpen={showImageMode}
          images={(isMultiImage ? previewImages : (previewImage ? [previewImage] : [])).map((src, idx) => ({
            id: `preview-${idx}`,
            src,
            filename: `preview-${idx}.jpg`,
            messageId: 'preview',
            messageRole: 'user',
            messageType: 'preview',
            alt: 'Preview Image'
          }))}
          initialImageIndex={activeImageIndex}
          onClose={() => setShowImageMode(false)}
        />
      )}

      {/* Model Answer / Marking Scheme Confirmation Modal */}
      {(() => {
        const isMarkScheme = pendingConfirmationMode === 'markingscheme' || isMarkingSchemeMode;
        const modalResolvedPaper =
          selectedPaper ||
          (pendingModelAnswerPaper && !isMetadataLoading
            ? (() => {
                const m = getMatchingPapers(pendingModelAnswerPaper);
                return m.length === 1 ? m[0] : null;
              })()
            : null);
        const modalPaperMeta = modalResolvedPaper ? parsePaperCardMeta(modalResolvedPaper) : null;
        const modalPm = modalResolvedPaper ? metadata.paperMeta?.[modalResolvedPaper] : null;
        const modalCleanLabel = modalResolvedPaper
          ? (() => {
              if (modalPm) {
                const shortBoard = /^pearson\s+edexcel$/i.test(modalPm.board || '')
                  ? 'Edexcel'
                  : /^wjec\s+eduqas$/i.test(modalPm.board || '')
                    ? 'Eduqas'
                    : (modalPm.board || '').trim();
                const subjectLabel = normalizeSubjectName(modalPm.subject || getPaperSubject(modalResolvedPaper));
                const primary = [shortBoard, subjectLabel, modalPm.code].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
                const secondary = [modalPm.series, modalPm.tier].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
                return primary && secondary ? `${primary} · ${secondary}` : (primary || modalResolvedPaper);
              }
              return modalPaperMeta
                ? `${modalPaperMeta.title} (${modalPaperMeta.subtitle})`
                : modalResolvedPaper;
            })()
          : undefined;
        const modalPaperLabel = modalPaperMeta
          ? `${modalPaperMeta.title} (${modalPaperMeta.subtitle})`
          : pendingModelAnswerPaper;

        return (
          <ConfirmationModal
            isOpen={showModelAnswerConfirmation}
            onClose={() => {
              if (!selectedPaper && modalResolvedPaper) {
                setSelectedPaper(modalResolvedPaper);
                if (pendingModelAnswerPaper) {
                  setChatInput((prev) =>
                    prev.trim().toLowerCase() === pendingModelAnswerPaper.trim().toLowerCase() ? '' : prev
                  );
                }
              }
              setIsModelAnswerMode(false);
              setIsMarkingSchemeMode(false);
              setShowModelAnswerConfirmation(false);
              setPendingModelAnswerPaper(null);
              setPendingConfirmationMode?.(null);
            }}
            onConfirm={() => {
              if (pendingModelAnswerPaper) {
                const extraOpts = {
                  ...(modalPm?.paperDocId ? { paperDocId: modalPm.paperDocId } : {}),
                  ...(modalPm?.schemeDocId ? { schemeDocId: modalPm.schemeDocId } : {}),
                };
                if (isMarkScheme) {
                  (onExplainMarkingScheme as any)(pendingModelAnswerPaper, modalCleanLabel, [], extraOpts);
                } else {
                  (onGenerateModelAnswer as any)(pendingModelAnswerPaper, modalCleanLabel, [], extraOpts);
                }
              }
              setSelectedPaper(null);
              setChatInput('');
              setShowModelAnswerConfirmation(false);
              setPendingModelAnswerPaper(null);
              setPendingConfirmationMode?.(null);
            }}
            title={isMarkScheme ? "Explain Marking Scheme" : "Generate Model Answers"}
            message={isMarkScheme
              ? `Would you like to explain the marking scheme for "${modalPaperLabel}"? This will consume credits for AI processing.`
              : `Would you like to generate model answers for "${modalPaperLabel}"? This will consume credits for AI processing.`
            }
            confirmText={isMarkScheme ? "Explain" : "Generate"}
            cancelText="Cancel"
            variant="primary"
          />
        );
      })()}
    </>
  );
};

export default UnifiedChatInput;