import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Settings,
  Settings2,
  BookOpen,
  Clock,
  Trash2,
  Menu,
  X,
  Star,
  MoreHorizontal,
  Edit3,
  Heart,
  FileText,
  MessageSquare,
  Library,
  ClipboardCheck,

  BarChart3,
  Lock,
  ChevronDown,
  PanelLeft,
  User,
  Pin,
  PinOff,
  Search,
  RefreshCw
} from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useMarkingJob } from '../../contexts/MarkingJobContext';
import { useSubscription } from '../../hooks/useSubscription';
import MarkingHistoryService from '../../services/markingHistoryService';
import { simpleSessionService } from '../../services/markingApiService';
import { ensureStringContent } from '../../utils/contentUtils';
import EventManager, { EVENT_TYPES } from '../../utils/eventManager';

import type { UnifiedSession } from '../../types';
import ConfirmationModal from '../common/ConfirmationModal';
import './Sidebar.css';

// Define the types for the props this component receives from App.tsx
interface SidebarProps {
  isOpen?: boolean;
  onMarkingHistoryClick: (session: UnifiedSession) => void;
  onMarkingResultSaved: () => void;
  onMarkHomeworkClick: () => void;
  onMenuToggle: () => void;
}

// Define the type for the service response
interface MarkingHistoryResponse {
  success: boolean;
  sessions?: UnifiedSession[];
  rawCount?: number;
}

const SIDEBAR_PAGE_SIZE = 20;
const FOCUS_SYNC_THROTTLE_MS = 15_000;

function extractLastMessage(session: any): any {
  if (session?.lastMessage) return session.lastMessage;
  if (session?.lastMessagePreview) return session.lastMessagePreview;
  if (Array.isArray(session?.messages) && session.messages.length > 0) {
    const latest = [...session.messages].reverse().find((m: any) => m?.content && !m?.isProcessing);
    if (latest) {
      return {
        content: latest.content,
        role: latest.role,
        timestamp: latest.timestamp || latest.createdAt
      };
    }
  }
  return null;
}

function toLightweightSession(session: UnifiedSession, prev?: UnifiedSession): UnifiedSession {
  const preservedMessageType =
    prev && (prev.messageType === 'Marking' || prev.messageType === 'Question')
      ? prev.messageType
      : session.messageType || prev?.messageType;

  const lastMessage = extractLastMessage(session) || (prev ? extractLastMessage(prev) : null);

  return {
    id: session.id,
    title: session.title || prev?.title || 'Chat Session',
    userId: session.userId || prev?.userId || '',
    messageType: preservedMessageType,
    createdAt: session.createdAt || prev?.createdAt || new Date().toISOString(),
    updatedAt: session.updatedAt || prev?.updatedAt || session.createdAt || new Date().toISOString(),
    favorite: session.favorite ?? prev?.favorite ?? false,
    rating: session.rating ?? prev?.rating ?? 0,
    messages: [],
    ...(lastMessage ? { lastMessage } : {}),
    ...(((session as any).pinned ?? (prev as any)?.pinned) !== undefined
      ? { pinned: (session as any).pinned ?? (prev as any)?.pinned }
      : {}),
    ...(((session as any).isDeleted ?? (prev as any)?.isDeleted) !== undefined
      ? { isDeleted: Boolean((session as any).isDeleted ?? (prev as any)?.isDeleted) }
      : {}),
    ...(((session as any).deletedAt || (prev as any)?.deletedAt)
      ? { deletedAt: (session as any).deletedAt || (prev as any)?.deletedAt }
      : {}),
    ...(((session as any).userEmail || (prev as any)?.userEmail)
      ? { userEmail: (session as any).userEmail || (prev as any)?.userEmail }
      : {}),
    ...(((session as any).usageMode || (prev as any)?.usageMode)
      ? { usageMode: (session as any).usageMode || (prev as any)?.usageMode }
      : {}),
    ...(((session as any).studentScore || (prev as any)?.studentScore)
      ? { studentScore: (session as any).studentScore || (prev as any)?.studentScore }
      : {})
  } as UnifiedSession;
}

function sortSessions(sessions: UnifiedSession[]): UnifiedSession[] {
  return [...sessions].sort((a, b) => {
    const aPinned = (a as any).pinned === true;
    const bPinned = (b as any).pinned === true;
    if (aPinned && !bPinned) return -1;
    if (!aPinned && bPinned) return 1;

    const aTime = new Date(a.updatedAt || a.createdAt || 0).getTime();
    const bTime = new Date(b.updatedAt || b.createdAt || 0).getTime();
    return bTime - aTime;
  });
}

