/**
 * Simple Session Service
 * This is the definitive version with the correct asynchronous state handling.
 */
import API_CONFIG from '../config/api';
import { consumePendingPreInspectContext } from './preInspectService';
import apiClient from './apiClient';

let getAuthTokenFromContext = null;
// A placeholder for the API controls from the useApiProcessor hook.
let apiControls = {
  stopAIThinking: () => console.warn('stopAIThinking not yet initialized'),
  stopProcessing: () => console.warn('stopProcessing not yet initialized'),
  handleError: (err) => console.error("Service error handler not initialized", err),
};

const tagTransportError = (error) => {
  if (!error) return error;
  const msg = String(error.message || error);
  if (
    error.name === 'TypeError' ||
    error.name === 'AbortError' ||
    msg.includes('Failed to fetch') ||
    msg.includes('NetworkError') ||
    msg.includes('Load failed') ||
    msg.includes('network error') ||
    msg.includes('Stream disconnected unexpectedly') ||
    msg.includes('ERR_NETWORK') ||
    msg.includes('ERR_INTERNET_DISCONNECTED')
  ) {
    error.isTransportDisconnect = true;
  }
  return error;
};

class SimpleSessionService {
  constructor() {
    this.state = {
      currentSession: null,
      sidebarSessions: []
    };
    this.MAX_SIDEBAR_SESSIONS = 50;
    this.listeners = new Set();
    this.processingSessions = new Set(); // Track sessions being processed
    this.inMemorySessionCache = new Map(); // Keep active/processing sessions in memory across sidebar switches
  }

  // A method to receive the state controls from the context.
  setApiControls = (controls) => {
    apiControls = controls;
  }

  /** @param {string | null} [targetSessionId] */
  stopAIThinking = (targetSessionId = null) => {
    apiControls.stopAIThinking(targetSessionId);
  }

  /** @param {string | null} [targetSessionId] */
  stopProcessing = (targetSessionId = null) => {
    apiControls.stopProcessing(targetSessionId);
  }

  /** @param {any} error */
  handleError = (error) => {
    apiControls.handleError(error);
  }

  /**
   * @param {string} clientSessionId
   * @param {string} [title]
   * @param {Record<string, any>} [extra]
   */
  initClientSession = (clientSessionId, title = 'Processing...', extra = {}) => {
    if (!clientSessionId) return null;
    const existing = this.state.currentSession;
    if (existing && existing.id === clientSessionId) {
      this.inMemorySessionCache.set(clientSessionId, existing);
      return existing;
    }
    const cached = this.inMemorySessionCache.get(clientSessionId);
    if (cached && Array.isArray(cached.messages) && cached.messages.length > 0) {
      const restored = {
        ...cached,
        title: title && title !== 'Processing...' ? title : (cached.title || title),
        ...extra
      };
      this.inMemorySessionCache.set(clientSessionId, restored);
      this.setState({ currentSession: restored });
      return restored;
    }
    const newSession = {
      id: clientSessionId,
      title,
      messages: [],
      sessionStats: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra
    };
    this.inMemorySessionCache.set(clientSessionId, newSession);
    this.setState({ currentSession: newSession });
    return newSession;
  }

  getCachedSession = (sessionId) => {
    if (!sessionId) return null;
    if (this.state.currentSession?.id === sessionId) {
      return this.state.currentSession;
    }
    return this.inMemorySessionCache.get(sessionId) || null;
  }

  setAuthContext = (authContext) => {
    getAuthTokenFromContext = authContext.getAuthToken;
  }

  getAuthToken = async () => {
    try {
      const { auth } = await import('../config/firebase');
      if (!auth) return null;
      const user = auth.currentUser;
      if (user) {
        return await user.getIdToken();
      }
      return null;
    } catch (error) {
      console.warn('Failed to get auth token:', error);
      return null;
    }
  }

