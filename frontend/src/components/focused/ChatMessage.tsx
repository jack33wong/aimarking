/**
 * Focused ChatMessage Component (TypeScript)
 * This is the definitive version with fixes for all rendering and state bugs.
 */
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import './ChatMessage.css';
import YourWorkSection from './YourWorkSection';
import { Brain, ChevronDown, ChevronUp, FileText, Lock, Paperclip, RefreshCw, Sparkles, ThumbsUp, ThumbsDown, Upload } from 'lucide-react';
import MarkingFeedbackModal from '../modals/MarkingFeedbackModal';
import EventManager, { EVENT_TYPES } from '../../utils/eventManager';
import { useAuth } from '../../contexts/AuthContext';
import { useMarkingPage } from '../../contexts/MarkingPageContext';
import { useTelemetry } from '../../hooks/useTelemetry';
import {
  isUserMessage,
  hasImage,
  getMessageDisplayText,
  getMessageTimestamp
} from '../../utils/messageUtils.js';
import {
  isAnnotatedImageMessage
} from '../../utils/sessionUtils';
import { useDropdownState } from '../../hooks/useDropdownState';
import ExamPaperTab from '../marking/ExamPaperTab';
import SuggestedFollowUpButtons from '../marking/SuggestedFollowUpButtons';
import PerformanceSummaryPanel from '../marking/PerformanceSummaryPanel';
import { FollowUpRectificationPanel } from '../marking/FollowUpRectificationPanel';
import ImageModeModal from '../common/ImageModeModal';
import SimpleImageGallery from '../common/SimpleImageGallery';
import { getSessionImages, findImageIndex } from '../../utils/imageCollectionUtils';
import { engagementTracker } from '../../utils/engagementTracker';
import { resolveEffectiveMessageContextQuestionId } from '../../utils/globalPaperQuery';
import './ChatMessage.css';
import '../common/SimpleImageGallery.css';
import type { UnifiedMessage } from '../../types';

function getWeightedStepRange(totalSteps: number, currentIdx: number): { start: number; end: number; tauSec: number } {
  const clampedIdx = Math.max(0, Math.min(currentIdx, Math.max(totalSteps - 1, 0)));

  if (totalSteps === 8) {
    const ranges: Array<[number, number, number]> = [
      [5, 8, 3],
      [8, 16, 5],
      [16, 25, 5],
      [25, 42, 10],
      [42, 48, 4],
      [48, 52, 3],
      [52, 88, 22],
      [88, 96, 6],
    ];
    const [start, end, tauSec] = ranges[clampedIdx] || [88, 96, 6];
    return { start, end, tauSec };
  }

  if (totalSteps === 3) {
    const ranges: Array<[number, number, number]> = [
      [10, 18, 2],
      [18, 28, 2],
      [28, 94, 16],
    ];
    const [start, end, tauSec] = ranges[clampedIdx] || [28, 94, 16];
    return { start, end, tauSec };
  }

  if (totalSteps === 4) {
    const ranges: Array<[number, number, number]> = [
      [10, 18, 3],
      [18, 30, 4],
      [30, 88, 18],
      [88, 96, 5],
    ];
    const [start, end, tauSec] = ranges[clampedIdx] || [88, 96, 5];
    return { start, end, tauSec };
  }

  if (totalSteps <= 1) {
    return { start: 18, end: 90, tauSec: 8 };
  }

  const stepWidth = 86 / totalSteps;
  const start = Math.round(8 + clampedIdx * stepWidth);
  const end = Math.min(95, Math.round(8 + (clampedIdx + 1) * stepWidth));
  const tauSec = clampedIdx === totalSteps - 1 ? 14 : 6;
  return { start, end, tauSec };
}

const ThinkingProgressBar: React.FC<{ progressData: any }> = ({ progressData }) => {
  const totalSteps = Array.isArray(progressData?.allSteps) && progressData.allSteps.length > 0
    ? progressData.allSteps.length
    : 1;
  const currentIdx = typeof progressData?.currentStepIndex === 'number'
    ? Math.max(0, progressData.currentStepIndex)
    : 0;
  const isComplete = Boolean(progressData?.isComplete);

  const { start, end, tauSec } = getWeightedStepRange(totalSteps, currentIdx);
  const stepEnteredAtRef = useRef<number>(Date.now());
  const lastStepIdxRef = useRef<number>(currentIdx);
  const maxPercentRef = useRef<number>(start);
  const [displayPercent, setDisplayPercent] = useState<number>(isComplete ? 100 : start);

  useEffect(() => {
    if (isComplete) {
      maxPercentRef.current = 100;
      setDisplayPercent(100);
      return;
    }

    if (lastStepIdxRef.current !== currentIdx) {
      lastStepIdxRef.current = currentIdx;
      stepEnteredAtRef.current = Date.now();
    }

    const computeNext = () => {
      const elapsedSec = (Date.now() - stepEnteredAtRef.current) / 1000;
      const eased = Math.round(start + (end - start) * (1 - Math.exp(-elapsedSec / tauSec)));
      const monotonic = Math.max(maxPercentRef.current, Math.min(end, eased));
      maxPercentRef.current = monotonic;
      setDisplayPercent(monotonic);
    };

    computeNext();
    const timer = window.setInterval(computeNext, 1000);
    return () => window.clearInterval(timer);
  }, [currentIdx, start, end, tauSec, isComplete]);

  if (isComplete) return null;

  return (
    <div
      className="thinking-progress-pill"
      role="progressbar"
      aria-valuenow={displayPercent}
      aria-valuemin={0}
      aria-valuemax={100}
      title={`${displayPercent}% (Step ${Math.min(currentIdx + 1, totalSteps)} of ${totalSteps})`}
    >
      <div
        className="thinking-progress-pill-fill"
        style={{ width: `${displayPercent}%` }}
      />
    </div>
  );
};

export function formatThinkingElapsedTime(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(totalSeconds));
  if (safeSec < 60) {
    return `${safeSec}s`;
  }
  const mins = Math.floor(safeSec / 60);
  const rem = safeSec % 60;
  return `${mins}m ${rem}s`;
}

function parseStartTimestampMs(ts: unknown): number | null {
  if (!ts) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts instanceof Date && Number.isFinite(ts.getTime())) return ts.getTime();
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const ThinkingElapsedTime: React.FC<{
  isComplete: boolean;
  startedAt?: unknown;
  processingTimeMs?: number;
}> = ({ isComplete, startedAt, processingTimeMs }) => {
  const startMsRef = useRef<number>(parseStartTimestampMs(startedAt) ?? Date.now());
  const wasLiveRef = useRef<boolean>(!isComplete);

  const [elapsedSec, setElapsedSec] = useState<number>(() => {
    if (isComplete) {
      if (typeof processingTimeMs === 'number' && processingTimeMs > 0) {
        return Math.max(1, Math.round(processingTimeMs / 1000));
      }
      return -1;
    }
    return Math.max(0, Math.floor((Date.now() - startMsRef.current) / 1000));
  });

  useEffect(() => {
    if (!isComplete) {
      wasLiveRef.current = true;
      const parsed = parseStartTimestampMs(startedAt);
      if (parsed !== null) {
        startMsRef.current = parsed;
      }

      const updateElapsed = () => {
        setElapsedSec(Math.max(0, Math.floor((Date.now() - startMsRef.current) / 1000)));
      };

      updateElapsed();
      const timer = window.setInterval(updateElapsed, 1000);
      return () => window.clearInterval(timer);
    }

    if (typeof processingTimeMs === 'number' && processingTimeMs > 0) {
      setElapsedSec(Math.max(1, Math.round(processingTimeMs / 1000)));
    } else if (wasLiveRef.current) {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startMsRef.current) / 1000)));
    }
  }, [isComplete, startedAt, processingTimeMs]);

  if (elapsedSec < 0) return null;

  return (
    <span className="thinking-elapsed-time" aria-label={`Elapsed time ${formatThinkingElapsedTime(elapsedSec)}`}>
      {formatThinkingElapsedTime(elapsedSec)}
    </span>
  );
};

type SkeletonInputItem = { kind: 'pdf-placeholder' } | { kind: 'image'; src: string };

interface DisplayedSkeletonItem {
  id: string;
  kind: 'pdf-placeholder' | 'image';
  src?: string;
  pageNumber: number;
  entering: boolean;
  exiting: boolean;
}

