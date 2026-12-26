import React, { useState, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import { ModelProvider } from './contexts/ModelContext';
import { MarkingPageProvider } from './contexts/MarkingPageContext';
import { MarkingJobProvider } from './contexts/MarkingJobContext';
import ProtectedRoute from './components/auth/ProtectedRoute';
import OptionalAuthRoute from './components/auth/OptionalAuthRoute';
import { Sidebar, Header } from './components/layout';
import AdminPage from './components/admin/AdminPage';
import MarkingPage from './pages/MarkingPage';
import LibraryPage from './pages/LibraryPage';
import AnalysisPage from './pages/AnalysisPage';
import Login from './components/auth/Login';
import SubscriptionPage from './components/subscription/SubscriptionPage';
import MobileCameraPage from './pages/MobileCameraPage';
import UnifiedProfileModal from './components/profile/UnifiedProfileModal';
import GuestLimitModal from './components/common/GuestLimitModal';
import AnalyticsTracker from './components/common/AnalyticsTracker';
import AccuracyPage from './pages/AccuracyPage';
import ProgrammaticLandingPage from './pages/ProgrammaticLandingPage';
import SearchPage from './pages/SearchPage';
import EventManager, { EVENT_TYPES } from './utils/eventManager';
import { trackFunnelEvent } from './utils/funnelTracker';
import { clearLandingExamContext } from './utils/landingContext';
import useTheme from './hooks/useTheme';
import LandingPage from './pages/LandingPage';
import { HelmetProvider } from 'react-helmet-async';
import ScrollToTop from './components/common/ScrollToTop';
import PrivacyPage from './pages/PrivacyPage';
import TermsPage from './pages/TermsPage';
import FeaturesPage from './pages/FeaturesPage';
import AboutPage from './pages/AboutPage';
import CompareChatGPTPage from './pages/CompareChatGPTPage';
import CompareSaveMyExamsPage from './pages/CompareSaveMyExamsPage';
import AqaLandingPage from './pages/AqaLandingPage';
import EdexcelLandingPage from './pages/EdexcelLandingPage';
import OcrLandingPage from './pages/OcrLandingPage';
import NotFoundPage from './pages/NotFoundPage';
import './App.css';

// Define the type for the marking result prop
interface MarkingResult {
  id: string;
}

// Layout wrapper moved outside to prevent infinite render loops
interface MainLayoutWrapperProps {
  children: React.ReactNode;
  hideHeader?: boolean;
  rightSideClass?: string;
  isSpecialRoute: boolean;
  isSidebarOpen: boolean;
  setIsSidebarOpen: (open: boolean) => void;
  handleMarkingHistoryClick: (result: any) => void;
  handleMarkHomeworkClick: () => void;
  handleMarkingResultSaved: () => void;
  isChatMode: boolean;
  isProcessing: boolean;
  isHistoryLoading: boolean;
}

const MainLayoutWrapper = ({
  children,
  hideHeader = false,
  rightSideClass = "",
  isSpecialRoute,
  isSidebarOpen,
  setIsSidebarOpen,
  handleMarkingHistoryClick,
  handleMarkHomeworkClick,
  handleMarkingResultSaved,
  isChatMode,
  isProcessing,
  isHistoryLoading
}: MainLayoutWrapperProps) => (
  <div className="app-body">
    {isSidebarOpen && window.innerWidth <= 768 && (
      <div className="mobile-sidebar-overlay" onClick={() => setIsSidebarOpen(false)} />
    )}
    {!isSpecialRoute && (
      <Sidebar
        isOpen={isSidebarOpen}
        onMarkingHistoryClick={handleMarkingHistoryClick}
        onMarkHomeworkClick={handleMarkHomeworkClick}
        onMenuToggle={() => setIsSidebarOpen(!isSidebarOpen)}
        onMarkingResultSaved={handleMarkingResultSaved}
      />
    )}
    <div className={`right-side ${rightSideClass}`}>
      {/* Full-panel Loading Overlay */}
      {isHistoryLoading && (
        <div className="history-loading-overlay">
          <div className="history-loading-content">
            <div className="loading-spinner" />
            <p className="loading-text">Loading History...</p>
          </div>
        </div>
      )}
      {!hideHeader && !isSpecialRoute && (
        <Header onMenuToggle={() => setIsSidebarOpen(!isSidebarOpen)} isSidebarOpen={isSidebarOpen} />
      )}
      <div className="main-content">
        {children}
      </div>
    </div>
  </div>
);

function AppContent() {
  const navigate = useNavigate();
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(window.innerWidth > 768);
  const [selectedMarkingResult, setSelectedMarkingResult] = useState<MarkingResult | null>(null);
  const [markHomeworkResetKey, setMarkHomeworkResetKey] = useState<number>(0);
  const [isChatMode, setIsChatMode] = useState<boolean>(false);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isHistoryLoading, setIsHistoryLoading] = useState<boolean>(false);

  const [autoSplit, setAutoSplit] = useState<boolean>(false);
  const [initialImageIndex, setInitialImageIndex] = useState<number>(0);
  const [isGuestLimitModalOpen, setIsGuestLimitModalOpen] = useState(false);
  const [guestLimitRequestType, setGuestLimitRequestType] = useState<string>('marking');

  // Listen for custom event to load marking session from other pages
  useEffect(() => {
    const handleLoadMarkingSession = async (event: CustomEvent<{
      session: MarkingResult & { id: string, messages?: any[] },
      autoSplit?: boolean,
      initialImageIndex?: number
    }>) => {
      const { session, autoSplit, initialImageIndex } = event.detail;

      // Set initial values
      setAutoSplit(autoSplit || false);
      setInitialImageIndex(initialImageIndex || 0);

      if (session?.id && !window.location.pathname.startsWith(`/app/${session.id}`)) {
        navigate(`/app/${session.id}`);
      }

      // If session is incomplete (missing messages), fetch it
      if (!session.messages) {
        try {
          const { simpleSessionService } = await import('./services/markingApiService');
          const response = await simpleSessionService.getSession(session.id);
          if (response.success && response.session) {
            setSelectedMarkingResult(response.session);
          } else {
            setSelectedMarkingResult(session);
          }
        } catch (error) {
          console.error('Error loading session from ID:', error);
          setSelectedMarkingResult(session);
        }
      } else {
        setSelectedMarkingResult(session);
      }
    };

    window.addEventListener('loadMarkingSession', handleLoadMarkingSession as any);

    // Listen for other UI events
    const cleanup = EventManager.listenToMultiple({
      [EVENT_TYPES.OPEN_GUEST_LIMIT_MODAL]: (event: any) => {
        const reqType = event?.detail?.requestType || event?.requestType || 'marking';
        setGuestLimitRequestType(reqType);
        setIsGuestLimitModalOpen(true);
      },
      [EVENT_TYPES.OPEN_AUTH_MODAL]: (event: any) => {
        const mode = event?.detail?.mode;
        navigate('/login', { state: { mode, returnTo: window.location.pathname } });
      }
    });

    return () => {
      window.removeEventListener('loadMarkingSession', handleLoadMarkingSession as any);
      cleanup();
    };
  }, [navigate]);

  const handleMarkingHistoryClick = async (result: MarkingResult & { id: string }) => {
    setIsHistoryLoading(true);
    navigate(`/app/${result.id}`);
    try {
      const { simpleSessionService } = await import('./services/markingApiService');
      const cached = (simpleSessionService as any).getCachedSession?.(result.id);
      const response = await simpleSessionService.getSession(result.id);
      const latestCached = (simpleSessionService as any).getCachedSession?.(result.id) || cached;
      if (response.success && response.session) {
        const serverMsgs = Array.isArray(response.session.messages) ? response.session.messages : [];
        const cachedMsgs = Array.isArray(latestCached?.messages) ? latestCached.messages : [];
        const inFlightAssistantMsg = [...cachedMsgs].reverse().find((m: any) => m.role === 'assistant' && m.isProcessing);
        const serverHasCompletedAssistant = serverMsgs.some((m: any) => m.role === 'assistant' && !m.isProcessing);
        const cachedHasCompletedAssistant = cachedMsgs.some((m: any) => m.role === 'assistant' && !m.isProcessing);

        if (inFlightAssistantMsg && !serverHasCompletedAssistant) {
          const lastServerMsg = serverMsgs[serverMsgs.length - 1];
          const lastServerTs = lastServerMsg
            ? new Date(lastServerMsg.timestamp || lastServerMsg.createdAt || 0).getTime()
            : 0;
          const inFlightTs = new Date(inFlightAssistantMsg.timestamp || 0).getTime();
          const orderedInFlightMsg =
            lastServerTs > 0 && inFlightTs <= lastServerTs
              ? { ...inFlightAssistantMsg, timestamp: new Date(lastServerTs + 1).toISOString() }
              : inFlightAssistantMsg;
          setSelectedMarkingResult({
            ...response.session,
            title: latestCached?.title === 'Processing...' ? 'Processing...' : response.session.title,
            messages: [...serverMsgs, orderedInFlightMsg]
          });
        } else if (!serverHasCompletedAssistant && cachedHasCompletedAssistant) {
          setSelectedMarkingResult(latestCached);
        } else {
          setSelectedMarkingResult(response.session);
        }
      } else if (latestCached && Array.isArray(latestCached.messages) && latestCached.messages.length > 0) {
        setSelectedMarkingResult({
          ...latestCached,
          ...(response?.progressData ? { progressData: response.progressData } : {})
        });
      } else {
        setSelectedMarkingResult(result);
      }
    } catch (error) {
      console.error('Error fetching session data:', error);
      const { simpleSessionService } = await import('./services/markingApiService');
      const cached = (simpleSessionService as any).getCachedSession?.(result.id);
      setSelectedMarkingResult(cached || result);
    } finally {
      setIsHistoryLoading(false);
    }
  };

  const handleMarkHomeworkClick = () => {
    trackFunnelEvent('workspace_reset_clicked', {});
    clearLandingExamContext();
    window.dispatchEvent(new CustomEvent('workspaceReset'));
    setSelectedMarkingResult(null);
    setMarkHomeworkResetKey(prev => prev + 1);
    navigate('/app');
  };

  // 👇 FIX: Add the missing handleMarkingResultSaved function.
  // This is required by the Sidebar's props, even if it's now obsolete.
  const handleMarkingResultSaved = () => {
    // This function is kept for prop compatibility. The event-driven
    // architecture in the sidebar handles the actual data refresh.
  };

  const location = useLocation();

  // Determine if we should hide the Sidebar/Header for certain routes
  const isSpecialRoute = ['/login', '/pricing'].includes(location.pathname);

  // Common props for the layout wrapper
  const layoutProps = {
    isSpecialRoute,
    isSidebarOpen,
    setIsSidebarOpen,
    handleMarkingHistoryClick,
    handleMarkHomeworkClick,
    handleMarkingResultSaved,
    isChatMode,
    isProcessing,
    isHistoryLoading
  };

  return (
    <div className="app-container">
      <Routes>
        <Route path="/login" element={<Login />} />

        <Route path="/pricing" element={
          <OptionalAuthRoute>
            <SubscriptionPage />
          </OptionalAuthRoute>
        } />
        <Route path="/upgrade" element={<Navigate to="/pricing" replace />} />

        <Route path="/library" element={
          <OptionalAuthRoute>
            <MainLayoutWrapper {...layoutProps} hideHeader={true}>
              <LibraryPage setSidebarOpen={setIsSidebarOpen} />
            </MainLayoutWrapper>
          </OptionalAuthRoute>
        } />

        <Route path="/analysis" element={
          <OptionalAuthRoute>
            <MainLayoutWrapper {...layoutProps} hideHeader={true}>
              <AnalysisPage setSidebarOpen={setIsSidebarOpen} />
            </MainLayoutWrapper>
          </OptionalAuthRoute>
        } />

        <Route path="/search" element={
          <OptionalAuthRoute>
            <MainLayoutWrapper {...layoutProps} hideHeader={true}>
              <SearchPage 
                setSidebarOpen={setIsSidebarOpen} 
                onNewChat={handleMarkHomeworkClick}
              />
            </MainLayoutWrapper>
          </OptionalAuthRoute>
        } />

        <Route path="/admin" element={
          <ProtectedRoute requireAdmin={true}>
            <MainLayoutWrapper {...layoutProps}>
              <AdminPage />
            </MainLayoutWrapper>
          </ProtectedRoute>
        } />


        <Route path="/app/:sessionId?" element={
          <OptionalAuthRoute>
            <MainLayoutWrapper {...layoutProps} rightSideClass={isChatMode ? 'chat-mode' : ''}>
              <div className="mark-homework-main-content">
                <MarkingPageProvider
                  resetSignal={markHomeworkResetKey}
                  selectedMarkingResult={selectedMarkingResult}
                  isHistoryLoading={isHistoryLoading}
                  onPageModeChange={setIsChatMode}
                  onProcessingChange={setIsProcessing}
                  setSidebarOpen={setIsSidebarOpen}
                  autoSplit={autoSplit}
                  initialImageIndex={initialImageIndex}
                >
                  <MarkingPage noIndex={true} />
                </MarkingPageProvider>
              </div>
            </MainLayoutWrapper>
          </OptionalAuthRoute>
        } />


        <Route path="/accuracy" element={<AccuracyPage />} />

        {/* NEW Keyword-Rich SEO Routes */}
        <Route path="/mark-aqa-gcse-maths-past-papers" element={<AqaLandingPage />} />
        <Route path="/mark-edexcel-gcse-maths-past-papers" element={<EdexcelLandingPage />} />
        <Route path="/mark-ocr-gcse-maths-past-papers" element={<OcrLandingPage />} />

        {/* Dedicated English Language Route Aliases (Pointing to the same components) */}
        <Route path="/mark-aqa-gcse-english-language-past-papers" element={<AqaLandingPage />} />
        <Route path="/mark-edexcel-gcse-english-language-past-papers" element={<EdexcelLandingPage />} />
        <Route path="/mark-ocr-gcse-english-language-past-papers" element={<OcrLandingPage />} />

        {/* Dedicated UK & International Handwritten Exam Landing Pages (React Router v6 full-segment params) */}
        <Route path="/exams/:examSlug" element={<ProgrammaticLandingPage />} />
        <Route path="/exams/:qualification/:examBoard/:subject" element={<ProgrammaticLandingPage />} />
        <Route path="/exams/:qualification/:examBoard/:subject/:year" element={<ProgrammaticLandingPage />} />

        {/* Legacy SEO Routes (Keep for compatibility) */}
        <Route path="/gcse-maths-marking/:examBoard" element={<ProgrammaticLandingPage />} />
        <Route path="/gcse-maths-marking/:examBoard/:year" element={<ProgrammaticLandingPage />} />

        <Route path="/" element={<LandingPage />} />
        <Route path="/mobile-upload/:sessionId" element={<MobileCameraPage />} />

        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/features" element={<FeaturesPage />} />
        <Route path="/about" element={<AboutPage />} />
        <Route path="/compare/vs-chatgpt" element={<CompareChatGPTPage />} />
        <Route path="/compare/vs-save-my-exams" element={<CompareSaveMyExamsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
      <GuestLimitModal
        isOpen={isGuestLimitModalOpen}
        requestType={guestLimitRequestType}
        onClose={() => setIsGuestLimitModalOpen(false)}
      />
    </div>
  );
}


const App: React.FC = () => {
  // Initialize theme
  useTheme();

  return (
    <HelmetProvider>
      <AuthProvider>
        <ModelProvider>
          <Router future={{
            v7_startTransition: true,
            v7_relativeSplatPath: true
          }}>
            <ScrollToTop />
            <AnalyticsTracker />
            <MarkingJobProvider>
              <AppContent />
            </MarkingJobProvider>
            <UnifiedProfileModal />
          </Router>
        </ModelProvider>
      </AuthProvider>
    </HelmetProvider>
  );
}

export default App;