  setState = (updates) => {
    const newState = typeof updates === 'function' ? updates(this.state) : updates;
    this.state = { ...this.state, ...newState };
    this.notifyListeners();
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notifyListeners = () => {
    this.listeners.forEach(listener => listener(this.state));
  }
  getCurrentSession = () => this.state.currentSession;
  triggerSessionUpdate = (session) => {
    import('../utils/eventManager').then(({ default: EventManager, EVENT_TYPES }) => {
      EventManager.dispatch(EVENT_TYPES.SESSION_UPDATED, { session });
    });
  }

  triggerCreditRefresh = () => {
    import('../utils/eventManager').then(({ default: EventManager, EVENT_TYPES }) => {
      EventManager.dispatch(EVENT_TYPES.REFRESH_CREDITS);
    });
  }

  /**
   * @param {any} message
   * @param {string | null} [targetSessionId]
   */
  addMessage = async (message, targetSessionId = null) => {
    const activeSession = this.state.currentSession;
    const isViewingTarget = !targetSessionId || !activeSession || activeSession.id === targetSessionId;
    const session = isViewingTarget
      ? activeSession
      : (this.inMemorySessionCache.get(targetSessionId) || null);

    if (targetSessionId && !isViewingTarget && !session) {
      return;
    }

    // Check if a message with the same ID already exists (for processing messages)
    const existingMessages = session?.messages || [];
    const existingIndex = existingMessages.findIndex(msg => msg.id === message.id);

    let newMessages;
    if (existingIndex >= 0) {
      // Replace existing message (processing message -> final message)
      newMessages = [...existingMessages];
      newMessages[existingIndex] = message;
    } else {
      // Add new message
      newMessages = [...existingMessages, message];
    }

    const updatedSession = !session
      ? {
          id: targetSessionId || `temp-${Date.now()}`,
          title: 'Processing...',
          messages: newMessages,
          sessionStats: {}
        }
      : { ...session, messages: newMessages };

    if (updatedSession.id) {
      this.inMemorySessionCache.set(updatedSession.id, updatedSession);
    }

    if (isViewingTarget) {
      this.setState({ currentSession: updatedSession });
    }
  }

  clearSession = () => { this.setState({ currentSession: null }); }
  clearAllSessions = () => {
    this.inMemorySessionCache.clear();
    this.setState({ currentSession: null, sidebarSessions: [], error: null });
  }

  _setAndMergeCurrentSession = (newSessionData, modelUsed = null) => {
    const localSession = this.state.currentSession;

    // Prevent processing the same session multiple times
    if (localSession?.id === newSessionData.id && localSession?.updatedAt === newSessionData.updatedAt) {
      return;
    }

    // Only merge localSession properties if staying within the SAME session ID
    // (Prevents stale userId or sessionStats from Session A leaking into Session B)
    const isSameSession = Boolean(localSession && newSessionData && localSession.id === newSessionData.id);
    const cachedSessionForId = isSameSession
      ? localSession
      : (newSessionData?.id ? this.inMemorySessionCache.get(newSessionData.id) : null);
    let mergedSession = isSameSession ? { ...localSession, ...newSessionData } : { ...newSessionData };
    mergedSession.title = newSessionData.title || (isSameSession ? localSession?.title : null) || 'Chat Session';

    const localMeta = isSameSession ? (localSession?.sessionStats || {}) : {};
    const serverMeta = newSessionData.sessionStats || {};
    mergedSession.sessionStats = {
      ...localMeta,
      ...serverMeta, // This should preserve totalCost and costBreakdown from server
      lastModelUsed: serverMeta.lastModelUsed || modelUsed || serverMeta.lastModelUsed || localMeta.lastModelUsed || 'N/A',
      // Explicitly preserve cost data from server (in case it gets overwritten)
      totalCost: serverMeta.totalCost !== undefined ? serverMeta.totalCost : localMeta.totalCost,
      costBreakdown: serverMeta.costBreakdown || localMeta.costBreakdown
    };

    // 👇 SIMPLIFIED: Use server messages directly since we now have stable IDs
    // With content-based IDs, server messages should be stable and we don't need complex merging
    if (newSessionData.messages && Array.isArray(newSessionData.messages)) {
      // Smart deduplication: Allow duplicate user messages, prevent duplicate AI responses
      const seenIds = new Set();
      const filteredMessages = newSessionData.messages.filter(msg => {
        // Always allow user messages (they might legitimately send duplicates)
        if (msg.role === 'user') {
          return true;
        }

        // For AI messages, check for duplicates
        if (seenIds.has(msg.id)) {
          return false;
        }
        seenIds.add(msg.id);
        return true;
      });

      // FIXED: Sort messages by timestamp to ensure correct order
      // Always keep in-flight processing assistant messages after committed user/assistant messages
      mergedSession.messages = filteredMessages.sort((a, b) => {
        const aProc = Boolean(a.isProcessing);
        const bProc = Boolean(b.isProcessing);
        if (aProc !== bProc) {
          return aProc ? 1 : -1;
        }
        const timestampA = new Date(a.timestamp || a.createdAt || 0).getTime();
        const timestampB = new Date(b.timestamp || b.createdAt || 0).getTime();
        if (timestampA !== timestampB) {
          return timestampA - timestampB; // Ascending order (oldest first)
        }
        if (a.role !== b.role) {
          return a.role === 'user' ? -1 : 1;
        }
        return 0;
      });

      // Preserve in-memory processing assistant message (thinking-indicator) when user switches away and back
      // before the backend has saved the completed assistant message to Firestore (e.g., Model Answer & Marking Scheme)
      const cachedMessages = cachedSessionForId?.messages || [];
      const inFlightAssistantMsg = [...cachedMessages].reverse().find(m => m.role === 'assistant' && m.isProcessing);
      if (inFlightAssistantMsg) {
        const serverHasAssistantReply = mergedSession.messages.some(
          m => m.id === inFlightAssistantMsg.id || (m.role === 'assistant' && !m.isProcessing)
        );
        if (!serverHasAssistantReply) {
          const lastMsg = mergedSession.messages[mergedSession.messages.length - 1];
          const lastTs = lastMsg ? new Date(lastMsg.timestamp || lastMsg.createdAt || 0).getTime() : 0;
          const inFlightTs = new Date(inFlightAssistantMsg.timestamp || 0).getTime();
          const normalizedInFlightMsg =
            lastTs > 0 && inFlightTs <= lastTs
              ? { ...inFlightAssistantMsg, timestamp: new Date(lastTs + 1).toISOString() }
              : inFlightAssistantMsg;
          mergedSession.messages = [...mergedSession.messages, normalizedInFlightMsg];
        }
      }
    } else if (isSameSession && localSession?.messages) {
      // Fallback to local messages ONLY when staying within the same session
      mergedSession.messages = localSession.messages;
    } else if (newSessionData?.id && this.inMemorySessionCache.get(newSessionData.id)?.messages) {
      mergedSession.messages = this.inMemorySessionCache.get(newSessionData.id).messages;
    } else {
      mergedSession.messages = [];
    }

    // 👇 FIX: Only merge local image data if we are staying within the same session.
    // This prevents stale images from Session A leaking into Session B if they share message content.
    if (localSession?.id === newSessionData.id && localSession?.messages && mergedSession.messages) {
      const localImageContentMap = new Map();
      const localImageArrayContentMap = new Map();

      localSession.messages.forEach(msg => {
        if (msg.role === 'user') {
          if (msg.imageData) {
            localImageContentMap.set(msg.content, msg.imageData);
          }
          if (msg.imageDataArray) {
            localImageArrayContentMap.set(msg.content, msg.imageDataArray);
          }
        }
      });

      if (localImageContentMap.size > 0 || localImageArrayContentMap.size > 0) {
        mergedSession.messages = mergedSession.messages.map(serverMessage => {
          if (serverMessage.role === 'user') {
            const updatedMessage = { ...serverMessage };

            if (localImageContentMap.has(serverMessage.content)) {
              updatedMessage.imageData = localImageContentMap.get(serverMessage.content);
            }

            if (localImageArrayContentMap.has(serverMessage.content)) {
              updatedMessage.imageDataArray = localImageArrayContentMap.get(serverMessage.content);
            }

            return updatedMessage;
          }
          // Return the original message object to preserve React component state
          return serverMessage;
        });
      }
    }

    if (mergedSession.id) {
      this.inMemorySessionCache.set(mergedSession.id, mergedSession);
    }
    this.setState({ currentSession: mergedSession });
    this.updateSidebarSession(mergedSession);
    this.triggerSessionUpdate(mergedSession);
  }

  setCurrentSession = (session) => {
    this._setAndMergeCurrentSession(session);
  }

  updateCurrentSession = (session) => {
    this._setAndMergeCurrentSession(session);
  }

  // Update only the current session without affecting sidebar (for unauthenticated users)
  updateCurrentSessionOnly = (session) => {
    if (session?.id) {
      this.inMemorySessionCache.set(session.id, session);
    }
    this.setState({ currentSession: session });
  }

  // Simple method to update just a message in the current session
  /**
   * @param {string} messageId
   * @param {Record<string, any>} updates
   * @param {string | null} [targetSessionId]
   */
  updateMessageInCurrentSession = (messageId, updates, targetSessionId = null) => {
    const activeSession = this.state.currentSession;
    const isViewingTarget = !targetSessionId || activeSession?.id === targetSessionId;
    const targetSession = isViewingTarget
      ? activeSession
      : (this.inMemorySessionCache.get(targetSessionId) || null);

    if (!targetSession?.messages) return;

    const updatedMessages = targetSession.messages.map(msg =>
      msg.id === messageId ? { ...msg, ...updates } : msg
    );

    const updatedSession = {
      ...targetSession,
      messages: updatedMessages
    };

    if (updatedSession.id) {
      this.inMemorySessionCache.set(updatedSession.id, updatedSession);
    }
    if (isViewingTarget) {
      this.setState({ currentSession: updatedSession });
    }
  }

  // Architectural Defense: Single Source of Truth for State
  _isFallbackSessionTitle = (title) => {
    if (!title) return true;
    const trimmed = String(title).trim();
    if (
      trimmed === 'Processing...' ||
      trimmed === 'Chat Session' ||
      trimmed === 'Marking Session' ||
      trimmed === 'Rejected Document' ||
      trimmed === 'Rejected Upload' ||
      trimmed === 'Upload Issue' ||
      trimmed === 'Untitled Paper' ||
      trimmed === 'Untitled Question' ||
      trimmed === 'Unsupported Page Layout' ||
      trimmed === 'Unreadable Upload' ||
      trimmed === 'Non-Exam Upload' ||
      trimmed === 'Page Too Dense' ||
      trimmed === 'Mark Scheme Needed' ||
      /·\s*Mark Scheme Needed$/i.test(trimmed)
    ) {
      return true;
    }
    return /^(Marking|Question|Single Message|Batch Session)\s*-\s*\d/i.test(trimmed);
  }

  _commitServerSessionState = (serverId, serverTitle, messageType = null, userId = null, targetSessionId = null) => {
    if (!serverId || !this.state.currentSession) return;

    const currentId = this.state.currentSession.id;
    if (targetSessionId && currentId !== targetSessionId && currentId !== serverId) {
      return;
    }

    const isExistingStable = currentId && !currentId.startsWith('temp-');
    // If we already have a stable persistent session, do not let an intermediate handshake overwrite it
    const targetId = (isExistingStable && (serverTitle === 'Processing...' || !serverTitle)) ? currentId : serverId;

    const currentTitle = this.state.currentSession.title;
    const shouldUpdateTitle =
      this._isFallbackSessionTitle(currentTitle) &&
      Boolean(serverTitle) &&
      (serverTitle !== 'Processing...' || !currentTitle);
    const resolvedMessageType = messageType || this.state.currentSession.messageType || 'Chat';

    const updatedSession = {
      ...this.state.currentSession,
      id: targetId,
      title: shouldUpdateTitle ? (serverTitle || 'Marking Session') : (currentTitle || serverTitle || 'Marking Session'),
      messageType: resolvedMessageType,
      ...(userId ? { userId } : {}),
      updatedAt: new Date().toISOString()
    };

    this.updateCurrentSessionOnly(updatedSession);
    if (!targetId.startsWith('temp-')) {
      this.updateSidebarSession(updatedSession);
    }
  }

  /**
   * @param {any} data
   * @param {string | null} [modelUsed]
   * @param {string | null} [aiMessageId]
   * @param {string | null} [targetSessionId]
   */
  handleProcessComplete = (data, modelUsed, aiMessageId = null, targetSessionId = null) => {
    const resolvedTargetId = targetSessionId || data?.unifiedSession?.id || data?.sessionId || null;
    try {
      // Trigger credit refresh after completion
      this.triggerCreditRefresh();

      // Check for success flag (if present) or assume success if not present
      if (data.success === false) {
        throw new Error(data.error || 'Failed to process image');
      }

      const activeId = this.state.currentSession?.id;
      const isViewingTarget = !targetSessionId || activeId === targetSessionId || (resolvedTargetId && activeId === resolvedTargetId);

      // Handle unifiedSession data (for both authenticated and unauthenticated users)
      if (data.unifiedSession) {
        if (!isViewingTarget) {
          this.updateSidebarSession(data.unifiedSession);
          return this.state.currentSession;
        }

        // Extract the AI message from unifiedSession and add it directly
        const aiMessages = (data.unifiedSession.messages || []).filter(msg => msg.role === 'assistant');
        const aiMessage = (aiMessageId && data.unifiedSession.messages?.find(msg => msg.id === aiMessageId)) ||
          data.aiMessage ||
          aiMessages[aiMessages.length - 1];
        if (aiMessage) {
          if (aiMessageId) aiMessage.id = aiMessageId;
          this.addMessage(aiMessage, targetSessionId || activeId);
        }

        // Update session title and sidebar
        if (data.unifiedSession.title && this.state.currentSession) {
          // First update the session stats and owner userId
          if (data.unifiedSession.sessionStats || data.unifiedSession.userId) {
            this.updateCurrentSessionOnly({
              ...this.state.currentSession,
              ...(data.unifiedSession.userId ? { userId: data.unifiedSession.userId } : {}),
              ...(data.unifiedSession.sessionStats ? { sessionStats: data.unifiedSession.sessionStats } : {})
            });
          }

          // Then sync ID and title via the single funnel
          this._commitServerSessionState(
            data.unifiedSession.id,
            data.unifiedSession.title,
            data.unifiedSession.messageType || 'Marking',
            data.unifiedSession.userId || null,
            targetSessionId || activeId
          );
        }

        return this.state.currentSession;
      }

      // Handle new multi-image/PDF response structure
      if (data.annotatedOutput && data.processingStats) {
        if (!isViewingTarget) {
          if (resolvedTargetId && data.sessionTitle) {
            this.updateSidebarSession({
              id: resolvedTargetId,
              title: data.sessionTitle,
              updatedAt: new Date().toISOString()
            });
          }
          return this.state.currentSession;
        }

        // Create AI message with the same structure as original pipeline
        const aiMessage = {
          id: aiMessageId || `ai-${Date.now()}`,
          role: 'assistant',
          content: 'Marking completed - see suggested follow-ups below',
          timestamp: new Date().toISOString(),
          type: 'marking_annotated',
          isProcessing: false,
          // Store the annotated images array
          imageDataArray: Array.isArray(data.annotatedOutput) ? data.annotatedOutput : [data.annotatedOutput],
          // resultsByQuestion removed - using processingStats instead
          // Use detectedQuestion data from backend (not from resultsByQuestion)
          detectedQuestion: data.detectedQuestion || {
            found: false,
            questionText: '',
            questionNumber: '',
            subQuestionNumber: '',
            examBoard: '',
            examCode: '',
            paperTitle: '',
            subject: '',
            tier: '',
            year: '',
            marks: 0,
            markingScheme: ''
          },
          // Add suggested follow-ups
          suggestedFollowUps: [
            'Provide model answer according to the marking scheme.',
            'Show marking scheme.',
            'Similar practice questions.'
          ],
          // Store processing metadata from backend (message-specific stats only)
          processingStats: {
            apiUsed: data.processingStats.apiUsed || 'Google Gemini API',
            modelUsed: data.processingStats.modelUsed || 'thinking',
            annotations: data.processingStats.totalAnnotations || 0,
            totalMarks: data.processingStats.totalMarks || 0,
            awardedMarks: data.processingStats.awardedMarks || 0,
            questionCount: data.processingStats.questionCount || 1
          },
          // Preserve progress data for thinking text and progress details
          progressData: {
            currentStepDescription: 'Marking completed',
            allSteps: ["Input Validation", "Standardization", "Preprocessing", "OCR & Classification", "Question Detection", "Segmentation", "Marking", "Output Generation"],
            currentStepIndex: 7, // Output Generation (final step)
            isComplete: true
          }
        };

        // Append to current session as an AI message
        this.addMessage(aiMessage, targetSessionId || activeId);

        // 🛑 THE FIX: Sync the permanent Session ID and handle the Title!
        this._commitServerSessionState(data.sessionId, data.sessionTitle, 'Marking', null, targetSessionId || activeId);

        return this.state.currentSession;
      }

      // Handle PDF output without navigating or causing reloads (legacy single PDF)
      if (data.outputFormat === 'pdf' && data.annotatedOutput) {
        if (!isViewingTarget) {
          return this.state.currentSession;
        }
        // Create a lightweight assistant message with a file card style hint
        const pdfMessage = {
          id: `ai-${Date.now()}`,
          role: 'assistant',
          content: 'PDF generated. Click to open.',
          timestamp: new Date().toISOString(),
          type: 'marking_annotated',
          // Pass through a data URL for user-initiated open in UI (avoid window.location assignment)
          pdfDataUrl: typeof data.annotatedOutput === 'string' && data.annotatedOutput.startsWith('data:application/pdf')
            ? data.annotatedOutput
            : `data:application/pdf;base64,${data.annotatedOutput}`,
          originalFileName: 'annotated.pdf',
          isProcessing: false
        };
        // Append to current session as an AI message
        this.addMessage(pdfMessage, targetSessionId || activeId);
        return this.state.currentSession;
      }

      if (data.aiMessage) {
        this.addMessage(data.aiMessage, resolvedTargetId || targetSessionId || activeId);
        if (!isViewingTarget) {
          if (resolvedTargetId && data.sessionTitle) {
            const cachedCompleted = this.inMemorySessionCache.get(resolvedTargetId);
            this.updateSidebarSession({
              ...(cachedCompleted || {}),
              id: resolvedTargetId,
              title: data.sessionTitle,
              lastMessage: data.aiMessage,
              updatedAt: new Date().toISOString()
            });
          }
          return this.state.currentSession;
        }

        // Update session title and ID in current session (for session header display only)
        // Don't update sidebar for unauthenticated users
        if (data.sessionTitle && this.state.currentSession) {
          // Extract processing stats from AI message for task details
          const processingStats = data.aiMessage?.processingStats || {};
          const existingStats = this.state.currentSession.sessionStats || {};

          // Accumulate token counts (fix bug where they were being reset)
          const accumulatedLlmTokens = (existingStats.totalLlmTokens || 0) + (processingStats.llmTokens || 0);
          const accumulatedMathpixCalls = (existingStats.totalMathpixCalls || 0) + (processingStats.mathpixCalls || 0);

          const sessionStats = {
            ...existingStats,
            lastModelUsed: processingStats.modelUsed || existingStats.lastModelUsed || 'N/A',
            totalProcessingTimeMs: processingStats.processingTimeMs || existingStats.totalProcessingTimeMs || 0,
            lastApiUsed: processingStats.apiUsed || existingStats.lastApiUsed || 'N/A',
            totalLlmTokens: accumulatedLlmTokens,
            totalMathpixCalls: accumulatedMathpixCalls,
            totalTokens: accumulatedLlmTokens + accumulatedMathpixCalls,
            averageConfidence: processingStats.confidence || existingStats.averageConfidence || 0,
            imageSize: processingStats.imageSize || existingStats.imageSize || 0,
            totalAnnotations: processingStats.annotations || existingStats.totalAnnotations || 0,
            // Preserve cost data from database (should not be overwritten by processing stats)
            totalCost: existingStats.totalCost,
            costBreakdown: existingStats.costBreakdown
          };

          // For unauthenticated users: Only update title if it's the first AI response or a fallback title
          // Keep the original title from the first meaningful AI response, don't overwrite on follow-ups
          const shouldUpdateTitle = this._isFallbackSessionTitle(this.state.currentSession.title) &&
            Boolean(data.sessionTitle) &&
            data.sessionTitle !== 'Processing...';

          // Detect usageMode from AI message type so the mode-sync useEffect
          // can hide the ribbon even when the session ID changes (temp -> real).
          const aiProgressType = data.aiMessage?.progressData?.type;
          const usageMode = aiProgressType === 'model-answer' ? 'model-answer'
            : aiProgressType === 'marking-scheme' ? 'marking-scheme'
              : this.state.currentSession.usageMode || undefined;

          const resolvedTitle = shouldUpdateTitle ? data.sessionTitle : this.state.currentSession.title;
          const resolvedId = data.sessionId || this.state.currentSession.id;
          const updatedSession = {
            ...this.state.currentSession,
            title: resolvedTitle,
            id: resolvedId, // Use backend's permanent session ID (no fallback to temp ID)
            sessionStats: sessionStats,
            updatedAt: new Date().toISOString(), // Add last updated time
            ...(usageMode ? { usageMode } : {}) // Persist usageMode so ribbon stays hidden
          };
          this.updateCurrentSessionOnly(updatedSession);
          // Also sync title & ID to the sidebar history (fixes "Processing..." staying stuck on "Upload Issue" sessions)
          this._commitServerSessionState(
            resolvedId,
            resolvedTitle,
            'Marking',
            null,
            targetSessionId || activeId
          );
        }

        return this.state.currentSession;
      } else {
        throw new Error('No AI message received from server');
      }
    } finally {
      apiControls.stopAIThinking(resolvedTargetId);
      apiControls.stopProcessing(resolvedTargetId);
    }
  }

  /**
   * @param {any} data
   * @param {string | null} [modelUsed]
   * @param {string | null} [targetSessionId]
   */
  handleTextChatComplete = (data, modelUsed, targetSessionId = null) => {
    const resolvedTargetId = targetSessionId || data?.sessionId || this.state.currentSession?.id || null;
    try {
      // Trigger credit refresh after completion
      this.triggerCreditRefresh();
      if (!data.success) {
        throw new Error(data.error || 'Failed to process text chat');
      }

      const activeId = this.state.currentSession?.id;
      const isViewingTarget = !targetSessionId || activeId === targetSessionId || (resolvedTargetId && activeId === resolvedTargetId);

      if (data.aiMessage) {
        this.addMessage(data.aiMessage, resolvedTargetId || targetSessionId || activeId);
        if (!isViewingTarget) {
          if (resolvedTargetId && data.sessionTitle) {
            const cachedCompleted = this.inMemorySessionCache.get(resolvedTargetId);
            this.updateSidebarSession({
              ...(cachedCompleted || {}),
              id: resolvedTargetId,
              title: data.sessionTitle,
              lastMessage: data.aiMessage,
              updatedAt: new Date().toISOString()
            });
          }
          return this.state.currentSession;
        }

        // Update session title and ID in current session (for session header display only)
        // Don't update sidebar for unauthenticated users
        if (data.sessionTitle && this.state.currentSession) {
          // Extract processing stats from AI message for task details
          const processingStats = data.aiMessage?.processingStats || {};
          const existingStats = this.state.currentSession.sessionStats || {};

          // Accumulate token counts (fix bug where they were being reset)
          const accumulatedLlmTokens = (existingStats.totalLlmTokens || 0) + (processingStats.llmTokens || 0);
          const accumulatedMathpixCalls = (existingStats.totalMathpixCalls || 0) + (processingStats.mathpixCalls || 0);

          const sessionStats = {
            ...existingStats,
            lastModelUsed: processingStats.modelUsed || existingStats.lastModelUsed || 'N/A',
            totalProcessingTimeMs: processingStats.processingTimeMs || existingStats.totalProcessingTimeMs || 0,
            lastApiUsed: processingStats.apiUsed || existingStats.lastApiUsed || 'N/A',
            totalLlmTokens: accumulatedLlmTokens,
            totalMathpixCalls: accumulatedMathpixCalls,
            totalTokens: accumulatedLlmTokens + accumulatedMathpixCalls,
            averageConfidence: processingStats.confidence || existingStats.averageConfidence || 0,
            imageSize: processingStats.imageSize || existingStats.imageSize || 0,
            totalAnnotations: processingStats.annotations || existingStats.totalAnnotations || 0,
            // Preserve cost data from database (should not be overwritten by processing stats)
            totalCost: existingStats.totalCost,
            costBreakdown: existingStats.costBreakdown
          };

          // First update the session stats
          this.updateCurrentSessionOnly({
            ...this.state.currentSession,
            sessionStats: sessionStats
          });

          // Then use the centralized single source of truth for ID and Title sync
          this._commitServerSessionState(data.sessionId, data.sessionTitle, null, null, targetSessionId || activeId);
        }

        return this.state.currentSession;
      } else {
        throw new Error('No AI message received from server');
      }
    } finally {
      apiControls.stopAIThinking(resolvedTargetId);
      apiControls.stopProcessing(resolvedTargetId);
    }
  }

  updateSessionState = (newSessionFromServer, modelUsed = null) => {
    const sessionId = newSessionFromServer.id;

    // Prevent duplicate processing using a simple flag
    if (this.processingSessions.has(sessionId)) {
      return;
    }

    // Mark as processing
    this.processingSessions.add(sessionId);

    try {
      this._setAndMergeCurrentSession(newSessionFromServer, modelUsed);
      // Stop AI thinking when session is updated with new messages
      apiControls.stopAIThinking();
    } finally {
      // Remove from processing set after a short delay
      setTimeout(() => {
        this.processingSessions.delete(sessionId);
      }, 1000);
    }
  }

  async processStream(endpoint, paper, model = 'thinking', onProgress = null, aiMessageId = null, extraBody = {}) {
    const targetSessionId = extraBody?.targetSessionId || extraBody?.sessionId || (
      (this.state.currentSession?.id || '').startsWith('temp-')
        ? null
        : this.state.currentSession?.id
    );
    let isTransportDisconnect = false;
    try {
      const authToken = await this.getAuthToken();
      const uploadFiles = Array.isArray(extraBody?.files) && extraBody.files.length > 0 ? extraBody.files : null;

      let response;
      if (uploadFiles) {
        const headers = {};
        const formData = new FormData();
        if (authToken) {
          headers['Authorization'] = `Bearer ${authToken}`;
          formData.append('token', authToken);
        }
        await this._appendFilesOrUploadLargeBatch(formData, uploadFiles);

        const scalarFields = {
          paper: paper || '',
          paperTitle: extraBody?.paperTitle || paper || '',
          questionNumber: extraBody?.questionNumber || '',
          model: model || 'fast',
          sessionId: targetSessionId || '',
          aiMessageId: aiMessageId || '',
          ...extraBody
        };
        delete scalarFields.files;
        Object.entries(scalarFields).forEach(([k, v]) => {
          if (v !== undefined && v !== null && v !== '') {
            formData.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
          }
        });

        response = await fetch(`${API_CONFIG.BASE_URL}${endpoint}`, {
          method: 'POST',
          headers,
          body: formData
        });
      } else {
        const headers = { 'Content-Type': 'application/json' };
        if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

        const requestPayload = {
          paper,
          paperTitle: extraBody?.paperTitle || paper,
          questionNumber: extraBody?.questionNumber || null,
          model,
          sessionId: targetSessionId || null,
          aiMessageId,
          ...extraBody
        };
        delete requestPayload.files;

        response = await fetch(`${API_CONFIG.BASE_URL}${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestPayload)
        });
      }

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const processChunk = (chunk) => {
          const lines = chunk.split('\n');
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              let data;
              try {
                data = JSON.parse(line.slice(6));
              } catch (e) {
                continue;
              }

              if (data && data.currentStepDescription) {
                if (onProgress) onProgress(data);
                continue;
              }

              if (data.type === 'connected' && data.sessionId) {
                this._commitServerSessionState(data.sessionId, 'Processing...', null, null, targetSessionId);
                continue;
              }

              if (data.type === 'complete') {
                if (endpoint.includes('remark-session')) {
                  const isViewingTarget = !targetSessionId || this.state.currentSession?.id === targetSessionId;
                  if (data.result?.unifiedSession) {
                    if (isViewingTarget) {
                      this.updateCurrentSession(data.result.unifiedSession);
                    } else {
                      this.updateSidebarSession(data.result.unifiedSession);
                    }
                  } else if (data.result?.aiMessage && isViewingTarget) {
                    const aiMsg = data.result.aiMessage;
                    if (aiMessageId) aiMsg.id = aiMessageId;
                    this.updateMessageInCurrentSession(aiMsg.id, aiMsg, targetSessionId);
                  }
                  this.triggerCreditRefresh();
                } else if (endpoint.includes('remark') || data.result?.annotatedOutput || data.result?.results) {
                  this.handleProcessComplete(data.result, model, aiMessageId, targetSessionId);
                } else {
                  this.handleTextChatComplete(data.result, model, targetSessionId);
                }
                return data.result || true; // Stop processing
              }

              if (data.type === 'error') {
                const err = new Error(data.error || 'Unknown error from server');
                if (data.details === 'guest_limit_reached') {
                  err.guest_limit_reached = true;
                  err.usageCount = data.usageCount;
                  err.usageLimit = data.usageLimit;
                  err.resetAt = data.resetAt;
                }
                throw err;
              }

              if (onProgress) onProgress(data);
            }
          }
          return false;
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (buffer) {
                const chunkResult = processChunk(buffer);
                if (chunkResult) {
                  reader.releaseLock();
                  return chunkResult === true ? undefined : chunkResult;
                }
              }
              throw new Error("Stream disconnected unexpectedly before completion. The request may have timed out.");
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              const chunkResult = processChunk(line);
              if (chunkResult) {
                reader.releaseLock();
                return chunkResult === true ? undefined : chunkResult; // Exit success
              }
            }
          }
        } finally {
          try {
            reader.releaseLock();
          } catch (_) {
            // Reader may already be released
          }
        }
      } finally {
        // Reader cleanup handled above; thinking state cleanup handled in outer finally
      }
    } catch (error) {
      tagTransportError(error);
      isTransportDisconnect = Boolean(error?.isTransportDisconnect);
      if (!isTransportDisconnect) {
        this.setState({ error: error.message });
        apiControls.handleError(error);
      }
      throw error;
    } finally {
      if (!isTransportDisconnect) {
        apiControls.stopAIThinking(targetSessionId);
        apiControls.stopProcessing(targetSessionId);
      }
    }
  }

  /**
   * Appends files directly to FormData if total payload is <= 4MB, or offloads them
   * to Firebase Storage (temp_uploads/...) if > 4MB to avoid slow inline multipart SSE stalls
   * on mobile networks and bypass Cloud Run's 32MiB HTTP request limit.
   */
  async _appendFilesOrUploadLargeBatch(formData, files) {
    const LARGE_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024; // 4 MB
    const totalBytes = files.reduce((sum, f) => sum + (f?.size || 0), 0);

    if (totalBytes <= LARGE_UPLOAD_THRESHOLD_BYTES) {
      files.forEach((file) => {
        formData.append('files', file);
      });
      return;
    }

    const { default: app } = await import('../config/firebase');
    const { getStorage, ref, uploadBytes } = await import('firebase/storage');
    const storage = getStorage(app);
    const batchId = `batch_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const storageRefs = await Promise.all(
      files.map(async (file, index) => {
        const safeName = (file.name || `upload_${index}`).replace(/[^a-zA-Z0-9._-]/g, '_');
        const storagePath = `temp_uploads/${batchId}/${index}_${safeName}`;
        const storageRef = ref(storage, storagePath);
        const mimeType = file.type || (safeName.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
        await uploadBytes(storageRef, file, { contentType: mimeType });
        return {
          storagePath,
          originalname: file.name || `upload_${index}`,
          mimetype: mimeType,
          size: file.size || 0
        };
      })
    );

    formData.append('storageRefs', JSON.stringify(storageRefs));
  }

  async processMultiImageWithProgress(files, model = 'thinking', mode = 'marking', customText = null, onProgress = null, aiMessageId = null, extraParams = null) {
    const clientSessionId = extraParams?.submissionId || extraParams?.sessionId || null;
    const targetSessionId = clientSessionId || (
      this.state.currentSession?.id?.startsWith('temp-')
        ? null
        : this.state.currentSession?.id
    );
    try {
      const authToken = await this.getAuthToken();
      const headers = {};
      const formData = new FormData();
      
      if (authToken) {
        headers['Authorization'] = `Bearer ${authToken}`;
        // THE FIX: Inject token into body to bypass iOS Safari header stripping
        formData.append('token', authToken);
      }

      // Add all files directly (<20MB) or offload to Firebase Storage (>20MB)
      await this._appendFilesOrUploadLargeBatch(formData, files);

      // Add other form data
      const sessionId = clientSessionId || (this.state.currentSession?.id?.startsWith('temp-')
        ? null
        : this.state.currentSession?.id);
      if (sessionId) formData.append('sessionId', sessionId);
      formData.append('model', model);
      formData.append('clientCompressed', 'true');
      if (aiMessageId) formData.append('aiMessageId', aiMessageId);
      if (customText) formData.append('customText', customText);
      if (extraParams && typeof extraParams === 'object') {
        for (const [k, v] of Object.entries(extraParams)) {
          if (v !== undefined && v !== null) {
            formData.append(k, String(v));
          }
        }
      }
      const preInspectCtx = consumePendingPreInspectContext();
      if (preInspectCtx.preInspectToken && !formData.has('preInspectToken')) {
        formData.append('preInspectToken', preInspectCtx.preInspectToken);
      }
      if (preInspectCtx.allowGenericSubjectMarking && !formData.has('allowGenericSubjectMarking')) {
        formData.append('allowGenericSubjectMarking', 'true');
      }
      if (preInspectCtx.userConfirmedPaper && !formData.has('userConfirmedPaper')) {
        formData.append('userConfirmedPaper', JSON.stringify(preInspectCtx.userConfirmedPaper));
      }
      if (preInspectCtx.preInspectRejected && !formData.has('preInspectRejected')) {
        formData.append('preInspectRejected', 'true');
      }
      if (preInspectCtx.fileRoles && !formData.has('fileRoles')) {
        formData.append('fileRoles', JSON.stringify(preInspectCtx.fileRoles));
        if (!formData.has('fileRolesManual')) {
          formData.append('fileRolesManual', 'true');
        }
      }


      const response = await fetch(`${API_CONFIG.BASE_URL}/api/marking/process`, {
        method: 'POST',
        headers,
        body: formData
      });


      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let completedResult = null;

      const processChunk = (chunk) => {
        const lines = chunk.split('\n');
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            let data;
            try {
              const rawData = line.slice(6);
              data = JSON.parse(rawData);
            } catch (e) {
              continue;
            }

            // Handle ProgressData format (unified format for all pipelines)
            if (data && data.currentStepDescription && data.allSteps && typeof data.currentStepIndex === 'number') {
              if (onProgress) onProgress(data);
              continue; // Next line
            }

            // Handle Atomic Handshake
            if (data.type === 'connected' && data.sessionId) {
              this._commitServerSessionState(data.sessionId, 'Processing...', null, null, targetSessionId);
              continue;
            }

            // Handle completion events
            if (data.type === 'complete') {
              completedResult = data.result;
              this.handleProcessComplete(data.result, model, aiMessageId, targetSessionId);
              return true;
            }
            if (data.type === 'error') {
              const error = new Error(data.error || 'Unknown error from server');
              if (data.details === 'guest_limit_reached') {
                error.guest_limit_reached = true;
                error.usageCount = data.usageCount;
                error.usageLimit = data.usageLimit;
                error.resetAt = data.resetAt;
              }
              if (data.credits_exhausted) {
                error.credits_exhausted = true;
              }
              throw error;
            }

            // Fallback: pass any other data to onProgress
            if (onProgress) onProgress(data);
          }
        }
        return false;
      };


      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            if (buffer && processChunk(buffer)) {
              reader.releaseLock();
              return completedResult;
            }
            throw new Error("Stream disconnected unexpectedly before completion. The request may have timed out.");
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (processChunk(line)) {
              // Explicitly close the reader when processing is complete
              reader.releaseLock();
              return completedResult;
            }
          }
        }
      } finally {
        // Ensure reader is always released
        try {
          reader.releaseLock();
        } catch (_) {
          // Reader may already be released
        }
      }
    } catch (error) {
      if (error.response?.data?.credits_exhausted) {
        error.credits_exhausted = true;
      }
      tagTransportError(error);
      if (!error.isTransportDisconnect) {
        this.setState({ error: error.message });
        apiControls.stopAIThinking(targetSessionId);
        apiControls.stopProcessing(targetSessionId);
      }
      console.error('❌ Multi-image processing error:', error);
      throw error;
    }
  }