const ProcessingSkeletonGallery: React.FC<{
  items: SkeletonInputItem[];
  hasYourWork: boolean;
}> = ({ items, hasYourWork }) => {
  const [displayed, setDisplayed] = useState<DisplayedSkeletonItem[]>(() =>
    items.map((item, idx) => ({
      id: item.kind === 'pdf-placeholder' ? `pdf-${idx}` : `page-${idx}`,
      kind: item.kind,
      src: item.kind === 'image' ? item.src : undefined,
      pageNumber: idx + 1,
      entering: false,
      exiting: false,
    }))
  );

  const exitTimerRef = useRef<number | null>(null);
  const itemsKey = items
    .map((item) => (item.kind === 'image' ? `img:${item.src.length}:${item.src.slice(-24)}` : 'pdf'))
    .join('|');

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }

    setDisplayed((prev) => {
      const activePrev = prev.filter((p) => !p.exiting);

      // Case 1: Uploaded PDF(s) -> N converted images (fade out PDF card(s) + fade in all N images in sync)
      const prevWasPdf = activePrev.length > 0 && activePrev.every((p) => p.kind === 'pdf-placeholder');
      const nextIsImages = items.length > 0 && items.every((i) => i.kind === 'image');
      if (prevWasPdf && nextIsImages) {
        const exitingPdfs: DisplayedSkeletonItem[] = activePrev.map((p) => ({
          ...p,
          entering: false,
          exiting: true,
        }));
        const enteringImages: DisplayedSkeletonItem[] = items.map((item, idx) => ({
          id: `page-${idx}`,
          kind: 'image',
          src: item.kind === 'image' ? item.src : undefined,
          pageNumber: idx + 1,
          entering: true,
          exiting: false,
        }));
        return [...exitingPdfs, ...enteringImages];
      }

      // Case 2: Post-Mapper narrowing (subset of currently displayed images -> slow fade-out + collapse for excluded cards)
      const prevHasImages = activePrev.length > 0 && activePrev.every((p) => p.kind === 'image' && Boolean(p.src));
      if (prevHasImages && nextIsImages && items.length < activePrev.length) {
        const incomingSrcSet = new Set(
          items.map((i) => (i.kind === 'image' ? i.src : '')).filter(Boolean)
        );
        const matchedCount = activePrev.filter((p) => p.src && incomingSrcSet.has(p.src)).length;

        if (matchedCount > 0) {
          const nextList: DisplayedSkeletonItem[] = activePrev.map((p) =>
            p.src && incomingSrcSet.has(p.src)
              ? { ...p, entering: false, exiting: false }
              : { ...p, entering: false, exiting: true }
          );

          // Append any newly included in-scope pages that weren't in the initial 25-page preview
          const existingSrcSet = new Set(activePrev.map((p) => p.src).filter(Boolean));
          items.forEach((item, idx) => {
            if (item.kind === 'image' && !existingSrcSet.has(item.src)) {
              nextList.push({
                id: `scoped-${idx}-${item.src.slice(-16)}`,
                kind: 'image',
                src: item.src,
                pageNumber: idx + 1,
                entering: true,
                exiting: false,
              });
            }
          });

          return nextList;
        }
      }

      // Case 3: Direct sync (initial load or unchanged items)
      return items.map((item, idx) => {
        const existing = activePrev[idx];
        const sameItem =
          existing &&
          existing.kind === item.kind &&
          (item.kind === 'pdf-placeholder' || existing.src === item.src);
        if (sameItem) return existing;
        return {
          id: item.kind === 'pdf-placeholder' ? `pdf-${idx}` : `page-${idx}`,
          kind: item.kind,
          src: item.kind === 'image' ? item.src : undefined,
          pageNumber: idx + 1,
          entering: false,
          exiting: false,
        };
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsKey]);

  // Remove exiting cards after their 3.5s fade-out + collapse finishes
  useEffect(() => {
    const hasExiting = displayed.some((d) => d.exiting);
    if (!hasExiting) return;

    exitTimerRef.current = window.setTimeout(() => {
      setDisplayed((prev) => prev.filter((d) => !d.exiting));
      exitTimerRef.current = null;
    }, 3600);

    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [displayed]);

  if (displayed.length === 0) return null;

  return (
    <div className={`skeleton-gallery-wrapper ${hasYourWork ? 'has-your-work' : ''}`}>
      <div className="skeleton-gallery thumbnail-horizontal">
        {displayed.map((item) => {
          const isPdfOnly = item.kind === 'pdf-placeholder';
          const classNames = [
            'skeleton-item',
            isPdfOnly ? 'skeleton-item--pdf' : '',
            item.entering ? 'skeleton-item--entering' : '',
            item.exiting ? 'skeleton-item--exiting' : '',
          ]
            .filter(Boolean)
            .join(' ');

          return (
            <div
              key={item.id}
              className={classNames}
              aria-hidden={item.exiting || undefined}
              aria-label={isPdfOnly ? `Converting PDF ${item.pageNumber}...` : `Scanning Page ${item.pageNumber}...`}
            >
              {isPdfOnly ? (
                <div className="skeleton-pdf-placeholder" aria-hidden="true">
                  <div className="skeleton-pdf-icon-badge">
                    <FileText size={28} strokeWidth={1.75} />
                    <span className="skeleton-pdf-ext">PDF</span>
                  </div>
                </div>
              ) : (
                item.src && (
                  <img
                    src={item.src}
                    alt={`Processing page ${item.pageNumber}`}
                    className="skeleton-image-preview"
                  />
                )
              )}
              <div className="skeleton-scrim" aria-hidden="true"></div>
              <div className="skeleton-viewfinder" aria-hidden="true">
                <span className="skeleton-corner skeleton-corner--tl"></span>
                <span className="skeleton-corner skeleton-corner--tr"></span>
                <span className="skeleton-corner skeleton-corner--bl"></span>
                <span className="skeleton-corner skeleton-corner--br"></span>
                <div className="skeleton-scan-beam"></div>
              </div>
              <div className="skeleton-overlay">
                <span className="skeleton-status-dot" aria-hidden="true"></span>
                <span className="skeleton-label">
                  {isPdfOnly ? `PDF` : `SCANNING · P${item.pageNumber}`}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

interface ChatMessageProps {
  message: UnifiedMessage;
  onImageLoad?: () => void;
  getImageSrc: (message: UnifiedMessage) => string | null;
  MarkdownMathRenderer: React.ElementType;
  ensureStringContent: (content: any) => string;
  scrollToBottom?: () => void;
  session?: any; // Session data to access isPastPaper
  addMessage?: (message: any) => void; // Function to add messages to chat
  startAIThinking?: (progressData: any, aiMessageId?: string) => void;
  selectedModel?: string; // Selected AI model for follow-up requests
  onEnterSplitMode?: (images: any[], index: number, isGlobal?: boolean) => void; // Handler for Split Mode
  onNavigate?: (qNum: string | number, imgIdx: number, source: 'ribbon' | 'image' | 'scroll') => void;
  isSyncingRef?: React.MutableRefObject<boolean>;
}

const ChatMessage: React.FC<ChatMessageProps> = React.memo(({
  message,
  onImageLoad,
  getImageSrc,
  MarkdownMathRenderer,
  ensureStringContent,
  scrollToBottom,
  session,
  addMessage,
  startAIThinking,
  selectedModel = 'thinking', // Default to Gemini 2.0 Flash
  onEnterSplitMode,
  onNavigate,
  isSyncingRef
}) => {
  const [imageError, setImageError] = useState<boolean>(false);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const [isImageModeOpen, setIsImageModeOpen] = useState<boolean>(false);
  const { getAuthToken, user } = useAuth();
  const navigate = useNavigate();
  const { logEvent } = useTelemetry();
  const replaceSchemeInputRef = useRef<HTMLInputElement | null>(null);
  const { activeQuestionId, setActiveQuestionId, isContextFilterActive, isNegative, setShowCreditsModal, attachMarkingSchemeAndRetry, gradeWithGeneralRubric, markPaperAnyway, confirmUploadedSchemeAndRetry, retryFailedUpload, startMarkingFromPreCheck, gradeSelectedPaperGroup, remarkWithOfficialPaper, onRatingChange } = useMarkingPage();
  const [isFeedbackModalOpen, setIsFeedbackModalOpen] = useState(false);
  const [showFeedbackToast, setShowFeedbackToast] = useState<boolean>(false);

  // Derive initial feedback vote from session rating
  const feedbackVote = useMemo<'up' | 'down' | null>(() => {
    if (session?.rating === 5) return 'up';
    if (session?.rating && session.rating <= 2) return 'down';
    return null;
  }, [session?.rating]);

  const handleThumbsUp = async () => {
    if (feedbackVote === 'up') {
      if (onRatingChange) await onRatingChange(0);
      return;
    }
    setShowFeedbackToast(true);
    setTimeout(() => setShowFeedbackToast(false), 2400);

    if (onRatingChange) {
      await onRatingChange(5);
    }
    if (session?.id) {
      logEvent('marking_feedback', {
        sessionId: session.id,
        modelUsed: session.sessionStats?.modelUsed || selectedModel,
        stars: 5,
        vote: 'up',
        tags: ['positive', 'thumbs_up']
      });
    }
  };

  const handleThumbsDown = async () => {
    if (onRatingChange) {
      await onRatingChange(1);
    }
    setIsFeedbackModalOpen(true);
  };
  const attachSchemeInputRef = useRef<HTMLInputElement | null>(null);

  // Inline function to avoid Jest import issues
  const shouldRenderMessage = (message: UnifiedMessage): boolean => {
    if (message.role === 'user') {
      return true; // Always render user messages
    }
    if (message.role !== 'assistant') {
      return false;
    }
    const hasContent = message.content && message.content.trim() !== '';
    const isProcessing = message.isProcessing === true;
    const hasProgressData = !!message.progressData;
    return hasContent || isProcessing || hasProgressData;
  };

  const { showProgressDetails, toggleDropdown } = useDropdownState(message.id);

  const handleProgressToggle = useCallback(() => {
    toggleDropdown(scrollToBottom);
  }, [toggleDropdown, scrollToBottom]);

  const handleImageError = useCallback(() => {
    setImageError(true);
  }, []);

  const getMultiImageData = useCallback(() => {
    const isPdfEntry = (item: any): boolean => {
      if (!item) return false;
      const str = typeof item === 'string'
        ? item
        : (item?.url || item?.imageLink || item?.imageData || '');
      const name = typeof item === 'object' ? (item?.originalFileName || '') : '';
      const lowerName = String(name).toLowerCase();
      const lowerStr = String(str).toLowerCase();
      if (lowerName.endsWith('.pdf')) return true;
      if (lowerStr.startsWith('data:application/pdf')) return true;
      // Match .pdf before query string or hash (e.g. Firebase Storage URLs)
      if (/\.pdf(?:$|[?#])/i.test(lowerStr) || lowerStr.includes('.pdf%3f') || lowerStr.includes('%2fpdf-')) return true;
      return false;
    };

    const imageDataArray = (message as any)?.imageDataArray;
    if (imageDataArray && Array.isArray(imageDataArray) && imageDataArray.length > 0) {
      // Fix for legacy data: if single item has no URL but message has imageLink, use it (unless it's a PDF)
      if (imageDataArray.length === 1 && !imageDataArray[0]?.url && (message as any)?.imageLink && !((message as any)?.pdfContexts?.length > 0)) {
        const candidate = {
          ...imageDataArray[0],
          url: (message as any).imageLink
        };
        return isPdfEntry(candidate) ? [] : [candidate];
      }
      // Always exclude PDF entries from the image gallery so PDFs never render as broken <img> cards
      return imageDataArray.filter((item: any) => !isPdfEntry(item));
    }
    // If this message already has pdfContexts, do not fall back to single imageLink/imageData
    if ((message as any)?.pdfContexts?.length > 0) {
      return [];
    }
    // Fallback for legacy/single image messages (skip PDFs — those render in .pdf-files-container)
    if ((message as any)?.imageLink) {
      return isPdfEntry((message as any).imageLink) ? [] : [(message as any).imageLink];
    }
    if ((message as any)?.imageData) {
      return isPdfEntry((message as any).imageData) ? [] : [(message as any).imageData];
    }
    return [];
  }, [message]);

  const getImageSourceFromArray = useCallback((imageDataArray: any[], index: number) => {
    if (!imageDataArray || !Array.isArray(imageDataArray) || index >= imageDataArray.length) {
      return null;
    }
    const item = imageDataArray[index];
    // Prioritize item.url, then item as string, then fallback to message.imageLink if single item and url missing
    if (typeof item === 'string') return item;
    if (item?.url) return item.url;

    // Fallback: if this is the only item and it has no URL, check if message has imageLink
    if (imageDataArray.length === 1 && (message as any)?.imageLink) {
      return (message as any).imageLink;
    }

    return null;
  }, [message]);

  const formatFileSize = useCallback((fileSize: number | string) => {
    if (!fileSize) return 'Unknown size';
    if (typeof fileSize === 'string') return fileSize;
    if (fileSize < 1024) return `${fileSize} B`;
    if (fileSize < 1024 * 1024) return `${Math.round(fileSize / 1024)} KB`;
    return `${Math.round(fileSize / (1024 * 1024))} MB`;
  }, []);

  const handleMultiImageClick = useCallback((index: number) => {
    engagementTracker.recordSplitModeOpen(index);
    const imageDataArray = getMultiImageData();
    if ((message as any)?.originalFileType === 'pdf' && (message as any)?.pdfContexts?.length > 0 && imageDataArray.length === 0) {
      const pdfContext = (message as any).pdfContexts[index];
      if (pdfContext?.url) {
        window.open(pdfContext.url, '_blank');
        return;
      }
    }

    if (imageDataArray.length > 0) {
      const isUserUpload = message.role === 'user';
      const sessionImages = imageDataArray.map((item: any, idx: number) => {
        const src = typeof item === 'string' ? item : item?.url;
        let originalFileName = typeof item === 'string' ? `File ${idx + 1}.jpg` : item?.originalFileName || `File ${idx + 1}.jpg`;
        if (originalFileName.toLowerCase().endsWith('.pdf')) {
          originalFileName = originalFileName.replace(/\.pdf$/i, `_page_${idx + 1}.jpg`);
        }

        // Remove 'annotated-' prefix for user uploads
        const prefix = isUserUpload ? '' : 'annotated-';
        const typeLabel = isUserUpload ? 'Original' : 'Annotated';

        return {
          id: `multi-${message.id}-${idx}`,
          src: src,
          filename: `${prefix}${originalFileName}`,
          alt: `${typeLabel} ${originalFileName}`,
          type: 'uploaded' as const,
          messageId: message.id,
          messageRole: message.role,
          messageType: message.type || 'unknown'
        };
      });

      if (onEnterSplitMode) {
        // Pass false for isGlobal to indicate this is a message-specific view
        onEnterSplitMode(sessionImages, index, false);
      } else {
        setIsImageModeOpen(true);
        (window as any).__currentSessionImages = sessionImages;
        (window as any).__currentImageIndex = index;
      }
    }
  }, [message.id, getMultiImageData, message, onEnterSplitMode, session]);

  const handleImageClick = useCallback(() => {
    if ((hasImage(message) || (message as any)?.imageDataArray?.length > 0) && !imageError) {
      engagementTracker.recordSplitModeOpen(0);
      if ((message as any)?.imageDataArray?.length > 0) {
        handleMultiImageClick(0);
      } else {
        const src = getImageSrc(message);
        if (src) {
          const isUserUpload = message.role === 'user';
          const prefix = isUserUpload ? '' : 'annotated-';
          const originalFileName = (message as any)?.originalFileName || `image-${message.id}`;

          const sessionImages = [{
            id: `img-${message.id}`,
            src,
            filename: `${prefix}${originalFileName}`,
            alt: `Image from ${message.role}`,
            type: 'uploaded' as const,
            messageId: message.id,
            messageRole: message.role,
            messageType: message.type || 'unknown'
          }];

          if (onEnterSplitMode) {
            onEnterSplitMode(sessionImages, 0, false);
          } else {
            setIsImageModeOpen(true);
            (window as any).__currentSessionImages = sessionImages;
            (window as any).__currentImageIndex = 0;
          }
        }
      }
    }
  }, [message, imageError, handleMultiImageClick, onEnterSplitMode, session]);

  const handleSmartNavigation = useCallback((questionNumber: string, sourceImageIndex: number) => {
    engagementTracker.recordQuestionNavigation(sourceImageIndex);
    if (onNavigate) {
      onNavigate(questionNumber, sourceImageIndex, 'ribbon'); // Treat as explicit jump
      return;
    }

    setActiveQuestionId(questionNumber);
    let targetImages: any[] = [];
    if (session) {
      targetImages = getSessionImages(session);
    } else {
      const images = (message as any)?.imageDataArray || [];
      targetImages = images.map((item: any, idx: number) => ({
        id: `multi-${message.id}-${idx}`,
        src: typeof item === 'string' ? item : item?.url,
        filename: `annotated-${idx + 1}`,
        type: 'uploaded' as const
      }));
    }

    if (targetImages.length > 0 && onEnterSplitMode) {
      const safeIndex = Math.min(Math.max(0, sourceImageIndex), targetImages.length - 1);
      onEnterSplitMode(targetImages, safeIndex);
    }

    setTimeout(() => {
      const el = document.getElementById(`question-${questionNumber}`);
      if (el) {
        // Native scroll with the CSS/inline scroll-margin-top handles the offset
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 100);
  }, [session, onEnterSplitMode, setActiveQuestionId, message, onNavigate]);

  const handleFollowUpClick = useCallback(async (suggestionInput: any, explicitMode?: string) => {
    // Credit check
    if (user && isNegative) {
      setShowCreditsModal(true);
      return;
    }

    const suggestionText = typeof suggestionInput === 'string'
      ? suggestionInput
      : (suggestionInput?.text || suggestionInput?.displayName || String(suggestionInput || ''));

    let resolvedMode = explicitMode || (typeof suggestionInput === 'object' ? suggestionInput?.mode : undefined);
    if (!resolvedMode || resolvedMode === 'chat') {
      const lower = suggestionText.toLowerCase();
      if (lower.includes('similar') && lower.includes('practice')) {
        resolvedMode = 'similarquestions';
      } else if (lower.includes('model answer')) {
        resolvedMode = 'model-answer';
      } else if (lower.includes('marking scheme') || lower.includes('show marking scheme')) {
        resolvedMode = 'marking-scheme';
      } else {
        resolvedMode = 'chat';
      }
    }

    try {
      if (addMessage) {
        addMessage({
          id: `user-${Date.now()}`,
          role: 'user',
          content: suggestionText,
          timestamp: new Date().toISOString(),
          type: 'chat',
          contextQuestionId: message.contextQuestionId
        });
      }

      let stepDescription = 'AI is thinking...';
      if (resolvedMode === 'similarquestions') {
        stepDescription = 'Generating similar practice questions...';
      } else if (resolvedMode === 'model-answer') {
        stepDescription = 'Generating model answer...';
      } else if (resolvedMode === 'marking-scheme') {
        stepDescription = 'Fetching marking scheme...';
      }

      if (startAIThinking) {
        startAIThinking({
          isComplete: false,
          currentStepDescription: stepDescription,
          allSteps: [stepDescription],
          currentStepIndex: 0,
        }, `ai-${Date.now()}`);
      }

      const requestBody: any = {
        message: suggestionText,
        sessionId: session?.id,
        model: selectedModel || 'thinking',
        mode: resolvedMode,
        sourceMessageId: message.id,
        contextQuestionId: message.contextQuestionId
      };

      if (!user && message.detectedQuestion) {
        requestBody.detectedQuestion = message.detectedQuestion;
      }

      const authToken = await getAuthToken();
      const response = await fetch('/api/messages/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { 'Authorization': `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify(requestBody)
      });

      const result = await response.json();
      if (result.success) {
        const { simpleSessionService } = await import('../../services/markingApiService.js');
        simpleSessionService.handleTextChatComplete(result, selectedModel || 'thinking');
      }
    } catch (error) {
      console.error('❌ [FOLLOW-UP] Unexpected error:', error);
    }
  }, [session?.id, addMessage, startAIThinking, getAuthToken, message.id, selectedModel, user, message.detectedQuestion, message.contextQuestionId]);


  const handleSignup = useCallback(() => {
    EventManager.dispatch(EVENT_TYPES.OPEN_AUTH_MODAL, { mode: 'signup' });
  }, []);

  const isUser = isUserMessage(message);
  const content = getMessageDisplayText(message);
  const getOriginalFileName = () => (message as any)?.originalFileName || (message as any)?.fileName || 'Document';
  const truncateFileName = (fileName: string, maxLength: number = 10) => {
    if (fileName.length <= maxLength) return fileName;
    return fileName.substring(0, maxLength) + '...';
  };

  const isPdfMessage = () => {
    // 1. Check explicit backend flags
    if ((message as any)?.originalFileType === 'pdf') return true;
    if ((message as any)?.pdfContexts?.length > 0) return true;
    
    // 2. Check explicit filenames
    const origName = (message as any)?.originalFileName;
    const fileName = (message as any)?.fileName;
    if (typeof origName === 'string' && origName.toLowerCase().endsWith('.pdf')) return true;
    if (typeof fileName === 'string' && fileName.toLowerCase().endsWith('.pdf')) return true;

    // 3. Deep-inspect the actual cloud URL
    // Google Cloud Storage URLs are often encoded (e.g., %2F and %2E)
    const rawUrl = (message as any)?.fileUrl || (message as any)?.imageLink || (message as any)?.imageData || '';
    if (typeof rawUrl === 'string' && rawUrl.includes('http')) {
      const urlWithoutQuery = rawUrl.split('?')[0].toLowerCase();
      try {
        const decodedUrl = decodeURIComponent(urlWithoutQuery);
        if (decodedUrl.endsWith('.pdf') || decodedUrl.includes('.pdf')) return true;
      } catch (e) {
        // Fallback if decode fails
        if (urlWithoutQuery.endsWith('.pdf') || urlWithoutQuery.includes('.pdf')) return true;
      }
    }

    return false;
  };

  const isMultiFileMessage = () => {
    if ((message as any)?.isMultiImage === true && (message as any)?.fileCount > 1) return true;
    if (message.role === 'user' && ((message as any)?.pdfContexts?.length || 0) + ((message as any)?.imageDataArray?.length || 0) > 1) return true;
    if (message.role === 'user' && (message as any)?.imageDataArray?.length > 1) return true;
    if (message.role === 'user' && (message as any)?.pdfContexts?.length > 1) return true;
    if (message.role === 'assistant' && (message as any)?.imageDataArray?.length > 0) {
      // Don't treat as multi-image message if it's still processing (we show skeletons instead)
      if (message.isProcessing) return false;
      return true;
    }
    return false;
  };

  const isMultiImageMessage = () => isMultiFileMessage();
  const isAnyMessageProcessing = session?.messages?.some((msg: any) => msg.isProcessing === true) || false;
  const timestamp = getMessageTimestamp(message);
  const imageSrc = getImageSrc(message);

  useEffect(() => {
    if (message.role === 'assistant' && !message.isProcessing) {
      const images = getMultiImageData();
      const sessionImagesCount = session ? getSessionImages(session).length : 0;
      const totalPages = Math.max(images.length, sessionImagesCount, 1);
      if (session?.id && !String(session.id).startsWith('temp-')) {
        engagementTracker.startSession(
          session.id,
          user?.uid || null,
          totalPages,
          session?.userId || null
        );
      }
    }
  }, [message.role, message.isProcessing, session, session?.id, session?.userId, user?.uid, getMultiImageData]);

  const effectiveContextQuestionId = resolveEffectiveMessageContextQuestionId(
    message,
    session?.messages
  );

  const hasYourWork =
    (typeof content === 'string' &&
      (content.includes(':::your-work') || content.includes('model-answer-block') || content.includes('step-title'))) ||
    message.type === 'question_response' ||
    Boolean(effectiveContextQuestionId);

  const contextQuestionAttr = effectiveContextQuestionId
    ? String(effectiveContextQuestionId).toLowerCase()
    : undefined;

  return (
    <div
      className={`chat-message ${isUser ? 'user' : 'assistant'} ${message.type === 'question_response' ? 'question-mode-response' : ''}`}
      data-message-id={message.id}
      data-context-question-id={contextQuestionAttr}
      style={contextQuestionAttr ? { scrollMarginTop: '110px' } : undefined}
    >
      <div className="chat-message-content">
        <div className={`chat-message-bubble ${hasYourWork ? 'has-your-work' : ''}`}>
          {!isUser && (
            <div className="assistant-header">
              <Brain size={20} className="assistant-brain-icon" />
              {message.progressData && (
                <div className="thinking-indicator">
                  <div className="progress-main-line">
                    {!message.progressData.isComplete && (
                      <div className="thinking-dots">
                        <div className="thinking-dot"></div>
                        <div className="thinking-dot"></div>
                        <div className="thinking-dot"></div>
                      </div>
                    )}
                    <div className="thinking-text" onClick={handleProgressToggle}>
                      <span className="thinking-text-label">
                        {message.progressData.isComplete ? 'Show thinking' : (message.progressData.currentStepDescription || 'Processing...')}
                      </span>
                      <ThinkingElapsedTime
                        isComplete={Boolean(message.progressData.isComplete)}
                        startedAt={message.timestamp}
                        processingTimeMs={(message as any).processingStats?.processingTimeMs}
                      />
                    </div>
                    <button className="progress-toggle-button" onClick={handleProgressToggle}>
                      {showProgressDetails ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {!message.progressData.isComplete && (
                      <ThinkingProgressBar progressData={message.progressData} />
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {showProgressDetails && message.progressData?.allSteps && (
            <div className="progress-details-container">
              <div className="step-list-container">
                {message.progressData.allSteps.slice(0, (message.progressData.currentStepIndex || 0) + 1).map((step: any, index: number) => {
                  const stepText = typeof step === 'string' ? step : (step.description || 'Step');
                  const isCompleted = message.progressData!.isComplete || index < message.progressData!.currentStepIndex!;
                  const isCurrent = !message.progressData!.isComplete && index === message.progressData!.currentStepIndex;
                  return (
                    <div key={index} className={`step-item ${isCompleted ? 'completed' : ''} ${isCurrent ? 'current' : ''}`}>
                      <div className="step-indicator">{isCompleted ? '✓' : isCurrent ? '●' : '○'}</div>
                      <div className="step-description">{stepText}</div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!isUser && !(message.isProcessing && !message.progressData?.isComplete) && content && ensureStringContent(content).trim() !== '' && (() => {
            let processedContent = ensureStringContent(content).replace(/\s*\[SHOW_WORK_Q:\s*\d+\]/gi, '');
            const questionSections = processedContent.split(/^(###\s+Question\s+\d+[^\n]*)/gim);

            for (let i = 1; i < questionSections.length; i += 2) {
              const header = questionSections[i];
              const questionContent = questionSections[i + 1] || '';
              const markMatches = questionContent.match(/\[([A-Z])(\d+)\]/g) || [];
              let totalMarks = 0;

              if (message.detectedQuestion) {
                const qNumMatch = header.match(/Question\s+(\d+[a-z]*)/i);
                if (qNumMatch && message.detectedQuestion.examPapers) {
                  const allQuestions = message.detectedQuestion.examPapers.flatMap((ep: any) => ep.questions || []);
                  const matchedQ = allQuestions.find((q: any) => q.questionNumber === qNumMatch[1]);
                  if (matchedQ) {
                    totalMarks = matchedQ.totalMarks || matchedQ.marks || 0;
                  }
                }
                if (totalMarks === 0 && message.detectedQuestion.totalMarks) {
                  totalMarks = message.detectedQuestion.totalMarks;
                }
              }

              if (totalMarks === 0) {
                markMatches.forEach(tag => {
                  const match = tag.match(/\[([A-Z])(\d+)\]/);
                  if (match) totalMarks += parseInt(match[2], 10);
                });
              }

              let cleanedHeader = header.replace(/\s*\([^)]+\)/, '');
              if (totalMarks > 0) {
                cleanedHeader += ` <span class="question-marks">(${totalMarks} ${totalMarks === 1 ? 'mark' : 'marks'})</span>`;
              }
              questionSections[i] = cleanedHeader;
            }
            processedContent = questionSections.join('');

            const handleContentRef = (element: HTMLDivElement | null) => {
              if (!element) return;
              const headers = element.querySelectorAll('p strong, h3, h2, h4, strong');
              headers.forEach((header) => {
                const text = header.textContent || '';
                const match = text.match(/Question\s+(\d+[a-z]*)/i);
                if (match) {
                  const targetElement = (header.tagName === 'STRONG' && header.parentElement?.tagName === 'P')
                    ? header.parentElement
                    : (header as HTMLElement);
                  if (targetElement) {
                    const qNum = match[1].toLowerCase();
                    targetElement.id = `question-${qNum}`;
                    targetElement.style.scrollMarginTop = '120px';
                    targetElement.style.cursor = 'pointer';
                    targetElement.classList.add('clickable-question-header');
                  }
                }
              });

              const handleContainerClick = (e: MouseEvent) => {
                const target = e.target as HTMLElement;
                const link = target.closest('a');
                if (link && link.getAttribute('href')?.startsWith('#question-')) {
                  e.preventDefault();
                  const qNum = link.getAttribute('href')!.replace('#question-', '');
                  onNavigate?.(qNum, -1, 'ribbon');
                  return;
                }
                const header = target.closest('.clickable-question-header') as HTMLElement;
                if (header && header.id.startsWith('question-')) {
                  const qNum = header.id.replace('question-', '');
                  onNavigate?.(qNum, -1, 'ribbon');
                }
              };

              element.onclick = handleContainerClick;
            };

            let parsedSummaryObj: any = null;
            const rawPerfSummary = (message as any).performanceSummary;
            if (typeof rawPerfSummary === 'string' && rawPerfSummary.trim().startsWith('{')) {
              try {
                const candidate = JSON.parse(rawPerfSummary);
                if (candidate && candidate._type === 'AI_SUMMARY_V2') {
                  parsedSummaryObj = candidate;
                }
              } catch {}
            }
            const imgCountForBanana = Array.isArray((message as any)?.imageDataArray)
              ? (message as any).imageDataArray.length
              : 0;
            const hasCoachingForBanana = Boolean(
              Array.isArray(parsedSummaryObj?.questionCoaching) && parsedSummaryObj.questionCoaching.length > 0
            );
            const totalQsForBanana = Number(parsedSummaryObj?.score?.questionsTotal || 0);
            const isCompactHeroBanana =
              !isUser &&
              message.type !== 'question_response' &&
              imgCountForBanana >= 1 &&
              imgCountForBanana <= 3 &&
              !hasCoachingForBanana &&
              totalQsForBanana > 0 &&
              totalQsForBanana <= 2;

            return (
              <div ref={handleContentRef}>
                {(message as any).performanceSummary && (
                  <PerformanceSummaryPanel
                    rawSummary={(message as any).performanceSummary}
                    MarkdownMathRenderer={MarkdownMathRenderer}
                    detectedQuestion={message.detectedQuestion}
                    markingContext={(message as any).markingContext}
                    compactHeroMode={isCompactHeroBanana}
                    sessionId={session?.id}
                    messageId={message.id}
                    onQuestionClick={(qNum, pageIndex) => {
                      engagementTracker.recordSummaryChipClick();
                      engagementTracker.recordQuestionNavigation(
                        typeof pageIndex === 'number' && pageIndex >= 0 ? pageIndex : undefined
                      );
                      onNavigate?.(qNum, typeof pageIndex === 'number' && pageIndex >= 0 ? pageIndex : -1, 'ribbon');
                    }}
                  />
                )}
                {!((message as any).performanceSummary && /^marking completed\s*-\s*see results below\.?$/i.test(processedContent.trim())) && (hasYourWork ? (
                  <div className="has-your-work-outer-container">
                    <div className={(message.detectedQuestion as any)?.isGuest ? 'guest-blur-enabled' : ''} style={{ position: 'relative' }}>
                      <MarkdownMathRenderer
                        content={processedContent}
                        className="chat-message-renderer has-your-work"
                        options={{
                          throwOnError: false,
                          errorColor: '#cc0000',
                        }}
                        YourWorkSection={YourWorkSection}
                        isYourWork={true}
                      />
                      {((message.detectedQuestion as any)?.isGuest && processedContent.includes('paywall-blur')) && (
                        <div className="paywall-cta-inline">
                          <h4 className="paywall-inline-title">Sign up to see more answers</h4>
                          <button className="paywall-unlock-btn" onClick={handleSignup}>
                            <Lock size={18} />
                            Unlock Full Paper for Free
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className={(message.detectedQuestion as any)?.isGuest ? 'guest-blur-enabled' : ''} style={{ position: 'relative' }}>
                    <MarkdownMathRenderer
                      content={processedContent}
                      className="chat-message-renderer"
                      options={{
                        throwOnError: false,
                        errorColor: '#cc0000',
                      }}
                      YourWorkSection={YourWorkSection}
                      isYourWork={false}
                    />
                    {!isUser && (Boolean((message as any).requiresUpgrade) || (Array.isArray((message as any).detectedPaperGroups) && (message as any).detectedPaperGroups.length > 0)) && (
                      <div className="limit-actions-row">
                        {Array.isArray((message as any).detectedPaperGroups) && (message as any).detectedPaperGroups.length > 0 && (
                          <div className="detected-paper-groups-list">
                            {(message as any).detectedPaperGroups.map((group: any, gIdx: number) => (
                              <button
                                key={group.paperIndex ?? gIdx}
                                type="button"
                                className="detected-paper-grade-btn"
                                disabled={isAnyMessageProcessing || group.canGradeOnFree === false || isNegative}
                                title={isNegative ? 'Your credit balance is depleted — upgrade to Pro to continue marking' : undefined}
                                onClick={() => {
                                  logEvent('telemetry_events', {
                                    event: 'paper_group_selected_from_limit_error',
                                    paperLabel: group.label,
                                    pageCount: group.pageCount
                                  });
                                  gradeSelectedPaperGroup?.(group);
                                }}
                              >
                                <span>Grade {group.label}</span>
                                <span style={{ opacity: 0.75, fontWeight: 500 }}>({group.pageCount} pages{group.hasMarkScheme ? ' + MS' : ''})</span>
                              </button>
                            ))}
                            {isNegative && (
                              <span style={{ fontSize: '12px', color: 'var(--text-secondary, #6b7280)', alignSelf: 'center' }}>
                                Credit balance depleted — upgrade to Pro to mark remaining papers
                              </span>
                            )}
                          </div>
                        )}
                        {Boolean((message as any).requiresUpgrade) && Array.isArray((message as any).detectedPaperGroups) && (message as any).detectedPaperGroups.length > 0 && (
                          <div className="limit-actions-or-divider" aria-hidden="true">
                            <span>or</span>
                          </div>
                        )}
                        {Boolean((message as any).requiresUpgrade) && (
                          <div className="limit-upgrade-cta-wrap">
                            <button
                              type="button"
                              className="paywall-unlock-btn"
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}
                              onClick={() => {
                                logEvent('telemetry_events', { event: 'subscription_clicked', source: 'page_limit_chat_cta' });
                                navigate('/pricing', { state: { fromApp: true, source: 'page_limit_chat_cta' } });
                              }}
                            >
                              <Sparkles size={16} />
                              Upgrade to Pro
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {!isUser && (Boolean((message as any).canConfirmUploadedScheme) || Boolean((message as any).canReplaceMarkScheme) || Boolean((message as any).canMarkAnyway) || Boolean((message as any).canRetryUpload) || Boolean((message as any).canUploadCorrectedFile) || Boolean((message as any).canStartMarkingFromPreCheck)) && (
                      <div className="limit-actions-row">
                        {Boolean((message as any).canConfirmUploadedScheme) && (
                          <button
                            type="button"
                            className="detected-paper-grade-btn"
                            disabled={isAnyMessageProcessing}
                            onClick={() => {
                              logEvent('telemetry_events', { event: 'confirm_uploaded_scheme_clicked' });
                              confirmUploadedSchemeAndRetry?.();
                            }}
                          >
                            <Sparkles size={15} />
                            <span>Use My Uploaded Mark Scheme Anyway</span>
                          </button>
                        )}
                        {Boolean((message as any).canReplaceMarkScheme) && (
                          <>
                            <input
                              ref={replaceSchemeInputRef}
                              type="file"
                              accept=".pdf,image/*"
                              multiple
                              style={{ display: 'none' }}
                              onChange={(e) => {
                                const files = e.target.files;
                                if (files && files.length > 0) {
                                  logEvent('telemetry_events', { event: 'replace_mark_scheme_file_selected' });
                                  attachMarkingSchemeAndRetry?.(files);
                                }
                                e.target.value = '';
                              }}
                            />
                            <button
                              type="button"
                              className="detected-paper-grade-btn"
                              disabled={isAnyMessageProcessing}
                              onClick={() => {
                                logEvent('telemetry_events', { event: 'replace_mark_scheme_clicked' });
                                replaceSchemeInputRef.current?.click();
                              }}
                            >
                              <Upload size={15} />
                              <span>Replace Mark Scheme</span>
                            </button>
                          </>
                        )}
                        {Boolean((message as any).canStartMarkingFromPreCheck) && (() => {
                          const totalPages = Number((message as any).uploadedPageCount || 1);
                          const hwPages = Number((message as any).handwrittenPageCount || 0);
                          const hasPartialUnattemptedPages = totalPages > 1 && hwPages > 0 && hwPages < totalPages;
                          const hasCustomInstructions = Boolean((message as any).hasCustomUserInstructions);
                          const customInstructions = String((message as any).customUserInstructions || '').trim();

                          if (hasCustomInstructions) {
                            return (
                              <button
                                type="button"
                                className="detected-paper-grade-btn"
                                disabled={isAnyMessageProcessing}
                                onClick={() => {
                                  logEvent('telemetry_events', { event: 'precheck_mark_with_instructions_clicked' });
                                  startMarkingFromPreCheck?.('custom_instructions', customInstructions);
                                }}
                              >
                                <Sparkles size={15} />
                                <span>Start Marking with My Instructions</span>
                              </button>
                            );
                          }

                          return (
                            <>
                              {hasPartialUnattemptedPages && (
                                <button
                                  type="button"
                                  className="detected-paper-grade-btn"
                                  disabled={isAnyMessageProcessing}
                                  onClick={() => {
                                    logEvent('telemetry_events', { event: 'precheck_mark_attempted_only_clicked' });
                                    startMarkingFromPreCheck?.('attempted_only');
                                  }}
                                >
                                  <Sparkles size={15} />
                                  <span>Mark Attempted Questions Only</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="detected-paper-grade-btn"
                                disabled={isAnyMessageProcessing}
                                onClick={() => {
                                  logEvent('telemetry_events', { event: 'precheck_mark_full_paper_clicked' });
                                  startMarkingFromPreCheck?.('full_paper');
                                }}
                              >
                                <Sparkles size={15} />
                                <span>Mark Full Paper</span>
                              </button>
                            </>
                          );
                        })()}
                        {Boolean((message as any).canMarkAnyway) && (
                          <button
                            type="button"
                            className="detected-paper-grade-btn"
                            disabled={isAnyMessageProcessing}
                            onClick={() => {
                              logEvent('telemetry_events', { event: 'mark_paper_anyway_clicked' });
                              markPaperAnyway?.();
                            }}
                          >
                            <Sparkles size={15} />
                            <span>Mark Paper Anyway</span>
                          </button>
                        )}
                        {Boolean((message as any).canRetryUpload) && (
                          <button
                            type="button"
                            className="detected-paper-grade-btn"
                            disabled={isAnyMessageProcessing}
                            onClick={() => {
                              logEvent('telemetry_events', { event: 'retry_failed_upload_clicked' });
                              retryFailedUpload?.();
                            }}
                          >
                            <RefreshCw size={15} />
                            <span>Retry</span>
                          </button>
                        )}
                        {Boolean((message as any).canUploadCorrectedFile) && (
                          <button
                            type="button"
                            className="detected-paper-grade-btn"
                            disabled={isAnyMessageProcessing}
                            onClick={() => {
                              logEvent('telemetry_events', { event: 'upload_corrected_file_clicked' });
                              const fileInput = document.getElementById('unified-file-input') as HTMLInputElement | null;
                              if (fileInput) {
                                fileInput.value = '';
                                fileInput.click();
                              }
                            }}
                          >
                            <Upload size={15} />
                            <span>Upload Corrected File</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Processing Skeletons (Shown on initial upload AND during in-place Re-Mark) */}
          {!isUser &&
            message.isProcessing &&
            !message.progressData?.isComplete &&
            (message as any).imageDataArray?.length > 0 && (() => {
              const renderableSkeletonItems = ((message as any).imageDataArray as any[])
                .map((imgItem: any): SkeletonInputItem | null => {
                  if (imgItem && typeof imgItem === 'object' && imgItem.type === 'pdf-placeholder') {
                    return { kind: 'pdf-placeholder' };
                  }
                  const src = typeof imgItem === 'string' ? imgItem : imgItem?.url;
                  const isItemRawPdf =
                    !src ||
                    (typeof src === 'string' && (src.startsWith('data:application/pdf') || /\.pdf($|\?)/i.test(src))) ||
                    (!String(src).startsWith('data:image/') && imgItem?.originalFileName && imgItem.originalFileName.toLowerCase().endsWith('.pdf'));
                  return isItemRawPdf ? { kind: 'pdf-placeholder' } : { kind: 'image', src };
                })
                .filter((item): item is SkeletonInputItem => Boolean(item));

              if (renderableSkeletonItems.length === 0) return null;

              return (
                <ProcessingSkeletonGallery
                  items={renderableSkeletonItems}
                  hasYourWork={hasYourWork}
                />
              );
            })()}

          {/* Assistant Galleries and Images (HIDDEN IN QUESTION MODE) */}
          {!isUser && message.type !== 'question_response' && (message as any)?.imageDataArray?.length > 0 && (!message.isProcessing || message.progressData?.isComplete) && (() => {
            const imgs = (message as any).imageDataArray as any[];
            let psObj: any = null;
            const rawSum = (message as any).performanceSummary;
            if (typeof rawSum === 'string' && rawSum.trim().startsWith('{')) {
              try {
                const c = JSON.parse(rawSum);
                if (c && c._type === 'AI_SUMMARY_V2') psObj = c;
              } catch {}
            }
            const hasCoaching = Boolean(Array.isArray(psObj?.questionCoaching) && psObj.questionCoaching.length > 0);
            const qTotal = Number(psObj?.score?.questionsTotal || 0);
            const isHero = imgs.length === 1 && !hasCoaching && qTotal > 0 && qTotal <= 2;
            const isRow = imgs.length >= 2 && imgs.length <= 3 && !hasCoaching && qTotal > 0 && qTotal <= 2;
            const galleryVariant: 'banana-hero' | 'banana-row' | 'banana-filmstrip' | 'default' = isHero
              ? 'banana-hero'
              : isRow
                ? 'banana-row'
                : imgs.length > 1
                  ? 'banana-filmstrip'
                  : 'default';

            if (galleryVariant !== 'default') {
              return (
                <div className="gallery-side">
                  <SimpleImageGallery
                    key={`${session?.id}-${message.id}-${galleryVariant}`}
                    images={imgs}
                    variant={galleryVariant}
                    pageScores={Array.isArray(psObj?.pageScores) ? psObj.pageScores : []}
                    markChips={isHero || isRow ? (Array.isArray(psObj?.markChips) ? psObj.markChips : []) : []}
                    totalScoreBadge={
                      psObj?.score?.totalMarks > 0
                        ? {
                            awarded: Number(psObj.score.awardedMarks || 0),
                            max: Number(psObj.score.totalMarks || 0),
                            percentage: Number(psObj.score.percentage || 0)
                          }
                        : undefined
                    }
                    onImageClick={(idx) => (imgs.length === 1 ? handleImageClick() : handleMultiImageClick(idx))}
                    onImageLoad={onImageLoad}
                  />
                </div>
              );
            }

            return (
              <div className="homework-annotated-image" onClick={handleImageClick}>
                <img src={getImageSourceFromArray(imgs, 0) || ''} alt="Marked homework" className="annotated-image" onLoad={onImageLoad} onError={handleImageError} key={`${session?.id}-${message.id}-single`} />
              </div>
            );
          })()}

          {/* Legacy fallback - Only if imageDataArray is empty */}
          {!isUser && message.type !== 'question_response' && isAnnotatedImageMessage(message) && imageSrc && !imageError && (!(message as any)?.imageDataArray || (message as any)?.imageDataArray.length === 0) && (
            <div className="homework-annotated-image" onClick={handleImageClick}>
              <img src={imageSrc} alt="Marked homework" className="annotated-image" onLoad={onImageLoad} onError={handleImageError} key={`${session?.id}-${message.id}-legacy`} />
            </div>
          )}

          {/* Suggested Follow-ups */}
          {!isUser && (message.detectedQuestion?.found || (message.detectedQuestion as any)?.questions?.length > 0 || (message.detectedQuestion?.examPapers?.length ?? 0) > 0) && message.suggestedFollowUps && message.suggestedFollowUps.length > 0 && (
            <SuggestedFollowUpButtons suggestions={message.suggestedFollowUps as string[]} onSuggestionClick={handleFollowUpClick} disabled={isAnyMessageProcessing} />
          )}

          {!isUser && !message.isProcessing && (message as any).remarkError && (
            <div
              style={{
                marginTop: '12px',
                marginLeft: '12px',
                marginRight: '12px',
                padding: '10px 14px',
                borderRadius: '8px',
                background: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                color: '#fca5a5',
                fontSize: '13px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px'
              }}
            >
              <span>⚠️ {(message as any).remarkError}</span>
            </div>
          )}

          {!isUser && !message.isProcessing && (message as any).processingError && (
            <div
              style={{
                marginTop: '12px',
                marginLeft: '12px',
                marginRight: '12px',
                padding: '12px 14px',
                borderRadius: '8px',
                background: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                color: '#fca5a5',
                fontSize: '13px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '10px'
              }}
            >
              <span>⚠️ {(message as any).processingError}</span>
              <button
                type="button"
                disabled={isAnyMessageProcessing}
                onClick={async () => {
                  if (isAnyMessageProcessing) return;
                  const retried = await (retryFailedUpload as any)?.(message.id);
                  if (retried === false) {
                    navigate('/app', { replace: true });
                  }
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '6px 12px',
                  borderRadius: '6px',
                  border: '1px solid rgba(239, 68, 68, 0.5)',
                  background: 'rgba(239, 68, 68, 0.2)',
                  color: '#fecaca',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: isAnyMessageProcessing ? 'not-allowed' : 'pointer',
                  opacity: isAnyMessageProcessing ? 0.5 : 1,
                  flexShrink: 0
                }}
              >
                <RefreshCw size={13} />
                Try again
              </button>
            </div>
          )}

          {/* Universal Conversational Follow-Up Bar (Attach Marking Scheme / Amend Paper & Question) */}
          {!isUser && !message.isProcessing && !(message as any).processingError && (() => {
            let compactBar = false;
            const rawSum = (message as any).performanceSummary;
            const imgLen = Array.isArray((message as any)?.imageDataArray) ? (message as any).imageDataArray.length : 0;
            if (imgLen >= 1 && imgLen <= 3 && typeof rawSum === 'string' && rawSum.trim().startsWith('{')) {
              try {
                const c = JSON.parse(rawSum);
                const hasCoach = Boolean(Array.isArray(c?.questionCoaching) && c.questionCoaching.length > 0);
                compactBar = c?._type === 'AI_SUMMARY_V2' && !hasCoach && Number(c?.score?.questionsTotal || 0) <= 2;
              } catch {}
            }
            return (
              <FollowUpRectificationPanel
                message={message}
                session={session}
                content={ensureStringContent(content)}
                isProcessing={isAnyMessageProcessing}
                compactBananaBar={compactBar}
                onAttachFilesForRemark={(files) => attachMarkingSchemeAndRetry?.(files)}
                onGradeWithGeneralRubric={() => gradeWithGeneralRubric?.()}
                onRemarkOfficialPaper={async ({ paperTitle, questionNumber, customText }: { paperTitle: string; questionNumber?: string | null; customText?: string }) => {
                  if (remarkWithOfficialPaper) {
                    await remarkWithOfficialPaper({
                      sessionId: session?.id,
                      paperTitle,
                      questionNumber,
                      customText
                    });
                  }
                }}
              />
            );
          })()}

          {!isUser && (message as any).suggestedRemarkAction && remarkWithOfficialPaper && (
            <div style={{ marginTop: '10px', display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              <button
                type="button"
                disabled={isAnyMessageProcessing}
                onClick={async () => {
                  const action = (message as any).suggestedRemarkAction;
                  await remarkWithOfficialPaper({
                    sessionId: session?.id,
                    paperTitle: null,
                    questionNumber: action?.targetQuestionNumber || null,
                    customText: action?.instruction || ''
                  });
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '7px 14px',
                  borderRadius: '999px',
                  border: '1px solid rgba(99, 102, 241, 0.45)',
                  background: 'rgba(99, 102, 241, 0.16)',
                  color: '#c7d2fe',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  cursor: isAnyMessageProcessing ? 'not-allowed' : 'pointer'
                }}
              >
                <span>↻ Apply &amp; Re-Mark (Free)</span>
              </button>
            </div>
          )}

          {isUser && content && <div className="message-text">{ensureStringContent(content)}</div>}
        </div>

        {/* User uploads (Images/PDFs) */}
        {isUser && hasImage(message) && !imageError && (
          <div className="chat-message-image">
            {isPdfMessage() && (
              <div className="pdf-files-container" style={getMultiImageData().length > 0 ? { marginBottom: '8px', justifyContent: 'flex-end' } : undefined}>
                {((message as any).pdfContexts && (message as any).pdfContexts.length > 0) ? (
                  // MARKING MODE PDF RENDERING (Rasterized Pages)
                  (message as any).pdfContexts.map((pdf: any, idx: number) => (
                    <div key={idx} className="chat-message-file-card" onClick={() => {
                      const targetUrl = pdf.url || (message as any).fileUrl || (message as any).imageLink;
                      if (!targetUrl) return;
                      if (typeof targetUrl === 'string' && targetUrl.startsWith('data:')) {
                        try {
                          const [header, b64] = targetUrl.split(',');
                          const mime = header.match(/:(.*?);/)?.[1] || 'application/pdf';
                          const bin = atob(b64);
                          const bytes = new Uint8Array(bin.length);
                          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                          const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
                          window.open(blobUrl, '_blank');
                          return;
                        } catch {}
                      }
                      window.open(targetUrl, '_blank');
                    }}>
                      <div className="pdf-icon-wrapper">
                        <div className="pdf-icon" style={{ backgroundColor: 'rgb(250, 66, 62)' }}>
                           <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" className="pdf-icon-svg">
                             <path fillRule="evenodd" clipRule="evenodd" d="M11.2598 2.25191C11.8396 2.25191 12.2381 2.24808 12.6201 2.33981L12.8594 2.40719C13.0957 2.48399 13.3228 2.5886 13.5352 2.71871L13.6582 2.79879C13.9416 2.99641 14.1998 3.25938 14.5586 3.61813L15.5488 4.60836L15.833 4.89449C16.0955 5.16136 16.2943 5.38072 16.4482 5.6318L16.5703 5.84957C16.6829 6.07074 16.7691 6.30495 16.8271 6.54684L16.8574 6.69137C16.918 7.0314 16.915 7.39998 16.915 7.90719V13.0839C16.915 13.7728 16.9157 14.3301 16.8789 14.7802C16.8461 15.1808 16.781 15.5417 16.6367 15.8779L16.5703 16.0205C16.3049 16.5413 15.9008 16.9772 15.4053 17.2812L15.1865 17.4033C14.8099 17.5951 14.4041 17.6745 13.9463 17.7119C13.4961 17.7487 12.9391 17.749 12.25 17.749H7.75C7.06092 17.749 6.50395 17.7487 6.05371 17.7119C5.65317 17.6791 5.29227 17.6148 4.95606 17.4707L4.81348 17.4033C4.29235 17.1378 3.85586 16.7341 3.55176 16.2382L3.42969 16.0205C3.23787 15.6439 3.15854 15.2379 3.12109 14.7802C3.08432 14.3301 3.08496 13.7728 3.08496 13.0839V6.91695C3.08496 6.228 3.08433 5.67086 3.12109 5.22066C3.1585 4.76296 3.23797 4.35698 3.42969 3.98043C3.73311 3.38494 4.218 2.90008 4.81348 2.59664C5.19009 2.40484 5.59593 2.32546 6.05371 2.28805C6.50395 2.25126 7.06091 2.25191 7.75 2.25191H11.2598ZM7.75 3.58199C7.03896 3.58199 6.54563 3.58288 6.16211 3.61422C5.78642 3.64492 5.575 3.70168 5.41699 3.78219C5.0718 3.95811 4.79114 4.23874 4.61524 4.58395C4.53479 4.74193 4.47795 4.95354 4.44727 5.32906C4.41595 5.71254 4.41504 6.20609 4.41504 6.91695V13.0839C4.41504 13.7947 4.41594 14.2884 4.44727 14.6718C4.47798 15.0472 4.53477 15.259 4.61524 15.417L4.68555 15.5429C4.86186 15.8304 5.11487 16.0648 5.41699 16.2187L5.54688 16.2744C5.69065 16.3258 5.88016 16.3636 6.16211 16.3867C6.54563 16.418 7.03898 16.4189 7.75 16.4189H12.25C12.961 16.4189 13.4544 16.418 13.8379 16.3867C14.2135 16.356 14.425 16.2992 14.583 16.2187L14.709 16.1474C14.9963 15.9712 15.2308 15.7189 15.3848 15.417L15.4414 15.2861C15.4927 15.1425 15.5297 14.953 15.5527 14.6718C15.5841 14.2884 15.585 13.7947 15.585 13.0839V8.55758L13.3506 8.30953C12.2572 8.18804 11.3976 7.31827 11.2881 6.22359L11.0234 3.58199H7.75ZM12.6113 6.09176C12.6584 6.56193 13.0275 6.93498 13.4971 6.98727L15.5762 7.21871C15.5727 7.13752 15.5686 7.07109 15.5615 7.01266L15.5342 6.85738C15.5005 6.7171 15.4501 6.58135 15.3848 6.45309L15.3145 6.32711C15.2625 6.24233 15.1995 6.16135 15.0928 6.04488L14.6084 5.54879L13.6182 4.55856C13.2769 4.21733 13.1049 4.04904 12.9688 3.94234L12.8398 3.8525C12.7167 3.77705 12.5853 3.71637 12.4482 3.67184L12.3672 3.6484L12.6113 6.09176Z"></path>
                           </svg>
                        </div>
                      </div>
                      <div className="pdf-file-info">
                        <span className="small-pdf-file-name">{truncateFileName(pdf.originalFileName || 'PDF')}</span>
                        <span className="pdf-file-size">PDF · {formatFileSize(pdf.fileSize)}</span>
                      </div>
                    </div>
                  ))
                ) : (
                  // QUESTION MODE PDF RENDERING (Raw Document)
                  <div className="chat-message-file-card" onClick={() => {
                    const fallbackUrl = (message as any).fileUrl || (message as any).imageLink || getImageSrc(message);
                    if (!fallbackUrl) return;
                    if (typeof fallbackUrl === 'string' && fallbackUrl.startsWith('data:')) {
                      try {
                        const [header, b64] = fallbackUrl.split(',');
                        const mime = header.match(/:(.*?);/)?.[1] || 'application/pdf';
                        const bin = atob(b64);
                        const bytes = new Uint8Array(bin.length);
                        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                        const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
                        window.open(blobUrl, '_blank');
                        return;
                      } catch {}
                    }
                    window.open(fallbackUrl, '_blank');
                  }}>
                    <div className="pdf-icon-wrapper">
                      <div className="pdf-icon" style={{ backgroundColor: 'rgb(250, 66, 62)' }}>
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" className="pdf-icon-svg">
                          <path fillRule="evenodd" clipRule="evenodd" d="M11.2598 2.25191C11.8396 2.25191 12.2381 2.24808 12.6201 2.33981L12.8594 2.40719C13.0957 2.48399 13.3228 2.5886 13.5352 2.71871L13.6582 2.79879C13.9416 2.99641 14.1998 3.25938 14.5586 3.61813L15.5488 4.60836L15.833 4.89449C16.0955 5.16136 16.2943 5.38072 16.4482 5.6318L16.5703 5.84957C16.6829 6.07074 16.7691 6.30495 16.8271 6.54684L16.8574 6.69137C16.918 7.0314 16.915 7.39998 16.915 7.90719V13.0839C16.915 13.7728 16.9157 14.3301 16.8789 14.7802C16.8461 15.1808 16.781 15.5417 16.6367 15.8779L16.5703 16.0205C16.3049 16.5413 15.9008 16.9772 15.4053 17.2812L15.1865 17.4033C14.8099 17.5951 14.4041 17.6745 13.9463 17.7119C13.4961 17.7487 12.9391 17.749 12.25 17.749H7.75C7.06092 17.749 6.50395 17.7487 6.05371 17.7119C5.65317 17.6791 5.29227 17.6148 4.95606 17.4707L4.81348 17.4033C4.29235 17.1378 3.85586 16.7341 3.55176 16.2382L3.42969 16.0205C3.23787 15.6439 3.15854 15.2379 3.12109 14.7802C3.08432 14.3301 3.08496 13.7728 3.08496 13.0839V6.91695C3.08496 6.228 3.08433 5.67086 3.12109 5.22066C3.1585 4.76296 3.23797 4.35698 3.42969 3.98043C3.73311 3.38494 4.218 2.90008 4.81348 2.59664C5.19009 2.40484 5.59593 2.32546 6.05371 2.28805C6.50395 2.25126 7.06091 2.25191 7.75 2.25191H11.2598ZM7.75 3.58199C7.03896 3.58199 6.54563 3.58288 6.16211 3.61422C5.78642 3.64492 5.575 3.70168 5.41699 3.78219C5.0718 3.95811 4.79114 4.23874 4.61524 4.58395C4.53479 4.74193 4.47795 4.95354 4.44727 5.32906C4.41595 5.71254 4.41504 6.20609 4.41504 6.91695V13.0839C4.41504 13.7947 4.41594 14.2884 4.44727 14.6718C4.47798 15.0472 4.53477 15.259 4.61524 15.417L4.68555 15.5429C4.86186 15.8304 5.11487 16.0648 5.41699 16.2187L5.54688 16.2744C5.69065 16.3258 5.88016 16.3636 6.16211 16.3867C6.54563 16.418 7.03898 16.4189 7.75 16.4189H12.25C12.961 16.4189 13.4544 16.418 13.8379 16.3867C14.2135 16.356 14.425 16.2992 14.583 16.2187L14.709 16.1474C14.9963 15.9712 15.2308 15.7189 15.3848 15.417L15.4414 15.2861C15.4927 15.1425 15.5297 14.953 15.5527 14.6718C15.5841 14.2884 15.585 13.7947 15.585 13.0839V8.55758L13.3506 8.30953C12.2572 8.18804 11.3976 7.31827 11.2881 6.22359L11.0234 3.58199H7.75ZM12.6113 6.09176C12.6584 6.56193 13.0275 6.93498 13.4971 6.98727L15.5762 7.21871C15.5727 7.13752 15.5686 7.07109 15.5615 7.01266L15.5342 6.85738C15.5005 6.7171 15.4501 6.58135 15.3848 6.45309L15.3145 6.32711C15.2625 6.24233 15.1995 6.16135 15.0928 6.04488L14.6084 5.54879L13.6182 4.55856C13.2769 4.21733 13.1049 4.04904 12.9688 3.94234L12.8398 3.8525C12.7167 3.77705 12.5853 3.71637 12.4482 3.67184L12.3672 3.6484L12.6113 6.09176Z"></path>
                        </svg>
                      </div>
                    </div>
                    <div className="pdf-file-info">
                      <span className="small-pdf-file-name">{truncateFileName(getOriginalFileName())}</span>
                      <span className="pdf-file-size">PDF Document</span>
                    </div>
                  </div>
                )}
              </div>
            )}
            {(!isPdfMessage() || getMultiImageData().length > 0) && (
              <SimpleImageGallery key={`${session?.id}-${message.id}-user`} images={getMultiImageData()} onImageClick={handleMultiImageClick} onImageLoad={onImageLoad} />
            )}
          </div>
        )}

        {/* Footer row outside chat bubble: Action bar on the left, Timestamp on the right */}
        {(!message.isProcessing || isUser) && (
          <div className="chat-message-footer">
            {!isUser && session ? (
              <div className="gemini-actions-bar">
                {/* Thumbs Up (Default 5 Star) */}
                <button
                  type="button"
                  aria-label="Good response"
                  title="Good response"
                  className={`gemini-action-btn ${feedbackVote === 'up' ? 'active-up' : ''}`}
                  onClick={handleThumbsUp}
                >
                  <ThumbsUp size={15} fill={feedbackVote === 'up' ? 'currentColor' : 'none'} />
                </button>

                {/* Thumbs Down (Default 1 Star & Open Feedback Modal) */}
                <button
                  type="button"
                  aria-label="Bad response"
                  title="Bad response"
                  className={`gemini-action-btn ${feedbackVote === 'down' ? 'active-down' : ''}`}
                  onClick={handleThumbsDown}
                >
                  <ThumbsDown size={15} fill={feedbackVote === 'down' ? 'currentColor' : 'none'} />
                </button>

                {/* Subtle confirmation toast for Thumbs Up */}
                {showFeedbackToast && (
                  <span className="gemini-feedback-toast">
                    ✓ Thanks for your feedback!
                  </span>
                )}
              </div>
            ) : (
              <div />
            )}

            {timestamp && (
              <div className="chat-message-timestamp">
                {timestamp}
              </div>
            )}
          </div>
        )}

        {!isUser && session && (
          <MarkingFeedbackModal
            isOpen={isFeedbackModalOpen}
            onClose={() => setIsFeedbackModalOpen(false)}
            sessionId={session.id}
            modelUsed={session.sessionStats?.modelUsed || selectedModel}
            onRatingChange={onRatingChange}
          />
        )}
      </div>

      {isImageModeOpen && (
        <ImageModeModal
          isOpen={isImageModeOpen}
          onClose={() => setIsImageModeOpen(false)}
          images={isMultiImageMessage() ? (window as any).__currentSessionImages || [] : session ? getSessionImages(session) : []}
          initialImageIndex={isMultiImageMessage() ? (window as any).__currentImageIndex || 0 : session ? findImageIndex(getSessionImages(session), message.id) : 0}
        />
      )}
    </div>
  );
});

export default ChatMessage;
