import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent, act } from '@testing-library/react';
import MainLayout from './MainLayout';

const mockFollowUpChatInput = jest.fn();

let mockMarkingPageState: any = {};

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/app', search: '' }),
  useNavigate: () => jest.fn(),
}));

jest.mock('../../contexts/MarkingPageContext', () => ({
  useMarkingPage: () => mockMarkingPageState,
}));

jest.mock('../chat/FollowUpChatInput', () => ({
  __esModule: true,
  default: (props: any) => mockFollowUpChatInput(props),
}));

jest.mock('./SessionManagement', () => () => null);
jest.mock('../focused/ChatMessage', () => ({ message }: any) => {
  const contextAttr = message?.contextQuestionId
    ? String(message.contextQuestionId).toLowerCase()
    : undefined;
  return (
    <div
      data-testid="chat-message"
      className="chat-message"
      data-message-id={message?.id}
      data-context-question-id={contextAttr}
    >
      {Array.isArray(message?.testQuestionHeaders)
        ? message.testQuestionHeaders.map((q: string) => (
            <h3 key={q} id={`question-${q.toLowerCase()}`}>
              Question {q}
            </h3>
          ))
        : null}
    </div>
  );
});
jest.mock('./MarkdownMathRenderer', () => () => null);
jest.mock('./QuestionNavigator', () => () => null);
jest.mock('../common/SEO', () => () => null);
let lastImageViewerProps: any = null;
jest.mock('../common/ImageViewer', () => (props: any) => {
  lastImageViewerProps = props;
  return (
    <div data-testid="mock-image-viewer">
      <button type="button" data-testid="viewer-jump-p14" onClick={() => props.onImageChange?.(13)}>
        Go P14
      </button>
    </div>
  );
});

let mockGroupedQuestions: any[] = [];
jest.mock('../../hooks/useQuestionGrouping', () => ({
  useQuestionGrouping: () => ({ groupedQuestions: mockGroupedQuestions, getGroupColor: () => 'gray' }),
}));

jest.mock('../../utils/engagementTracker', () => ({
  engagementTracker: {
    stopSession: jest.fn(),
    recordQuestionNavigation: jest.fn(),
    recordPageView: jest.fn(),
  },
}));