  async processImageWithProgress(imageData, model = 'thinking', mode = 'marking', customText = null, onProgress = null, aiMessageId = null, originalFileName = null, extraParams = null) {
    const clientSessionId = extraParams?.submissionId || extraParams?.sessionId || null;
    const targetSessionId = clientSessionId || (
      this.state.currentSession?.id?.startsWith('temp-') ? null : this.state.currentSession?.id
    );
    try {
      const authToken = await this.getAuthToken();
      const headers = {};
      if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

      const sessionId = clientSessionId || (this.state.currentSession?.id?.startsWith('temp-') ? null : this.state.currentSession?.id);

      // Convert base64 data URL (image/pdf) to Blob for multipart/form-data upload
      const dataUrlParts = imageData.split(',');
      const hasDataUrlPrefix = imageData.startsWith('data:') && dataUrlParts.length === 2;
      const base64Data = hasDataUrlPrefix ? dataUrlParts[1] : imageData; // Use raw if no prefix
      const byteCharacters = atob(base64Data);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);

      // Determine mimetype and filename from originalFileName or data URL
      let mimeType = 'image/jpeg';
      let fileName = originalFileName || 'upload.jpg';
      const lowerName = (originalFileName || '').toLowerCase();

      // Prefer explicit PDF
      if (lowerName.endsWith('.pdf') || imageData.includes('data:application/pdf')) {
        mimeType = 'application/pdf';
        fileName = originalFileName || 'document.pdf';
      } else if (imageData.includes('data:image/png') || lowerName.endsWith('.png')) {
        mimeType = 'image/png';
        fileName = originalFileName || 'image.png';
      } else if (imageData.includes('data:image/webp') || lowerName.endsWith('.webp')) {
        mimeType = 'image/webp';
        fileName = originalFileName || 'image.webp';
      } else if (imageData.includes('data:image/gif') || lowerName.endsWith('.gif')) {
        mimeType = 'image/gif';
        fileName = originalFileName || 'image.gif';
      } else if (imageData.includes('data:image/jpeg') || imageData.includes('data:image/jpg') || lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
        mimeType = 'image/jpeg';
        fileName = originalFileName || 'image.jpg';
      }

      const blob = new Blob([byteArray], { type: mimeType });
      const file = new File([blob], fileName, { type: mimeType });

      // Create FormData for multipart/form-data upload
      const formData = new FormData();
      
      // 1. APPEND TOKEN FIRST (So it stays within the first 4KB for the backend)
      if (authToken) {
        // THE FIX: Inject token into body to bypass iOS Safari header stripping
        formData.append('token', authToken);
      }
      
      // 2. APPEND FILE SECOND (or offload if >20MB)
      await this._appendFilesOrUploadLargeBatch(formData, [file]);
      
      formData.append('model', model);
      formData.append('clientCompressed', 'true');
      if (sessionId) formData.append('sessionId', sessionId);
      if (extraParams?.submissionId) formData.append('submissionId', extraParams.submissionId);
      if (aiMessageId) formData.append('aiMessageId', aiMessageId);
      if (customText) formData.append('customText', customText);
      if (extraParams && typeof extraParams === 'object') {
        for (const [k, v] of Object.entries(extraParams)) {
          if (v !== undefined && v !== null && !formData.has(k)) {
            formData.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
          }
        }
      }
      const preInspectCtx = consumePendingPreInspectContext();
      if (preInspectCtx.preInspectToken && !formData.has('preInspectToken')) {
        formData.append('preInspectToken', preInspectCtx.preInspectToken);
      }
      if (preInspectCtx.allowGenericSubjectMarking && !formData.has('allowGenericSubjectMarking')) {
        formData.append('allowGenericSubjectMarking', 'true');
      }
      if (preInspectCtx.userConfirmedPaper && !formData.has('userConfirmedPaper')) {
        formData.append('userConfirmedPaper', JSON.stringify(preInspectCtx.userConfirmedPaper));
      }
      if (preInspectCtx.preInspectRejected && !formData.has('preInspectRejected')) {
        formData.append('preInspectRejected', 'true');
      }
      if (preInspectCtx.fileRoles && !formData.has('fileRoles')) {
        formData.append('fileRoles', JSON.stringify(preInspectCtx.fileRoles));
        if (!formData.has('fileRolesManual')) {
          formData.append('fileRolesManual', 'true');
        }
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/api/marking/process`, {
        method: 'POST',
        headers,
        body: formData
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let completedResult = null;

      const processChunk = (chunk) => {
        const lines = chunk.split('\n');
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            let data;
            try {
              data = JSON.parse(line.slice(6));
            } catch (e) {
              continue;
            }

            // Handle ProgressData format (unified format for all pipelines)
            if (data && data.currentStepDescription && data.allSteps && typeof data.currentStepIndex === 'number') {
              if (onProgress) onProgress(data);
              continue; // Next line
            }

            if (data.type === 'connected' && data.sessionId) {
              this._commitServerSessionState(data.sessionId, 'Processing...', null, null, targetSessionId);
              continue;
            }

            if (data.type === 'complete') {
              completedResult = data.result;
              this.handleProcessComplete(data.result, model, aiMessageId, targetSessionId);
              return true;
            }
            if (data.type === 'error') {
              const error = new Error(data.error || 'Unknown error from server');
              if (data.details === 'guest_limit_reached') {
                error.guest_limit_reached = true;
                error.usageCount = data.usageCount;
                error.usageLimit = data.usageLimit;
                error.resetAt = data.resetAt;
              }
              if (data.credits_exhausted) {
                error.credits_exhausted = true;
              }
              throw error;
            }
            if (onProgress) onProgress(data);
          }
        }
        return false;
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            if (buffer && processChunk(buffer)) {
              reader.releaseLock();
              return completedResult;
            }
            throw new Error("Stream disconnected unexpectedly before completion. The request may have timed out.");
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (processChunk(line)) {
              // Explicitly close the reader when processing is complete
              reader.releaseLock();
              return completedResult;
            }
          }
        }
      } finally {
        // Ensure reader is always released
        try {
          reader.releaseLock();
        } catch (_) {
          // Reader may already be released
        }
      }
    } catch (error) {
      if (error.response?.data?.credits_exhausted) {
        error.credits_exhausted = true;
      }
      tagTransportError(error);
      if (!error.isTransportDisconnect) {
        this.setState({ error: error.message });
        apiControls.handleError(error);
        apiControls.stopAIThinking(targetSessionId);
        apiControls.stopProcessing(targetSessionId);
      }
      throw error;
    }
  }

  convertToUnifiedSession = (sessionData) => {
    if (!sessionData) return null;

    // Fail fast if old data structure is detected
    if (sessionData.sessionMetadata) {
      console.error('❌ [DATA STRUCTURE ERROR] Old sessionMetadata structure detected in session data');
      console.error('❌ [ERROR DETAILS] sessionData:', sessionData);
      throw new Error('Old sessionMetadata data structure detected. Please clear database and create new sessions.');
    }

    // Check for old metadata structure in messages
    if (sessionData.messages) {
      const messageWithOldMetadata = sessionData.messages.find(msg => msg.metadata);
      if (messageWithOldMetadata) {
        console.error('❌ [DATA STRUCTURE ERROR] Old metadata structure detected in message');
        console.error('❌ [ERROR DETAILS] message:', messageWithOldMetadata);
        throw new Error('Old metadata data structure detected in messages. Please clear database and create new sessions.');
      }

      // Check for old detectedQuestion structure
      const messageWithOldDetectedQuestion = sessionData.messages.find(msg =>
        msg.detectedQuestion && msg.detectedQuestion.message
      );
      if (messageWithOldDetectedQuestion) {
        console.error('❌ [DATA STRUCTURE ERROR] Old detectedQuestion structure detected with "message" field');
        console.error('❌ [ERROR DETAILS] detectedQuestion:', messageWithOldDetectedQuestion.detectedQuestion);
        throw new Error('Old detectedQuestion data structure detected. Please clear database and create new sessions.');
      }
    }

    const sessionStats = sessionData.sessionStats || {};
    return {
      id: sessionData.id,
      title: sessionData.title || 'Untitled Session',
      messages: sessionData.messages || [],
      userId: sessionData.userId || 'anonymous',
      messageType: sessionData.messageType || 'Chat',
      createdAt: sessionData.createdAt || new Date().toISOString(),
      updatedAt: sessionData.updatedAt || new Date().toISOString(),
      favorite: sessionData.favorite || false,
      pinned: sessionData.pinned || false,
      rating: sessionData.rating || 0,
      sessionStats: sessionStats,
    };
  }

  updateSidebarSession = (session) => {
    if (!session) return;
    // Don't add temp sessions to sidebar - they will be replaced by real sessions
    if (session.id && session.id.startsWith('temp-')) return;

    let updatedLightweightSession = null;

    this.setState(prevState => {
      const existingIndex = prevState.sidebarSessions.findIndex(s => s.id === session.id);
      const existingSession = existingIndex > -1 ? prevState.sidebarSessions[existingIndex] : {};

      // Merge new data with existing session data to prevent losing fields like 'title' or 'messageType'
      const mergedData = { ...existingSession, ...session };
      if (existingSession.messageType && (!session.messageType || session.messageType === 'Chat')) {
        mergedData.messageType = existingSession.messageType;
      }

      const lightweightSession = {
        id: mergedData.id,
        title: mergedData.title,
        userId: mergedData.userId || existingSession.userId,
        userEmail: mergedData.userEmail || existingSession.userEmail,
        messageType: mergedData.messageType || 'Marking',
        usageMode: mergedData.usageMode || existingSession.usageMode || null,
        createdAt: mergedData.createdAt || new Date().toISOString(),
        updatedAt: mergedData.updatedAt || new Date().toISOString(),
        favorite: mergedData.favorite || false,
        pinned: mergedData.pinned || false,
        rating: mergedData.rating || 0,
        lastMessage: (mergedData.messages && Array.isArray(mergedData.messages) && mergedData.messages.length > 0)
          ? (mergedData.messages.slice().reverse().find(m => m.content && !m.isProcessing) || mergedData.lastMessage || existingSession.lastMessage || null)
          : (mergedData.lastMessage || existingSession.lastMessage || null)
      };

      updatedLightweightSession = lightweightSession;

      // Remove old entry (if present) and prepend updated session to index 0
      const remainingSessions = prevState.sidebarSessions.filter(s => s.id !== session.id);
      const newSessions = [lightweightSession, ...remainingSessions].sort((a, b) => {
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;
        return new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime();
      });

      return { sidebarSessions: newSessions.slice(0, this.MAX_SIDEBAR_SESSIONS) };
    });

    // Trigger event to update Sidebar component with the complete merged session
    this.triggerSessionUpdate(updatedLightweightSession || session);
  }

  updateSidebarSessionsBatch = (sessions) => {
    if (!sessions || !Array.isArray(sessions)) return;

    this.setState(prevState => {
      const newSidebarSessions = [...prevState.sidebarSessions];

      sessions.forEach(session => {
        if (!session || (session.id && session.id.startsWith('temp-'))) return;

        const existingIndex = newSidebarSessions.findIndex(s => s.id === session.id);
        const existingSession = existingIndex > -1 ? newSidebarSessions[existingIndex] : {};
        const mergedData = { ...existingSession, ...session };

        const lightweightSession = {
          id: mergedData.id,
          title: mergedData.title,
          userId: mergedData.userId || existingSession.userId,
          userEmail: mergedData.userEmail || existingSession.userEmail,
          messageType: mergedData.messageType,
          createdAt: mergedData.createdAt,
          updatedAt: mergedData.updatedAt || new Date().toISOString(),
          favorite: mergedData.favorite,
          pinned: mergedData.pinned,
          rating: mergedData.rating,
          lastMessage: (mergedData.messages && Array.isArray(mergedData.messages))
            ? (mergedData.messages.slice().reverse().find(m => m.content && !m.isProcessing) || mergedData.lastMessage || null)
            : (mergedData.lastMessage || null)
        };

        if (existingIndex > -1) {
          newSidebarSessions[existingIndex] = lightweightSession;
        } else {
          newSidebarSessions.push(lightweightSession);
        }
      });

      // Sort and slice
      const sortedSessions = newSidebarSessions.sort((a, b) => {
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;
        return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      }).slice(0, this.MAX_SIDEBAR_SESSIONS);

      return { sidebarSessions: sortedSessions };
    });
  }

  updateSession = async (sessionId, updates) => {
    try {
      const response = await apiClient.put(`/api/messages/session/${sessionId}`, updates);
      return response.data;
    } catch (error) {
      console.error('Failed to update session:', error);
      throw error;
    }
  }

  getSession = async (sessionId) => {
    try {
      const response = await apiClient.get(`/api/messages/session/${sessionId}`);
      return response.data;
    } catch (error) {
      console.error('Failed to get session:', error);
      throw error;
    }
  }

  acknowledgeSessionViewed = async (sessionId) => {
    if (!sessionId || String(sessionId).startsWith('temp-')) return;
    try {
      await apiClient.post(`/api/messages/session/${sessionId}/viewed`);
    } catch {
      // Non-fatal best-effort acknowledgment
    }
  }
}

export const simpleSessionService = new SimpleSessionService();

if (typeof window !== 'undefined') {
  window.simpleSessionService = simpleSessionService;
}

export default simpleSessionService;