function getOldestCursor(sessions: UnifiedSession[]): string | undefined {
  let oldestTs = Infinity;
  let oldestValue: string | undefined;
  for (const s of sessions) {
    const raw = s.updatedAt || s.createdAt;
    if (!raw) continue;
    const ts = new Date(raw).getTime();
    if (!isNaN(ts) && ts < oldestTs) {
      oldestTs = ts;
      oldestValue = raw;
    }
  }
  return oldestValue;
}

function resolveQueryParams(tab: string, uid: string): { targetUserId: string; messageType: string | null } {
  if (tab === 'admin_all') return { targetUserId: 'all', messageType: null };
  if (tab === 'admin_subscriber') return { targetUserId: 'admin_subscriber', messageType: null };
  if (tab === 'mark') return { targetUserId: uid, messageType: 'Marking' };
  if (tab === 'question') return { targetUserId: uid, messageType: 'Question' };
  return { targetUserId: uid, messageType: null };
}

const Sidebar: React.FC<SidebarProps> = ({
  isOpen = true,
  onMarkingHistoryClick,
  onMarkHomeworkClick,
  onMenuToggle
}) => {
  const navigate = useNavigate();
  const { user, loading: authLoading, getAuthToken, isAdmin } = useAuth();
  const { jobsBySessionId, unreadSessionIds, dismissJob, markSessionRead } = useMarkingJob();
  const [chatSessions, setChatSessions] = useState<UnifiedSession[]>([]);
  const [activeTab, setActiveTab] = useState<string>(() => (isAdmin() ? 'admin_all' : 'all'));
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [dropdownSessionId, setDropdownSessionId] = useState<string | null>(null);
  const [isFilterDropdownOpen, setIsFilterDropdownOpen] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const activeRequestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const nextCursorRef = useRef<string | undefined>(undefined);
  const isLoadingMoreRef = useRef(false);
  const lastSyncAtRef = useRef(0);
  const hasInitializedAdminTab = useRef(isAdmin());

  const editInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const observerTarget = useRef<HTMLDivElement>(null);
  const { checkPermission, loading: subLoading } = useSubscription();
  const canAccessAnalysis = checkPermission('analysis');
  const [isUpgradeModalOpen, setIsUpgradeModalOpen] = useState(false);
  const [sessionToDelete, setSessionToDelete] = useState<string | null>(null);

  // Switch admins to 'admin_all' once when auth resolves (before first fetch)
  useEffect(() => {
    if (!user) {
      hasInitializedAdminTab.current = false;
      return;
    }
    if (isAdmin() && !hasInitializedAdminTab.current) {
      hasInitializedAdminTab.current = true;
      setActiveTab('admin_all');
    }
  }, [user, isAdmin]);

  // Initial / tab-change fetch (cancels any superseded request via AbortController)
  useEffect(() => {
    if (authLoading) return;

    if (!user?.uid) {
      abortControllerRef.current?.abort();
      setChatSessions([]);
      simpleSessionService.clearAllSessions();
      nextCursorRef.current = undefined;
      setHasMore(false);
      setInitialLoading(false);
      return;
    }

    // Wait for the admin-tab effect to flip activeTab to 'admin_all' so we don't fire a wasted 'all' fetch
    if (isAdmin() && !hasInitializedAdminTab.current) {
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const currentRequestId = ++activeRequestIdRef.current;

    setInitialLoading(true);
    setHasMore(true);
    nextCursorRef.current = undefined;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }

    let cancelled = false;

    const loadInitial = async () => {
      try {
        const authToken = await getAuthToken();
        if (!authToken || cancelled || currentRequestId !== activeRequestIdRef.current) {
          return;
        }

        const { targetUserId, messageType } = resolveQueryParams(activeTab, user.uid);
        const isFavoriteTab = activeTab === 'favorite';
        const response = await (MarkingHistoryService.getMarkingHistoryFromSessions as any)(
          targetUserId,
          SIDEBAR_PAGE_SIZE,
          authToken,
          undefined,
          messageType,
          null,
          { signal: controller.signal, compact: true, favorite: isFavoriteTab }
        ) as MarkingHistoryResponse;

        if (cancelled || currentRequestId !== activeRequestIdRef.current) {
          return;
        }

        if (response?.success && Array.isArray(response.sessions)) {
          const lightweight = response.sessions.map(s => toLightweightSession(s));
          setChatSessions(lightweight);
          nextCursorRef.current = getOldestCursor(lightweight);
          const rawCount = response.rawCount ?? response.sessions.length;
          setHasMore(!isFavoriteTab && rawCount >= SIDEBAR_PAGE_SIZE && Boolean(nextCursorRef.current));
          lastSyncAtRef.current = Date.now();
          simpleSessionService.updateSidebarSessionsBatch(lightweight);
        } else {
          console.error('Failed to load chat sessions');
        }
      } catch (error: any) {
        if (error?.name !== 'AbortError') {
          console.error('Failed to load chat sessions:', error);
        }
      } finally {
        if (!cancelled && currentRequestId === activeRequestIdRef.current) {
          setInitialLoading(false);
        }
      }
    };

    loadInitial();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [user?.uid, authLoading, activeTab, getAuthToken, isAdmin]);

  // Lightweight background head-sync when returning to the browser tab or clicking refresh
  const syncLatestHead = useCallback(async (force: boolean = false) => {
    if (!user?.uid || authLoading || initialLoading) return;
    if (!force && Date.now() - lastSyncAtRef.current < FOCUS_SYNC_THROTTLE_MS) return;

    const requestIdAtStart = activeRequestIdRef.current;
    if (force) setIsRefreshing(true);
    try {
      const authToken = await getAuthToken();
      if (!authToken || requestIdAtStart !== activeRequestIdRef.current) return;

      const { targetUserId, messageType } = resolveQueryParams(activeTab, user.uid);
      const isFavoriteTab = activeTab === 'favorite';
      const response = await (MarkingHistoryService.getMarkingHistoryFromSessions as any)(
        targetUserId,
        SIDEBAR_PAGE_SIZE,
        authToken,
        undefined,
        messageType,
        null,
        { compact: true, favorite: isFavoriteTab }
      ) as MarkingHistoryResponse;

      if (requestIdAtStart !== activeRequestIdRef.current) return;
      if (response?.success && Array.isArray(response.sessions)) {
        lastSyncAtRef.current = Date.now();
        const incoming = response.sessions.map(s => toLightweightSession(s));
        setChatSessions(prev => {
          if (isFavoriteTab) {
            return sortSessions(incoming);
          }
          const byId = new Map<string, UnifiedSession>();
          for (const s of prev) byId.set(s.id, s);
          for (const s of incoming) {
            byId.set(s.id, toLightweightSession(s, byId.get(s.id)));
          }
          return sortSessions(Array.from(byId.values()));
        });
        simpleSessionService.updateSidebarSessionsBatch(incoming);
      }
    } catch {
      // Non-fatal background sync
    } finally {
      if (force) setIsRefreshing(false);
    }
  }, [user?.uid, authLoading, initialLoading, activeTab, getAuthToken]);

  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        syncLatestHead();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [syncLatestHead]);

  // On-demand pagination: fetch next page only when user scrolls near the bottom
  const loadMoreSessions = useCallback(async () => {
    if (!user?.uid || isLoadingMoreRef.current || !hasMore || initialLoading) return;
    const cursor = nextCursorRef.current;
    if (!cursor) {
      setHasMore(false);
      return;
    }

    const requestIdAtStart = activeRequestIdRef.current;
    isLoadingMoreRef.current = true;
    setIsLoadingMore(true);
    try {
      const authToken = await getAuthToken();
      if (!authToken || requestIdAtStart !== activeRequestIdRef.current) return;

      const { targetUserId, messageType } = resolveQueryParams(activeTab, user.uid);
      const response = await (MarkingHistoryService.getMarkingHistoryFromSessions as any)(
        targetUserId,
        SIDEBAR_PAGE_SIZE,
        authToken,
        cursor,
        messageType,
        null,
        { compact: true }
      ) as MarkingHistoryResponse;

      if (requestIdAtStart !== activeRequestIdRef.current) {
        return;
      }

      if (response?.success && Array.isArray(response.sessions)) {
        const incoming = response.sessions.map(s => toLightweightSession(s));
        const rawCount = response.rawCount ?? response.sessions.length;
        const nextCursor = getOldestCursor(incoming);

        if (rawCount < SIDEBAR_PAGE_SIZE || !nextCursor || nextCursor === cursor) {
          setHasMore(false);
        }
        if (nextCursor && nextCursor !== cursor) {
          nextCursorRef.current = nextCursor;
        }

        setChatSessions(prev => {
          const existingIds = new Set(prev.map(s => s.id));
          const uniqueNew = incoming.filter(s => !existingIds.has(s.id));
          if (uniqueNew.length === 0) return prev;
          return [...prev, ...uniqueNew];
        });

        simpleSessionService.updateSidebarSessionsBatch(incoming);
      }
    } catch (error) {
      console.error('Failed to load more sessions:', error);
    } finally {
      isLoadingMoreRef.current = false;
      setIsLoadingMore(false);
    }
  }, [user?.uid, hasMore, initialLoading, getAuthToken, activeTab]);

  // Intersection Observer for on-demand Infinite Scroll
  useEffect(() => {
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0]?.isIntersecting && hasMore && !isLoadingMoreRef.current && !initialLoading) {
          loadMoreSessions();
        }
      },
      {
        root: scrollRef.current,
        rootMargin: '120px',
        threshold: 0.01
      }
    );

    const currentTarget = observerTarget.current;
    if (currentTarget) {
      observer.observe(currentTarget);
    }

    return () => {
      if (currentTarget) {
        observer.unobserve(currentTarget);
      }
    };
  }, [loadMoreSessions, hasMore, initialLoading]);


  useEffect(() => {
    const handleSessionUpdate = (event: CustomEvent<{ session: UnifiedSession }>) => {
      const { session: updatedSession } = event.detail;
      if (!updatedSession || !user?.uid) return;

      setChatSessions(prevSessions => {
        const safePrev = Array.isArray(prevSessions) ? prevSessions : [];
        const existingIndex = safePrev.findIndex(s => s.id === updatedSession.id);
        const prevSession = existingIndex !== -1 ? safePrev[existingIndex] : undefined;
        const lightweight = toLightweightSession(updatedSession, prevSession);

        const remaining = existingIndex !== -1
          ? safePrev.filter(s => s.id !== updatedSession.id)
          : safePrev;

        return sortSessions([lightweight, ...remaining]);
      });
    };
    const handleSessionDeleted = (event: CustomEvent<{ sessionId: string }>) => {
      const { sessionId } = event.detail;
      if (!sessionId) return;
      if (isAdmin() && (activeTab === 'admin_all' || activeTab === 'admin_subscriber')) {
        setChatSessions(prevSessions =>
          prevSessions.map(s =>
            s.id === sessionId
              ? ({ ...s, isDeleted: true, deletedAt: new Date().toISOString() } as UnifiedSession)
              : s
          )
        );
      } else {
        setChatSessions(prevSessions => prevSessions.filter(s => s.id !== sessionId));
      }
    };
    const cleanup = EventManager.listenToMultiple({
      [EVENT_TYPES.SESSION_UPDATED]: handleSessionUpdate,
      [EVENT_TYPES.SESSION_DELETED]: handleSessionDeleted,
      [EVENT_TYPES.USER_LOGGED_OUT]: () => setChatSessions([]),
    });
    return () => {
      cleanup();
    };
  }, [user?.uid, activeTab, isAdmin]);

  // Auto-sync selectedSessionId with the current session from the service
  useEffect(() => {
    const unsubscribe = simpleSessionService.subscribe((state: any) => {
      if (state.currentSession?.id) {
        setSelectedSessionId(state.currentSession.id);
      } else {
        setSelectedSessionId(null);
      }
    });

    // Initial sync
    const current = simpleSessionService.getCurrentSession() as UnifiedSession | null;
    if (current?.id) {
      setSelectedSessionId(current.id);
    }

    return unsubscribe;
  }, []);

  useEffect(() => {
    if (editingSessionId && editInputRef.current) {
      const input = editInputRef.current;
      input.focus();
      input.select();
      input.scrollLeft = 0;
    }
  }, [editingSessionId]);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (dropdownSessionId && !target.closest('.mark-history-actions-container')) {
        setDropdownSessionId(null);
      }
      if (isFilterDropdownOpen && !target.closest('.mark-history-filter-container')) {
        setIsFilterDropdownOpen(false);
      }
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [dropdownSessionId, isFilterDropdownOpen]);

  // Helper to close sidebar on mobile navigation
  const closeSidebarIfMobile = () => {
    if (window.innerWidth <= 768) {
      onMenuToggle();
    }
  };

  const handleGoToMarkHomework = () => {
    setSelectedSessionId(null);
    onMarkHomeworkClick();
    navigate('/app');
    closeSidebarIfMobile();
  };

  const handleSessionClick = (session: UnifiedSession) => {
    setSelectedSessionId(session.id);
    markSessionRead(session.id);
    onMarkingHistoryClick(session);
    closeSidebarIfMobile();
  };

  const handleDeleteSession = (sessionId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    setSessionToDelete(sessionId);
    setDropdownSessionId(null);
  };

  const confirmDeleteSession = async () => {
    if (!sessionToDelete) return;
    try {
      const authToken = await getAuthToken();
      if (!authToken) return;
      await MarkingHistoryService.deleteSession(sessionToDelete, authToken);
      const deletedId = sessionToDelete;
      setSessionToDelete(null);
      dismissJob(deletedId);
      markSessionRead(deletedId);
      EventManager.dispatch(EVENT_TYPES.SESSION_DELETED, { sessionId: deletedId });
      if (selectedSessionId === deletedId || window.location.pathname === `/app/${deletedId}`) {
        handleGoToMarkHomework();
      }
    } catch (error) {
      console.error('Error deleting session:', error);
      setSessionToDelete(null);
    }
  };

  const handleDropdownToggle = (sessionId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    setDropdownSessionId(prev => prev === sessionId ? null : sessionId);
  };

  const handleEditTitle = (session: UnifiedSession, event: React.MouseEvent) => {
    event.stopPropagation();
    setEditingSessionId(session.id);
    let fullTitle = session.title || 'Chat Session';
    if (fullTitle.endsWith('...')) {
      fullTitle = fullTitle.slice(0, -3).trim();
    }
    setEditingTitle(fullTitle);
    setDropdownSessionId(null);
  };

  const handleSaveTitle = async (sessionId: string) => {
    if (editingTitle.trim() === '') return;

    try {
      const authToken = await getAuthToken();
      if (!authToken) return;
      await MarkingHistoryService.updateSession(sessionId, { title: editingTitle.trim() }, authToken);
      const updatedSession = { ...chatSessions.find(s => s.id === sessionId), title: editingTitle.trim(), updatedAt: new Date().toISOString() } as UnifiedSession;
      EventManager.dispatch(EVENT_TYPES.SESSION_UPDATED, { session: updatedSession });
      simpleSessionService.setCurrentSession(updatedSession);
      setEditingSessionId(null);
    } catch (error) {
      console.error('Error updating session title:', error);
    }
  };

  const handleCancelEdit = () => {
    setEditingSessionId(null);
    setEditingTitle('');
  };

  const handleToggleFavorite = async (session: UnifiedSession, event: React.MouseEvent) => {
    event.stopPropagation();
    const newFavoriteStatus = !session.favorite;
    try {
      const authToken = await getAuthToken();
      if (!authToken) return;
      await MarkingHistoryService.updateSession(session.id, { favorite: newFavoriteStatus }, authToken);
      const updatedSession = { ...session, favorite: newFavoriteStatus, updatedAt: new Date().toISOString() };
      EventManager.dispatch(EVENT_TYPES.SESSION_UPDATED, { session: updatedSession } as any);
      setDropdownSessionId(null);
    } catch (error) {
      console.error('Error updating session favorite status:', error);
    }
  };

  const handleTogglePin = async (session: UnifiedSession, event: React.MouseEvent) => {
    event.stopPropagation();
    const newPinStatus = !(session as any).pinned;
    try {
      const authToken = await getAuthToken();
      if (!authToken) return;
      await MarkingHistoryService.updateSession(session.id, { pinned: newPinStatus }, authToken);
      const updatedSession = { ...session, pinned: newPinStatus, updatedAt: new Date().toISOString() };
      EventManager.dispatch(EVENT_TYPES.SESSION_UPDATED, { session: updatedSession } as any);
      setDropdownSessionId(null);
    } catch (error) {
      console.error('Error updating session pin status:', error);
    }
  };

  const filteredSessions = useMemo((): UnifiedSession[] => {
    let filtered: UnifiedSession[];
    switch (activeTab) {
      case 'mark':
        filtered = chatSessions.filter(
          session =>
            session.messageType === 'Marking' ||
            session.messageType === 'Mixed' ||
            (session as any).usageMode === 'marking'
        );
        break;
      case 'question':
        filtered = chatSessions.filter(
          session =>
            session.messageType === 'Question' ||
            (session as any).usageMode === 'question' ||
            (session as any).usageMode === 'model-answer'
        );
        break;
      case 'favorite':
        filtered = chatSessions.filter(session => session.favorite === true);
        break;
      default:
        filtered = chatSessions;
        break;
    }

    return sortSessions(filtered);
  }, [chatSessions, activeTab]);

  const getSessionTitle = (session: UnifiedSession) => {
    const isJobProcessing = jobsBySessionId[session.id]?.status === 'processing';
    if (isJobProcessing) {
      return 'Processing...';
    }
    let title = session.title || 'Chat Session';
    title = title.replace(/:::[^\s\n]+/g, '');
    title = title.replace(/\*\*/g, '').replace(/###/g, '').trim();
    return title || 'Chat Session';
  };

  const getLastMessage = (session: any) => {
    // Helper to detect model answer content
    const isModelAnswer = (content: string) => {
      return content && (
        content.includes('model-exam-header') ||
        content.includes('has-your-work-outer-container') ||
        content.includes('class="model_answer"')
      );
    };

    const cleanContent = (content: string) => {
      if (!content) return '';

      // Immediate check for Model Answer HTML signatures
      if (isModelAnswer(content)) {
        return "Model Answers Generated";
      }

      let clean = content;
      clean = clean.replace(/:::[^\s\n]+/g, '');
      // Strip HTML tags
      clean = clean.replace(/<[^>]*>/g, '');
      const labels = ['YOUR WORK:', 'REASONING:', 'SUMMARY:', 'CONTEXT:', 'STUDENT WORK:'];
      labels.forEach(label => {
        const regex = new RegExp(label, 'gi');
        clean = clean.replace(regex, '');
      });
      clean = clean.replace(/\*\*/g, '').replace(/###/g, '').trim();
      return clean;
    };

    if (session?.lastMessage?.content) {
      const contentStr = ensureStringContent(session.lastMessage.content);
      const cleaned = cleanContent(contentStr);
      if (cleaned.length > 0) {
        return cleaned.length > 30 ? `${cleaned.substring(0, 30)}...` : cleaned;
      }
    }

    if (session?.messages && session.messages.length > 0) {
      const lastMsgWithContent = [...session.messages].reverse().find(m => m.content && !m.isProcessing);
      if (lastMsgWithContent) {
        const contentStr = ensureStringContent(lastMsgWithContent.content);
        const cleaned = cleanContent(contentStr);
        if (cleaned.length > 0) {
          return cleaned.length > 30 ? `${cleaned.substring(0, 30)}...` : cleaned;
        }
      }
    }
    return 'No messages yet';
  };

  const formatSessionDate = (session: UnifiedSession) => {
    const dateStr = session.updatedAt || session.createdAt;
    if (!dateStr) return '';
    const sessionDate = new Date(dateStr);
    if (isNaN(sessionDate.getTime())) return '';
    const now = new Date();
    const isSameDay = sessionDate.toDateString() === now.toDateString();
    if (isSameDay) {
      return sessionDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    } else {
      return sessionDate.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }
  };

  return (
    <div className={`sidebar ${!isOpen ? 'collapsed' : ''}`}>
      <div className="sidebar-content">
        <div className="sidebar-header">
          <div className="sidebar-logo" onClick={handleGoToMarkHomework}>
            <img src="/images/logo.png" alt="AI Marking Logo" className="sidebar-logo-img" />
            <div>
              <h1 className="sidebar-logo-text">AI Marking</h1>
            </div>
          </div>
          <button className="sidebar-menu-toggle" onClick={onMenuToggle} aria-label="Toggle menu">
            <PanelLeft size={18} />
          </button>
        </div>


        <div className="sidebar-menu-group">
          <div className="sidebar-section-header-row">
            <div className="sidebar-section-header">MAIN</div>
          </div>
          <button className="mark-homework-main-btn" onClick={handleGoToMarkHomework}>
            <ClipboardCheck size={20} />
            <span>New Marking</span>
          </button>
          <button
            className="mark-homework-main-btn"
            onClick={() => {
              navigate('/library');
              closeSidebarIfMobile();
            }}
            style={{ marginTop: '8px' }}
          >
            <Library size={20} />
            <span>Library</span>
          </button>
          <button
            className="mark-homework-main-btn search-btn-desktop"
            onClick={() => {
              navigate('/search');
              closeSidebarIfMobile();
            }}
            style={{ marginTop: '8px' }}
          >
            <Search size={20} />
            <span>Search</span>
          </button>
          <button
            className={`mark-homework-main-btn ${(!user || !canAccessAnalysis) ? 'disabled-feature' : ''}`}
            onClick={() => {
              if (user && canAccessAnalysis) {
                navigate('/analysis');
                closeSidebarIfMobile();
              } else {
                setIsUpgradeModalOpen(true);
              }
            }}
            style={{ marginTop: '8px', opacity: (user && canAccessAnalysis) ? 1 : 0.6 }}
            title={!user ? "Sign up to access Analysis" : (!canAccessAnalysis ? "Available on Pro and Ultra plans" : "Analysis")}
          >
            {(user && canAccessAnalysis) ? <BarChart3 size={20} /> : <Lock size={20} />}
            <span>Analysis</span>
          </button>
        </div>

        <ConfirmationModal
          isOpen={isUpgradeModalOpen}
          onClose={() => setIsUpgradeModalOpen(false)}
          onConfirm={() => {
            setIsUpgradeModalOpen(false);
            if (!user) {
              navigate('/login');
              EventManager.dispatch(EVENT_TYPES.OPEN_AUTH_MODAL, { mode: 'signup' });
            } else {
              navigate('/upgrade', { state: { fromApp: true } });
            }
          }}
          title={!user ? "Authentication Required" : "Upgrade Required"}
          message={!user
            ? "Analysis feature is available on Pro and Ultra plans. Please sign up or log in to access this feature and unlock diagnostic insights."
            : "Analysis feature is available on Pro and Ultra plans. Would you like to upgrade now and unlock diagnostic insights?"}
          confirmText={!user ? "Sign Up / Log In" : "Upgrade to Pro"}
          cancelText="Maybe later"
          variant="primary"
          icon={<BarChart3 size={24} />}
        />

        <ConfirmationModal
          isOpen={!!sessionToDelete}
          onClose={() => setSessionToDelete(null)}
          onConfirm={confirmDeleteSession}
          title="Delete Session"
          message="Are you sure you want to delete this session? This action cannot be undone."
          confirmText="Delete"
          cancelText="Cancel"
          variant="danger"
          icon={<Trash2 size={24} />}
        />
        <div className="sidebar-section">
          {user ? (
            <>
              <div className="sidebar-section-header-row">
                <div className="sidebar-section-header">RECENT PAPERS</div>
                <div className="sidebar-history-controls">
                  <button
                    className={`sidebar-refresh-btn ${isRefreshing ? 'spinning' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      syncLatestHead(true);
                    }}
                    disabled={isRefreshing || initialLoading}
                    title="Refresh history"
                    aria-label="Refresh history"
                  >
                    <RefreshCw size={13} />
                  </button>
                  <div className="mark-history-filter-container">
                    <button
                      className="mark-history-filter-trigger"
                      onClick={(e) => { e.stopPropagation(); setIsFilterDropdownOpen(!isFilterDropdownOpen); }}
                    >
                      <span>{activeTab === 'all' ? 'All' : (activeTab === 'admin_all' ? 'All Users' : (activeTab === 'admin_subscriber' ? 'All Subscribers' : activeTab.charAt(0).toUpperCase() + activeTab.slice(1)))}</span>
                      <ChevronDown size={14} className={`filter-chevron ${isFilterDropdownOpen ? 'open' : ''}`} />
                    </button>
                    {isFilterDropdownOpen && (
                      <div className="mark-history-filter-dropdown">
                        <div className={`filter-option ${activeTab === 'all' ? 'selected' : ''}`} onClick={() => { setActiveTab('all'); setIsFilterDropdownOpen(false); }}>All</div>
                        <div className={`filter-option ${activeTab === 'mark' ? 'selected' : ''}`} onClick={() => { setActiveTab('mark'); setIsFilterDropdownOpen(false); }}>Mark</div>
                        <div className={`filter-option ${activeTab === 'question' ? 'selected' : ''}`} onClick={() => { setActiveTab('question'); setIsFilterDropdownOpen(false); }}>Question</div>
                        <div className={`filter-option ${activeTab === 'favorite' ? 'selected' : ''}`} onClick={() => { setActiveTab('favorite'); setIsFilterDropdownOpen(false); }}>Favorite</div>
                        {isAdmin() && (
                          <>
                            <div className={`filter-option ${activeTab === 'admin_all' ? 'selected' : ''}`} onClick={() => { setActiveTab('admin_all'); setIsFilterDropdownOpen(false); }}>All Users</div>
                            <div className={`filter-option ${activeTab === 'admin_subscriber' ? 'selected' : ''}`} onClick={() => { setActiveTab('admin_subscriber'); setIsFilterDropdownOpen(false); }}>All Subscribers</div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="mark-history-scrollable" ref={scrollRef}>
                {initialLoading && filteredSessions.length === 0 ? (
                  <div className="mark-history-skeleton-list" aria-label="Loading history">
                    {Array.from({ length: 5 }).map((_, idx) => (
                      <div key={idx} className="mark-history-skeleton-item">
                        <div className="mark-history-skeleton-line title" />
                        <div className="mark-history-skeleton-line subtitle" />
                      </div>
                    ))}
                  </div>
                ) : filteredSessions.length > 0 ? (
                  <>
                    {filteredSessions.map((session) => {
                      const showAdminEmailOnHover = isAdmin() && (activeTab === 'admin_all' || activeTab === 'admin_subscriber');
                      const adminEmailLabel = (session as any).userEmail || `User: ${session.userId}`;
                      return (
                      <div
                        key={session.id}
                        className={`mark-history-item ${selectedSessionId === session.id ? 'active' : ''} ${dropdownSessionId === session.id ? 'has-open-dropdown' : ''} ${(session as any).isDeleted ? 'is-deleted' : ''}`}
                        onClick={() => handleSessionClick(session)}
                      >
                        <div className="mark-history-content">
                          <div className="mark-history-item-top-row">
                            <div className="mark-history-item-title">
                              {editingSessionId === session.id ? (
                                <input
                                  ref={editInputRef}
                                  type="text"
                                  className="title-edit-input"
                                  value={editingTitle}
                                  onChange={(e) => setEditingTitle(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      handleSaveTitle(session.id);
                                    }
                                    if (e.key === 'Escape') {
                                      e.preventDefault();
                                      handleCancelEdit();
                                    }
                                  }}
                                  onBlur={() => handleSaveTitle(session.id)}
                                  style={{ width: '100%' }}
                                />
                              ) : (
                                <span
                                  className="mark-history-item-title-text"
                                  title={getSessionTitle(session)}
                                >
                                  {getSessionTitle(session)}
                                </span>
                              )}
                            </div>
                            <div className="mark-history-status-indicators">
                              {jobsBySessionId[session.id]?.status === 'processing' && (
                                <span
                                  className="sidebar-job-spinner"
                                  title="Processing"
                                  style={{
                                    width: '12px',
                                    height: '12px',
                                    border: '2px solid rgba(148,163,184,0.3)',
                                    borderTopColor: '#38bdf8',
                                    borderRadius: '50%',
                                    display: 'inline-block',
                                    animation: 'spin 1s linear infinite'
                                  }}
                                />
                              )}
                              {jobsBySessionId[session.id]?.status !== 'processing' && unreadSessionIds?.[session.id] && (
                                <span
                                  className="sidebar-unread-dot"
                                  title="Completed — unread"
                                />
                              )}
                              {session.favorite && <Star size={12} className="favorite-star-sidebar" />}
                              {(session as any).pinned && <Pin size={12} className="pinned-icon-sidebar" />}
                              {(session as any).isDeleted && (
                                <span className="deleted-icon-sidebar" title="Deleted">
                                  <Trash2 size={12} />
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="mark-history-item-bottom-row">
                            <div className={`mark-history-last-message ${showAdminEmailOnHover ? 'has-admin-email' : ''}`}>
                              <span className="mark-history-last-message-text">{getLastMessage(session)}</span>
                              {showAdminEmailOnHover && (
                                <span className="mark-history-user-email" title={adminEmailLabel}>{adminEmailLabel}</span>
                              )}
                            </div>
                            <div className="mark-history-meta">
                              <span className="mark-history-time">{formatSessionDate(session)}</span>
                              <div className={`mark-history-actions-container ${dropdownSessionId === session.id ? 'dropdown-open' : ''}`}>
                                <button className="mark-history-dropdown-btn" onClick={(e) => handleDropdownToggle(session.id, e)}>
                                  <MoreHorizontal size={16} />
                                </button>
                                {dropdownSessionId === session.id && (
                                  <div className="mark-history-dropdown">
                                    <div className="dropdown-item" onClick={(e) => handleEditTitle(session, e)}><Edit3 size={16} /><span>Rename</span></div>
                                    <div className="dropdown-item" onClick={(e) => handleTogglePin(session, e)}>
                                      {(session as any).pinned ? <PinOff size={16} /> : <Pin size={16} />}
                                      <span>{(session as any).pinned ? 'Unpin' : 'Pin'}</span>
                                    </div>
                                    <div className="dropdown-item" onClick={(e) => handleToggleFavorite(session, e)}><Heart size={16} /><span>{session.favorite ? 'Unfavorite' : 'Favorite'}</span></div>
                                    {!(session as any).isDeleted && (
                                      <div className="dropdown-item danger" onClick={(e) => handleDeleteSession(session.id, e)}><Trash2 size={16} /><span>Delete</span></div>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                      );
                    })}
                    {/* Intersection Observer Sentinel */}
                    {activeTab !== 'favorite' && hasMore && (
                      <div ref={observerTarget} className="mark-history-load-more">
                        {isLoadingMore ? (
                          <div className="loading-spinner-small" />
                        ) : (
                          <div style={{ height: '20px' }} />
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="mark-history-empty">
                    <Clock size={24} style={{ opacity: 0.3, marginBottom: '8px' }} />
                    <p>No history yet</p>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="guest-history-cta">
              <div className="guest-cta-icon-bg">
                <Clock size={24} className="guest-cta-icon" />
              </div>
              <h3>Save your history</h3>
              <p>Sign up to save your marking results and sync them across all your devices.</p>
              <button
                className="guest-cta-btn"
                onClick={() => EventManager.dispatch(EVENT_TYPES.OPEN_AUTH_MODAL, { mode: 'signup' })}
              >
                Sign up for free
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="admin-section">
        <div className="admin-link" onClick={() => {
          if (user) {
            EventManager.dispatch('OPEN_PROFILE_MODAL', { tab: 'account' });
            closeSidebarIfMobile();
          } else {
            EventManager.dispatch(EVENT_TYPES.OPEN_AUTH_MODAL, { mode: 'login' });
          }
        }}>
          <User className="text-[var(--icon-secondary)]" size={18} />
          <span>{user ? 'Account' : 'Sign In'}</span>
        </div>

        {isAdmin() && (
          <div className="admin-link" onClick={() => {
            navigate('/admin');
            closeSidebarIfMobile();
          }}>
            <Settings size={16} />
            <span>Admin</span>
          </div>
        )}
      </div>

      </div >
  );
};

export default Sidebar;