describe('MainLayout contextQuestionId propagation', () => {
  beforeAll(() => {
    (global as any).IntersectionObserver = class {
      observe = jest.fn();
      unobserve = jest.fn();
      disconnect = jest.fn();
    };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGroupedQuestions = [];
    mockFollowUpChatInput.mockImplementation((props: any) => (
      <div data-testid={`chat-input-${props.mode}`}>
        {props.contextQuestionId ? (
          <div className="context-chip-container">
            <span>Question {props.contextQuestionId} Focused</span>
            <span>AUTO</span>
          </div>
        ) : null}
      </div>
    ));
    mockMarkingPageState = {
      isProcessing: false,
      selectedModel: 'fast',
      onModelChange: jest.fn(),
      chatMessages: [],
      chatContainerRef: { current: null },
      showScrollButton: false,
      scrollToBottom: jest.fn(),
      handleImageLoad: jest.fn(),
      getImageSrc: jest.fn(),
      hasNewResponse: false,
      scrollToNewResponse: jest.fn(),
      scrollToMessage: jest.fn(),
      currentSession: null,
      handleImageAnalysis: jest.fn(),
      onAnalyzeMultiImage: jest.fn(),
      onFollowUpMultiImage: jest.fn(),
      onSendMessage: jest.fn(),
      addMessage: jest.fn(),
      startAIThinking: jest.fn(),
      isAIThinking: false,
      splitModeImages: null,
      activeImageIndex: 0,
      enterSplitMode: jest.fn(),
      exitSplitMode: jest.fn(),
      setActiveImageIndex: jest.fn(),
      activeQuestionId: '3',
      setActiveQuestionId: jest.fn(),
      isContextFilterActive: false,
      isQuestionTableVisible: true,
      visibleTableIds: new Set(),
      isNegative: false,
      isHistoryLoading: false,
      isModelAnswerMode: false,
      isMarkingSchemeMode: false,
      user: { uid: 'u1' },
      guestLimitInfo: null,
    };
  });

  it('does not pass activeQuestionId to FollowUpChatInput in mode="first-time"', () => {
    render(<MainLayout />);

    expect(screen.getByTestId('chat-input-first-time')).toBeInTheDocument();
    expect(screen.queryByText(/Question 3 Focused/i)).not.toBeInTheDocument();
    expect(mockFollowUpChatInput).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'first-time',
        contextQuestionId: null,
      })
    );
  });

  it('passes activeQuestionId to FollowUpChatInput in mode="follow-up"', () => {
    mockMarkingPageState.currentSession = { id: 'sess-1', messages: [{ id: 'm1', role: 'assistant', content: 'hi' }] };
    mockMarkingPageState.chatMessages = mockMarkingPageState.currentSession.messages;

    render(<MainLayout />);

    expect(screen.getByTestId('chat-input-follow-up')).toBeInTheDocument();
    expect(screen.getByText('Question 3 Focused')).toBeInTheDocument();
    expect(mockFollowUpChatInput).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'follow-up',
        contextQuestionId: '3',
      })
    );
  });

  it('does not render ribbon-thumbnail-tick-badge when marking is not completed (no student mark / total mark)', () => {
    mockMarkingPageState.currentSession = {
      id: 'sess-precheck',
      messages: [
        { id: 'u1', role: 'user', content: 'check hand written only', imageData: 'data:image/jpeg;base64,abc' },
        { id: 'a1', role: 'assistant', content: 'I have checked your document.', isPreCheckPause: true }
      ]
    };
    mockMarkingPageState.chatMessages = mockMarkingPageState.currentSession.messages;
    mockGroupedQuestions = [];

    const { container } = render(<MainLayout />);
    expect(container.querySelector('.ribbon-thumbnail-stack-btn')).toBeInTheDocument();
    expect(container.querySelector('.ribbon-thumbnail-tick-badge')).not.toBeInTheDocument();
  });

  it('renders ribbon-thumbnail-tick-badge when marking is completed with valid student mark / total mark', () => {
    mockMarkingPageState.currentSession = {
      id: 'sess-marked',
      messages: [
        { id: 'u1', role: 'user', content: '', imageData: 'data:image/jpeg;base64,abc' },
        { id: 'a1', role: 'assistant', content: 'Marked', isProcessing: false }
      ]
    };
    mockMarkingPageState.chatMessages = mockMarkingPageState.currentSession.messages;
    mockGroupedQuestions = [
      { questionNumber: '10', hasResults: true, awardedMarks: 5, totalMarks: 7 }
    ];

    const { container } = render(<MainLayout />);
    expect(container.querySelector('.ribbon-thumbnail-stack-btn')).toBeInTheDocument();
    expect(container.querySelector('.ribbon-thumbnail-tick-badge')).toBeInTheDocument();
  });

  it('keeps clicked Page 14 (index 13) selected when #question-4 is absent and follow-up bubble has data-context-question-id="5"', () => {
    jest.useFakeTimers();
    const setActiveImageIndex = jest.fn();
    const setActiveQuestionId = jest.fn();
    mockMarkingPageState.setActiveImageIndex = setActiveImageIndex;
    mockMarkingPageState.setActiveQuestionId = setActiveQuestionId;
    mockMarkingPageState.activeImageIndex = 12;
    mockMarkingPageState.activeQuestionId = '4';
    mockMarkingPageState.splitModeImages = Array.from({ length: 16 }, (_, i) => ({
      id: `img-${i}`,
      src: `data:image/jpeg;base64,p${i + 1}`,
      pageIndex: i,
      messageRole: 'assistant',
      messageType: 'marking_annotated',
    }));
    mockMarkingPageState.currentSession = {
      id: 'sess-p14-bug',
      messages: [
        { id: 'a1', role: 'assistant', content: 'Summary without #question-4', contextQuestionId: '5' }
      ]
    };
    mockMarkingPageState.chatMessages = mockMarkingPageState.currentSession.messages;
    mockGroupedQuestions = [
      { questionNumber: '4', sourceImageIndex: 12, allImageIndices: [12, 13], awardedMarks: 2, totalMarks: 11, hasResults: true },
      { questionNumber: '5', sourceImageIndex: 14, allImageIndices: [14, 15, 16], awardedMarks: 5, totalMarks: 12, hasResults: true },
    ];

    const { getByTestId } = render(<MainLayout />);
    expect(lastImageViewerProps).toBeTruthy();

    fireEvent.click(getByTestId('viewer-jump-p14'));
    expect(setActiveImageIndex).toHaveBeenCalledWith(13);

    act(() => {
      jest.advanceTimersByTime(1500);
    });

    // Must never snap activeImageIndex to Page 15 (index 14)
    expect(setActiveImageIndex).not.toHaveBeenCalledWith(14);
    jest.useRealTimers();
  });

  describe('message-aware scroll-spy', () => {
    const stubRect = (el: Element | null, rect: Partial<DOMRect>) => {
      if (!el) return;
      Object.defineProperty(el, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          top: 0,
          bottom: 0,
          left: 0,
          right: 0,
          width: 800,
          height: 0,
          x: 0,
          y: 0,
          toJSON: () => {},
          ...rect,
        }),
      });
    };

    const baseMessages = [
      { id: 'm-marking', role: 'assistant', content: 'Marked paper', testQuestionHeaders: ['1', '4'] },
      { id: 'm-user-ums', role: 'user', content: 'whats my UMS' },
      { id: 'm-ai-ums', role: 'assistant', content: 'Estimated Grade: A (60/80)' },
    ];

    const baseGroupedQuestions = [
      { questionNumber: '1', sourceImageIndex: 0, allImageIndices: [0], awardedMarks: 6, totalMarks: 6, hasResults: true },
      { questionNumber: '4', sourceImageIndex: 7, allImageIndices: [7], awardedMarks: 9, totalMarks: 10, hasResults: true },
    ];

    let rafSpy: jest.SpyInstance;

    beforeEach(() => {
      rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
    });

    afterEach(() => {
      rafSpy.mockRestore();
    });

    it('does not focus Question 4 or change activeImageIndex when scrolling to a general follow-up message below a marking report', () => {
      const setActiveQuestionId = jest.fn();
      const setActiveImageIndex = jest.fn();
      mockMarkingPageState.setActiveQuestionId = setActiveQuestionId;
      mockMarkingPageState.setActiveImageIndex = setActiveImageIndex;
      mockMarkingPageState.activeQuestionId = null;
      mockMarkingPageState.activeImageIndex = 0;
      mockMarkingPageState.currentSession = { id: 'sess-ums-1', messages: baseMessages };
      mockMarkingPageState.chatMessages = baseMessages;
      mockGroupedQuestions = baseGroupedQuestions;

      const { container } = render(<MainLayout />);
      const chatContainer = container.querySelector('.chat-container') as HTMLElement;

      stubRect(chatContainer, { top: 0, bottom: 800, height: 800 });
      stubRect(container.querySelector('[data-message-id="m-marking"]'), { top: -1200, bottom: 90 });
      stubRect(container.querySelector('#question-1'), { top: -1000, bottom: -970 });
      stubRect(container.querySelector('#question-4'), { top: -300, bottom: -270 });
      stubRect(container.querySelector('[data-message-id="m-user-ums"]'), { top: 110, bottom: 170 });
      stubRect(container.querySelector('[data-message-id="m-ai-ums"]'), { top: 190, bottom: 750 });

      Object.defineProperty(chatContainer, 'scrollTop', { configurable: true, writable: true, value: 1200 });
      act(() => {
        fireEvent.scroll(chatContainer);
      });

      expect(setActiveQuestionId).not.toHaveBeenCalledWith('4');
      expect(setActiveImageIndex).not.toHaveBeenCalled();
    });

    it('clears stale activeQuestionId without changing activeImageIndex on a tall viewport scrolled to bottom with a general reply', () => {
      const setActiveQuestionId = jest.fn();
      const setActiveImageIndex = jest.fn();
      mockMarkingPageState.setActiveQuestionId = setActiveQuestionId;
      mockMarkingPageState.setActiveImageIndex = setActiveImageIndex;
      mockMarkingPageState.activeQuestionId = '4';
      mockMarkingPageState.activeImageIndex = 7;
      mockMarkingPageState.currentSession = { id: 'sess-ums-2', messages: baseMessages };
      mockMarkingPageState.chatMessages = baseMessages;
      mockGroupedQuestions = baseGroupedQuestions;

      const { container } = render(<MainLayout />);
      const chatContainer = container.querySelector('.chat-container') as HTMLElement;

      Object.defineProperty(chatContainer, 'scrollHeight', { configurable: true, value: 2000 });
      Object.defineProperty(chatContainer, 'clientHeight', { configurable: true, value: 1100 });
      Object.defineProperty(chatContainer, 'scrollTop', { configurable: true, writable: true, value: 900 });
      stubRect(chatContainer, { top: 0, bottom: 1100, height: 1100 });
      stubRect(container.querySelector('[data-message-id="m-marking"]'), { top: -900, bottom: 200 });
      stubRect(container.querySelector('#question-1'), { top: -700, bottom: -670 });
      stubRect(container.querySelector('#question-4'), { top: -200, bottom: -170 });
      stubRect(container.querySelector('[data-message-id="m-user-ums"]'), { top: 220, bottom: 280 });
      stubRect(container.querySelector('[data-message-id="m-ai-ums"]'), { top: 300, bottom: 900 });

      act(() => {
        fireEvent.scroll(chatContainer);
      });

      expect(setActiveQuestionId).toHaveBeenCalledWith(null);
      expect(setActiveImageIndex).not.toHaveBeenCalled();
    });

    it('still focuses Question 4 when scrolling inside the marking report', () => {
      const setActiveQuestionId = jest.fn();
      const setActiveImageIndex = jest.fn();
      mockMarkingPageState.setActiveQuestionId = setActiveQuestionId;
      mockMarkingPageState.setActiveImageIndex = setActiveImageIndex;
      mockMarkingPageState.activeQuestionId = null;
      mockMarkingPageState.activeImageIndex = 0;
      mockMarkingPageState.currentSession = { id: 'sess-ums-3', messages: baseMessages };
      mockMarkingPageState.chatMessages = baseMessages;
      mockGroupedQuestions = baseGroupedQuestions;

      const { container } = render(<MainLayout />);
      const chatContainer = container.querySelector('.chat-container') as HTMLElement;

      Object.defineProperty(chatContainer, 'scrollHeight', { configurable: true, value: 2500 });
      Object.defineProperty(chatContainer, 'clientHeight', { configurable: true, value: 800 });
      Object.defineProperty(chatContainer, 'scrollTop', { configurable: true, writable: true, value: 500 });
      stubRect(chatContainer, { top: 0, bottom: 800, height: 800 });
      stubRect(container.querySelector('[data-message-id="m-marking"]'), { top: -500, bottom: 900 });
      stubRect(container.querySelector('#question-1'), { top: -300, bottom: -270 });
      stubRect(container.querySelector('#question-4'), { top: 100, bottom: 130 });
      stubRect(container.querySelector('[data-message-id="m-user-ums"]'), { top: 920, bottom: 980 });
      stubRect(container.querySelector('[data-message-id="m-ai-ums"]'), { top: 1100, bottom: 1700 });

      act(() => {
        fireEvent.scroll(chatContainer);
      });

      expect(setActiveQuestionId).toHaveBeenCalledWith('4');
      expect(setActiveImageIndex).toHaveBeenCalledWith(7);
    });
  });
});
