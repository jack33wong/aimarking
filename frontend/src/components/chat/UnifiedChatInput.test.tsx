import React from 'react';
import '@testing-library/jest-dom';
import { render, fireEvent, waitFor, screen, act } from '@testing-library/react';
import UnifiedChatInput from './UnifiedChatInput';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/app', search: '' }),
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { uid: 'test-user', displayName: 'Test User' } }),
}));

let mockIsModelAnswerMode = false;
let mockIsMarkingSchemeMode = false;
let mockInitialInput = '';
let mockPendingModelAnswerPaper: string | null = null;
const mockSetIsModelAnswerMode = jest.fn();
const mockSetIsMarkingSchemeMode = jest.fn();
const mockOnGenerateModelAnswer = jest.fn();
const mockOnExplainMarkingScheme = jest.fn();
let mockCreditsLoading = false;
const mockRefreshCredits = jest.fn();
const mockSetShowCreditsModal = jest.fn();

jest.mock('../../contexts/MarkingPageContext', () => ({
  useMarkingPage: () => ({
    onGenerateModelAnswer: mockOnGenerateModelAnswer,
    isModelAnswerMode: mockIsModelAnswerMode,
    setIsModelAnswerMode: mockSetIsModelAnswerMode,
    isMarkingSchemeMode: mockIsMarkingSchemeMode,
    setIsMarkingSchemeMode: mockSetIsMarkingSchemeMode,
    onExplainMarkingScheme: mockOnExplainMarkingScheme,
    initialInput: mockInitialInput,
    setInitialInput: jest.fn(() => {
      mockInitialInput = '';
    }),
    showModelAnswerConfirmation: false,
    setShowModelAnswerConfirmation: jest.fn(),
    pendingModelAnswerPaper: mockPendingModelAnswerPaper,
    setPendingModelAnswerPaper: jest.fn(),
    pendingConfirmationMode: null,
    setPendingConfirmationMode: jest.fn(),
    creditsLoading: mockCreditsLoading,
    refreshCredits: mockRefreshCredits,
    setShowCreditsModal: mockSetShowCreditsModal,
  }),
}));

jest.mock('../../contexts/ModelContext', () => ({
  useModels: () => ({ defaultModel: 'gemini-2.5-pro' }),
}));

jest.mock('../../hooks/useSubscription', () => ({
  useSubscription: () => ({ checkPermission: () => true }),
}));

jest.mock('../../hooks/useTelemetry', () => ({
  useTelemetry: () => ({ logEvent: jest.fn() }),
}));

jest.mock('../../services/configService', () => ({
  __esModule: true,
  default: {
    getExamMetadata: jest.fn().mockResolvedValue({
      boards: [],
      qualifications: [],
      tiers: [],
      papers: [],
      codes: [],
    }),
  },
}));

jest.mock('../../services/MobileUploadService', () => ({
  mobileUploadService: {
    generateSessionId: jest.fn(() => 'sess-1'),
    createSession: jest.fn(),
    listenToSession: jest.fn(() => jest.fn()),
    resetSession: jest.fn(),
    cleanupSession: jest.fn(),
  },
}));

jest.mock('../../utils/funnelTracker', () => ({
  trackFunnelEvent: jest.fn(),
  getLatestPreInspectSessionId: jest.fn(() => null),
  setLatestPreInspectSessionId: jest.fn(),
}));

jest.mock('../../services/preInspectService', () => ({
  preInspectUploadedFiles: jest.fn().mockResolvedValue(null),
  recomputePreInspectFromSummaries: jest.fn(() => null),
  setPendingPreInspectContext: jest.fn(),
}));

jest.mock('browser-image-compression', () => jest.fn((file) => Promise.resolve(file)));
jest.mock('heic2any', () => ({
  __esModule: true,
  default: jest.fn(() => Promise.resolve(new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0])], { type: 'image/jpeg' }))),
}));

jest.mock('../common/LandingPageUploadWidget', () => () => null);
jest.mock('../upload/MobileUploadModal', () => () => null);
jest.mock('../common/ImageModeModal', () => () => null);
jest.mock('../common/ConfirmationModal', () => () => null);
jest.mock('./FileHandoff', () => ({ FileHandoff: () => null }));
jest.mock('../focused', () => ({
  ModelSelector: () => <div data-testid="model-selector" />,
  SendButton: ({ onClick, disabled }: { onClick: () => void; disabled: boolean }) => (
    <button data-testid="send-button" onClick={onClick} disabled={disabled}>
      Send
    </button>
  ),
}));

const renderInput = (overrides: Partial<React.ComponentProps<typeof UnifiedChatInput>> = {}) => {
  const props: React.ComponentProps<typeof UnifiedChatInput> = {
    mode: 'first-time',
    selectedModel: 'gemini-2.5-pro',
    isProcessing: false,
    onModelChange: jest.fn(),
    onAnalyzeImage: jest.fn().mockResolvedValue(true),
    onFollowUpImage: jest.fn().mockResolvedValue(true),
    onSendMessage: jest.fn().mockResolvedValue(true),
    onAnalyzeMultiImage: jest.fn().mockResolvedValue(true),
    onFollowUpMultiImage: jest.fn().mockResolvedValue(true),
    ...overrides,
  };
  return { ...render(<UnifiedChatInput {...props} />), props };
};

const createMockFile = (name: string, type = '', size = 1024): File => {
  const content = new Uint8Array(size);
  if (/\.pdf$/i.test(name) || type === 'application/pdf') {
    content.set([0x25, 0x50, 0x44, 0x46, 0x2D]); // %PDF-
  } else if (/\.png$/i.test(name) || type === 'image/png') {
    content.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  } else if (/\.(jpe?g)$/i.test(name) || type === 'image/jpeg') {
    content.set([0xFF, 0xD8, 0xFF, 0xE0]);
  }
  return new File([content], name, { type, lastModified: 1700000000000 });
};

describe('UnifiedChatInput — Multi-File Finder Paste, Local Path Interception & Drag-and-Drop', () => {
  let originalFileReader: typeof FileReader;

  beforeEach(() => {
    mockCreditsLoading = false;
    mockRefreshCredits.mockClear();
    mockSetShowCreditsModal.mockClear();
    const ConfigService = require('../../services/configService').default;
    ConfigService.getExamMetadata.mockResolvedValue({
      boards: [],
      qualifications: [],
      tiers: [],
      papers: [],
      codes: [],
    });
    const imageCompression = require('browser-image-compression');
    imageCompression.mockImplementation((file: File) => Promise.resolve(file));
    const { mobileUploadService } = require('../../services/MobileUploadService');
    mobileUploadService.generateSessionId.mockReturnValue('sess-1');
    mobileUploadService.createSession.mockResolvedValue(undefined);
    mobileUploadService.listenToSession.mockReturnValue(jest.fn());

    originalFileReader = window.FileReader;
    class MockFileReader {
      result: string | ArrayBuffer | null = 'data:image/jpeg;base64,MOCK';
      onload: ((this: FileReader, ev: ProgressEvent<FileReader>) => any) | null = null;
      onerror: ((this: FileReader, ev: ProgressEvent<FileReader>) => any) | null = null;
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,MOCK';
        if (this.onload) {
          this.onload.call(this as unknown as FileReader, {} as ProgressEvent<FileReader>);
        }
      }
      readAsArrayBuffer(blob: Blob) {
        const nativeReader = new originalFileReader();
        nativeReader.onload = () => {
          this.result = nativeReader.result;
          if (this.onload) {
            this.onload.call(this as unknown as FileReader, {} as ProgressEvent<FileReader>);
          }
        };
        nativeReader.onerror = (ev) => {
          if (this.onerror) {
            this.onerror.call(this as unknown as FileReader, ev);
          }
        };
        nativeReader.readAsArrayBuffer(blob);
      }
    }
    (window as any).FileReader = MockFileReader;
  });

  afterEach(() => {
    window.FileReader = originalFileReader;
    jest.clearAllMocks();
  });

  test('pastes 14 .JPG files from clipboardData.files (with empty MIME type) and calls preventDefault', async () => {
    const { container } = renderInput();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    const files = Array.from({ length: 14 }, (_, i) =>
      createMockFile(`IMG_${String(i + 1).padStart(4, '0')}.JPG`, '', 5000)
    );

    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
    pasteEvent.clipboardData = {
      files,
      items: [],
      getData: () => '',
    };

    await act(async () => {
      fireEvent(textarea, pasteEvent);
    });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(textarea.value).toBe('');

    await waitFor(() => {
      expect(container.querySelectorAll('.attachment-tile.image-tile').length).toBe(14);
    });
  });

  test('pastes files from clipboardData.items when item.type is empty (.JPG) and deduplicates against clipboardData.files', async () => {
    const { container } = renderInput();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    const file1 = createMockFile('PHOTO_1.JPG', '', 2048);
    const file2 = createMockFile('PHOTO_2.JPG', '', 4096);

    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
    pasteEvent.clipboardData = {
      files: [file1],
      items: [
        { kind: 'file', type: '', getAsFile: () => file1 },
        { kind: 'file', type: '', getAsFile: () => file2 },
      ],
      getData: () => '',
    };

    await act(async () => {
      fireEvent(textarea, pasteEvent);
    });

    expect(pasteEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(container.querySelectorAll('.attachment-tile.image-tile').length).toBe(2);
    });
  });

  test('intercepts macOS Finder local file paths in text/plain when clipboard files are blocked', async () => {
    const { container } = renderInput();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    const rawPaths = [
      '/Users/ytwong/Downloads/IMG_0001.JPG',
      '/Users/ytwong/Downloads/IMG_0002.JPG',
      '/Users/ytwong/Downloads/IMG_0003.JPG',
    ].join('\n');

    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
    pasteEvent.clipboardData = {
      files: [],
      items: [],
      getData: (type: string) => (type === 'text/plain' ? rawPaths : ''),
    };

    await act(async () => {
      fireEvent(textarea, pasteEvent);
    });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(textarea.value).toBe('');
    expect(
      screen.getByText(/Browser security prevents pasting local file paths directly/i)
    ).toBeInTheDocument();
  });

  test('intercepts Windows, Linux, and file:/// local file paths in text/plain', async () => {
    const { container } = renderInput();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    for (const path of [
      'C:\\Users\\student\\Downloads\\page1.pdf',
      '/home/student/scans/essay.png',
      'file:///Users/student/Desktop/work.heic',
    ]) {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
      pasteEvent.clipboardData = {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? path : ''),
      };

      await act(async () => {
        fireEvent(textarea, pasteEvent);
      });

      expect(pasteEvent.defaultPrevented).toBe(true);
    }
  });

  test('allows normal text paste without interception', async () => {
    const { container } = renderInput();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
    pasteEvent.clipboardData = {
      files: [],
      items: [],
      getData: () => 'Edexcel 1MA1/2H June 2022',
    };

    await act(async () => {
      fireEvent(textarea, pasteEvent);
    });

    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(
      screen.queryByText(/Browser security prevents pasting local file paths directly/i)
    ).not.toBeInTheDocument();
  });

  test('supports drag-and-drop for multiple .JPG and .pdf files with drag-over visual state', async () => {
    const { container } = renderInput();
    const dropZone = container.querySelector('.followup-single-line-container') as HTMLDivElement;

    await act(async () => {
      fireEvent.dragEnter(dropZone, { dataTransfer: { files: [] } });
    });
    expect(dropZone.classList.contains('drag-over')).toBe(true);

    // Nested dragEnter + dragLeave should keep drag-over active until outer dragLeave
    await act(async () => {
      fireEvent.dragEnter(dropZone, { dataTransfer: { files: [] } });
      fireEvent.dragLeave(dropZone, { dataTransfer: { files: [] } });
    });
    expect(dropZone.classList.contains('drag-over')).toBe(true);

    const droppedFiles = [
      createMockFile('PAGE_1.JPG', '', 4096),
      createMockFile('MARK_SCHEME.pdf', 'application/pdf', 8192),
    ];

    await act(async () => {
      fireEvent.drop(dropZone, {
        dataTransfer: { files: droppedFiles },
      });
    });

    expect(dropZone.classList.contains('drag-over')).toBe(false);
    await waitFor(() => {
      expect(container.querySelectorAll('.attachment-tile.image-tile').length).toBe(1);
      expect(container.querySelectorAll('.attachment-tile.pdf-tile').length).toBe(1);
    });
  });

  test('shows warning when dropping only unsupported files', async () => {
    const { container } = renderInput();
    const dropZone = container.querySelector('.followup-single-line-container') as HTMLDivElement;

    const unsupported = [createMockFile('notes.txt', 'text/plain', 512)];
    await act(async () => {
      fireEvent.drop(dropZone, {
        dataTransfer: { files: unsupported },
      });
    });

    expect(
      screen.getByText(/Only image files \(JPG, PNG, WEBP, HEIC, etc\.\) and PDFs are supported\./i)
    ).toBeInTheDocument();
  });

  test('ignores paste and drop when isProcessing or isNegative is true', async () => {
    for (const override of [{ isProcessing: true }, { isNegative: true }]) {
      const { container, unmount } = renderInput(override);
      const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
      const dropZone = container.querySelector('.followup-single-line-container') as HTMLDivElement;

      const file = createMockFile('IMG_1.JPG', '', 2048);
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
      pasteEvent.clipboardData = {
        files: [file],
        items: [],
        getData: () => '',
      };

      await act(async () => {
        fireEvent(textarea, pasteEvent);
        fireEvent.dragEnter(dropZone, { dataTransfer: { files: [] } });
        fireEvent.drop(dropZone, { dataTransfer: { files: [file] } });
      });

      expect(pasteEvent.defaultPrevented).toBe(false);
      expect(dropZone.classList.contains('drag-over')).toBe(false);
      expect(container.querySelectorAll('.attachment-tile.image-tile').length).toBe(0);
      expect(container.querySelectorAll('.followup-preview-image').length).toBe(0);
      unmount();
    }
  });

  test('filters out unsupported files when dropping a mixed batch', async () => {
    const { container } = renderInput();
    const dropZone = container.querySelector('.followup-single-line-container') as HTMLDivElement;

    const mixed = [
      createMockFile('notes.txt', 'text/plain', 512),
      createMockFile('PAGE_1.JPG', '', 2048),
      createMockFile('PAGE_2.PNG', '', 2048),
      createMockFile('PAGE_3.HEIC', '', 2048),
    ];

    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: mixed } });
    });

    await waitFor(() => {
      expect(container.querySelectorAll('.attachment-tile.image-tile').length).toBe(2);
    });
  });

  test('renders context-chip-container in mode="follow-up" when contextQuestionId is set', () => {
    const { container } = renderInput({ mode: 'follow-up', contextQuestionId: '3' });
    expect(container.querySelector('.context-chip-container')).toBeInTheDocument();
    expect(screen.getByText('Question 3 Focused')).toBeInTheDocument();
    expect(screen.getByText('AUTO')).toBeInTheDocument();
  });

  test('does not render context-chip-container in mode="first-time" even if contextQuestionId is provided', () => {
    const { container } = renderInput({ mode: 'first-time', contextQuestionId: '3' });
    expect(container.querySelector('.context-chip-container')).not.toBeInTheDocument();
    expect(screen.queryByText('Question 3 Focused')).not.toBeInTheDocument();
  });

  test('tracks file_attached when a valid file is selected via file input', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;

    // Minimal valid JPEG magic bytes (FF D8 FF E0)
    const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
    const validJpeg = new File([jpegBytes], 'homework.jpg', { type: 'image/jpeg' });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [validJpeg] } });
    });

    await waitFor(() => {
      expect(trackFunnelEvent).toHaveBeenCalledWith(
        'file_attached',
        expect.objectContaining({
          source: 'unified_chat_input',
          mode: 'first-time',
          fileCount: 1,
          totalFileCount: 1,
        }),
        'test-user'
      );
    });
  });

  test('auto-converts a valid HEIC file to JPEG and tracks file_attached', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    const heic2any = require('heic2any').default;
    heic2any.mockResolvedValueOnce(
      new Blob([new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])], { type: 'image/jpeg' })
    );

    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;

    // Real ISO BMFF ftyp + 'heic' brand header (bytes 4..11)
    const heicBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // 'ftyp'
      0x68, 0x65, 0x69, 0x63, // 'heic'
      0x00, 0x00, 0x00, 0x00,
    ]);
    const heicFile = new File([heicBytes], 'IMG_0001.heic', { type: 'image/heic' });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [heicFile] } });
    });

    await waitFor(() => {
      expect(trackFunnelEvent).toHaveBeenCalledWith(
        'file_attached',
        expect.objectContaining({
          source: 'unified_chat_input',
          mode: 'first-time',
          fileCount: 1,
          totalFileCount: 1,
          fileTypes: ['image/jpeg'],
        }),
        'test-user'
      );
    });
  });

  test('accepts a PDF with leading BOM/whitespace before %PDF- header', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;

    const pdfWithLeadingBytes = new Uint8Array([
      0xEF, 0xBB, 0xBF, 0x20, 0x0A, // UTF-8 BOM + whitespace
      0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x37, // %PDF-1.7
    ]);
    const pdfFile = new File([pdfWithLeadingBytes], 'scan.pdf', { type: 'application/pdf' });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    });

    await waitFor(() => {
      expect(trackFunnelEvent).toHaveBeenCalledWith(
        'file_attached',
        expect.objectContaining({
          source: 'unified_chat_input',
          mode: 'first-time',
          fileCount: 1,
          fileTypes: ['application/pdf'],
        }),
        'test-user'
      );
    });
  });

  test('tracks client_file_rejected when an unsupported or empty file is selected via file input', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;

    // ZIP/DOCX magic bytes (PK\x03\x04)
    const docxBytes = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00]);
    const unsupportedFile = new File(
      [docxBytes],
      'essay.docx',
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
    );

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [unsupportedFile] } });
    });

    await waitFor(() => {
      expect(trackFunnelEvent).toHaveBeenCalledWith(
        'client_file_rejected',
        expect.objectContaining({
          source: 'unified_chat_input',
          mode: 'first-time',
          reason: 'unsupported_format',
          fileName: 'essay.docx',
        }),
        'test-user'
      );
    });
  });

  test('tracks client_file_rejected when dropping only unsupported files', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    const { container } = renderInput();
    const dropZone = container.querySelector('.followup-single-line-container') as HTMLDivElement;

    const unsupported = [createMockFile('essay.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 2048)];
    await act(async () => {
      fireEvent.drop(dropZone, {
        dataTransfer: { files: unsupported },
      });
    });

    expect(trackFunnelEvent).toHaveBeenCalledWith(
      'client_file_rejected',
      expect.objectContaining({
        source: 'unified_chat_input',
        mode: 'first-time',
        reason: 'unsupported_drop_format',
        fileName: 'essay.docx',
      }),
      'test-user'
    );
  });

  test('disables Send button when pre-inspect flags file as invalid, but allows explicit "mark anyway" override', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-invalid',
      preInspectSessionId: 'pi-invalid-1',
      overallStatus: 'invalid',
      docType: 'non_academic',
      isWarning: true,
      bannerTitle: 'Not an academic exam or homework image',
      suggestions: [{ id: 'replace', label: 'Replace with a homework photo', action: 'replace_file' }],
      perFileRoles: [{ fileName: 'screenshot.jpg', role: 'non_academic', pageCount: 1, sampledPages: [0] }],
    });

    const { container, props } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;

    const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
    const file = new File([jpegBytes], 'screenshot.jpg', { type: 'image/jpeg' });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });

    await waitFor(() => {
      expect(screen.getByText('Not an academic exam or homework image')).toBeInTheDocument();
    });

    // Main Send button must be disabled so user doesn't accidentally hit auth wall or mark junk
    const sendBtn = screen.getByTestId('send-button');
    expect(sendBtn).toBeDisabled();

    // Explicit escape hatch lets user override a false-positive invalid classification
    const overrideBtn = screen.getByRole('button', { name: /This is my homework — mark anyway/i });
    await act(async () => {
      fireEvent.click(overrideBtn);
    });

    await waitFor(() => {
      expect(props.onAnalyzeImage).toHaveBeenCalledTimes(1);
    });
  });

  test('holds Send button while pre-inspect is running, then renders function-success Official MS title and inline 2-click Change picker', async () => {
    const ConfigService = require('../../services/configService').default;
    ConfigService.getExamMetadata.mockResolvedValue({
      boards: ['CIE'],
      qualifications: ['International AS'],
      tiers: [],
      papers: [
        'International AS CIE - 9701/22 - May/June 2022',
        'International AS CIE - 9701/22 - Oct/Nov 2022',
        'International AS CIE - 9701/22 - May/June 2023',
      ],
      codes: ['9701/22'],
      paperMeta: {
        'International AS CIE - 9701/22 - May/June 2022': {
          qualification: 'International AS',
          board: 'CIE',
          subject: 'Chemistry',
          code: '9701/22',
          series: 'May/June 2022',
          tier: '',
        },
        'International AS CIE - 9701/22 - Oct/Nov 2022': {
          qualification: 'International AS',
          board: 'CIE',
          subject: 'Chemistry',
          code: '9701/22',
          series: 'Oct/Nov 2022',
          tier: '',
        },
        'International AS CIE - 9701/22 - May/June 2023': {
          qualification: 'International AS',
          board: 'CIE',
          subject: 'Chemistry',
          code: '9701/22',
          series: 'May/June 2023',
          tier: '',
        },
      },
    });

    const { preInspectUploadedFiles, setPendingPreInspectContext } = require('../../services/preInspectService');
    let resolvePreInspect: (val: any) => void;
    preInspectUploadedFiles.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePreInspect = resolve; })
    );

    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const file = createMockFile('chem-page.jpg', 'image/jpeg', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });

    // While Pre-Inspect is in flight, Send must be held
    await waitFor(() => {
      expect(screen.getByText(/Checking file/i)).toBeInTheDocument();
      expect(preInspectUploadedFiles).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('send-button')).toBeDisabled();

    // Resolve Pre-Inspect with official DB mark scheme match
    await act(async () => {
      resolvePreInspect!({
        preInspectToken: 'tok-official-1',
        overallStatus: 'ready',
        docType: 'student_work',
        isWarning: false,
        examBoard: 'CIE',
        subject: 'Chemistry',
        paperCode: '9701/22',
        examSeries: 'May/June 2022',
        markSchemeSource: 'db_official',
        matchedPaper: {
          board: 'CIE',
          subject: 'Chemistry',
          paperCode: '9701/22',
          examSeries: 'May/June 2022',
          displayLabel: 'CIE · 9701/22 · May/June 2022',
        },
        hasMarkScheme: true,
        requiresMarkScheme: false,
        hasHandwriting: true,
        bannerTitle: 'CIE · 9701/22 · May/June 2022 · Chemistry · Official mark scheme found · Ready to mark',
        bannerMessage: '',
        suggestions: [],
        perFileRoles: [{ fileName: 'chem-page.jpg', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
      });
    });

    // Send unlocks and green function-success title + Official MS badge appear
    await waitFor(() => {
      expect(screen.getByTestId('send-button')).not.toBeDisabled();
    });
    const titleEl = container.querySelector('.pre-inspect-title');
    expect(titleEl).toHaveClass('function-success');
    expect(titleEl?.textContent).toContain('May/June 2022');
    expect(screen.getByText('Official MS')).toBeInTheDocument();

    // Click Change -> pick Oct/Nov 2022 in 1 click (sibling series pinned at top)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    await waitFor(() => {
      expect(screen.getByText(/Oct\/Nov 2022/i)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText(/Oct\/Nov 2022/i));

    expect(setPendingPreInspectContext).toHaveBeenCalledWith(
      expect.objectContaining({
        userConfirmedPaper: expect.objectContaining({
          paperCode: '9701/22',
          examSeries: 'Oct/Nov 2022',
        }),
        preInspectRejected: false,
      })
    );
    expect(container.querySelector('.pre-inspect-title')?.textContent).toContain('Oct/Nov 2022');

    // Open Change again and reject suggestion -> sets preInspectRejected: true
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('button', { name: /Not in list — auto-detect during marking/i }));
    expect(setPendingPreInspectContext).toHaveBeenCalledWith(
      expect.objectContaining({
        userConfirmedPaper: null,
        preInspectRejected: true,
      })
    );
  });

  test('renders function-success ready state, hides Select paper, and shows + Mark scheme for non-past-paper homework', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'pi-homework-maths',
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      subject: 'Mathematics',
      markSchemeSource: 'none',
      hasMarkScheme: false,
      requiresMarkScheme: false,
      hasHandwriting: true,
      bannerTitle: 'Mathematics · Ready to mark',
      bannerMessage: '',
      perFileRoles: [{ fileName: 'hw.jpg', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
      suggestions: [],
    });

    const { container } = renderInput();
    const input = container.querySelector('#unified-file-input') as HTMLInputElement;
    const hwFile = createMockFile('hw.jpg', 'image/jpeg', 4096);
    fireEvent.change(input, { target: { files: [hwFile] } });

    await waitFor(() => {
      const titleEl = container.querySelector('.pre-inspect-title');
      expect(titleEl).toBeInTheDocument();
      expect(titleEl).toHaveClass('function-success');
      expect(titleEl?.textContent).toBe('Mathematics · Ready to mark');
    });

    expect(container.querySelector('.pre-inspect-ready-icon')).toHaveClass('function-success');
    expect(screen.queryByText('Select paper')).not.toBeInTheDocument();
    expect(screen.getByText('+ Mark scheme')).toBeInTheDocument();
    expect(screen.queryByLabelText('Dismiss')).not.toBeInTheDocument();
  });

  test('renders Your MS badge when user attaches their own mark scheme', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-user-ms',
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      examBoard: 'CIE',
      subject: 'Chemistry',
      paperCode: '9701/22',
      markSchemeSource: 'user_attached',
      attachedMarkSchemeFileName: '9701_s22_ms_22.pdf',
      hasMarkScheme: true,
      requiresMarkScheme: false,
      hasHandwriting: true,
      bannerTitle: 'CIE · 9701/22 · Chemistry · Using your attached mark scheme · Ready to mark',
      bannerMessage: '',
      suggestions: [],
      perFileRoles: [{ fileName: 'paper.pdf', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
    });

    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const file = createMockFile('paper.pdf', 'application/pdf', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });

    await waitFor(() => {
      expect(screen.getByText('Your MS')).toBeInTheDocument();
    });
    const titleEl = container.querySelector('.pre-inspect-title');
    expect(titleEl).toHaveClass('pre-inspect-title--user-ms');
    expect(titleEl?.textContent).toContain('9701_s22_ms_22.pdf');
  });

  test('auto-enables generic rubric on Send for non-past-paper missing_mark_scheme, but NOT for official past papers', async () => {
    const { preInspectUploadedFiles, setPendingPreInspectContext } = require('../../services/preInspectService');
    setPendingPreInspectContext.mockClear();

    // Case 1: Non-past-paper ESL answers (looksLikePastPaper: false)
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-esl-non-pp',
      overallStatus: 'action_needed',
      docType: 'missing_mark_scheme',
      isWarning: false,
      subject: 'ESL',
      markSchemeSource: 'none',
      hasMarkScheme: false,
      requiresMarkScheme: true,
      hasHandwriting: true,
      looksLikePastPaper: false,
      bannerTitle: 'ESL · Answers only — attach the question prompt or mark scheme, or mark with AI General Rubric',
      bannerMessage: '',
      suggestions: [
        { id: 'attach-ms', label: 'Attach the question prompt or mark scheme (optional)', action: 'attach_file' },
        { id: 'generic-rubric', label: 'Mark now with AI General Rubric', action: 'submit_generic_rubric' },
      ],
      perFileRoles: [{ fileName: 'esl.jpg', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
    });

    const { container, unmount } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [createMockFile('esl.jpg', 'image/jpeg', 2048)] } });
    });

    await waitFor(() => {
      expect(screen.getByText(/ESL · Answers only/i)).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    expect(setPendingPreInspectContext).toHaveBeenCalledWith(
      expect.objectContaining({
        preInspectToken: 'tok-esl-non-pp',
        allowGenericSubjectMarking: true,
      })
    );
    unmount();

    // Case 2: Official past paper (looksLikePastPaper: true) -> must NOT auto-enable generic rubric on Send
    setPendingPreInspectContext.mockClear();
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-bio-pp',
      overallStatus: 'action_needed',
      docType: 'missing_mark_scheme',
      isWarning: false,
      subject: 'Biology',
      markSchemeSource: 'none',
      hasMarkScheme: false,
      requiresMarkScheme: true,
      hasHandwriting: true,
      looksLikePastPaper: true,
      bannerTitle: 'Biology — attach a mark scheme for official grading',
      bannerMessage: '',
      suggestions: [
        { id: 'attach-ms', label: 'Attach official mark scheme (recommended)', action: 'attach_file' },
        { id: 'generic-rubric', label: 'Mark now with AI General Rubric', action: 'submit_generic_rubric' },
      ],
      perFileRoles: [{ fileName: 'bio.jpg', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
    });

    const rendered2 = renderInput();
    const fileInput2 = rendered2.container.querySelector('#unified-file-input') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput2, { target: { files: [createMockFile('bio.jpg', 'image/jpeg', 2048)] } });
    });

    await waitFor(() => {
      expect(screen.getByText(/Biology — attach a mark scheme/i)).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    const bioSendCall = setPendingPreInspectContext.mock.calls.find(
      (call: any[]) => call[0]?.preInspectToken === 'tok-bio-pp' && 'userConfirmedPaper' in call[0]
    );
    expect(bioSendCall).toBeDefined();
    expect(bioSendCall[0].allowGenericSubjectMarking).toBeUndefined();
  });

  test('allows text follow-up / explain at <= 0 credits on a marked session while keeping file upload and mode buttons disabled', async () => {
    const markedSession = {
      id: 'sub-1795947993379-66p1am',
      messageType: 'Marking',
      graceFollowUpsUsed: 2,
      messages: [{ markingContext: { questionResults: [{ number: '1' }] } }],
    };
    const { container, props } = renderInput({
      mode: 'follow-up',
      isNegative: true,
      currentSession: markedSession,
    });

    // Shows calm grace follow-up counter (8 left out of 10)
    expect(screen.getByText(/8 free follow-up questions left on this paper/i)).toBeInTheDocument();

    // Upload, camera, Model Answer, and Explain Mark Scheme buttons must stay disabled
    expect(screen.getByRole('button', { name: /Add Files/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Scan with Camera/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Generate Model Answer/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Explain Mark Scheme/i })).toBeDisabled();

    // Typing a follow-up / explain question enables Send and calls onSendMessage
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Explain why I lost a mark on Q1(b)(iv)' } });

    const sendBtn = screen.getByTestId('send-button');
    expect(sendBtn).not.toBeDisabled();

    await act(async () => {
      fireEvent.click(sendBtn);
    });
    expect(props.onSendMessage).toHaveBeenCalledWith('Explain why I lost a mark on Q1(b)(iv)');
  });

  test('blocks text follow-up once all 10 grace follow-up questions on the marked session are exhausted', () => {
    const exhaustedSession = {
      id: 'sub-1795947993379-66p1am',
      messageType: 'Marking',
      graceFollowUpsUsed: 10,
      messages: [{ markingContext: { questionResults: [{ number: '1' }] } }],
    };
    const { container } = renderInput({
      mode: 'follow-up',
      isNegative: true,
      currentSession: exhaustedSession,
    });

    expect(screen.getByText(/used all 10 free follow-up questions/i)).toBeInTheDocument();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Another follow-up question' } });
    expect(screen.getByTestId('send-button')).toBeDisabled();
  });

  test('renders Gemini-style starter actions on empty first-time composer and tracks action clicks', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    sessionStorage.clear();

    renderInput();

    await waitFor(() => {
      expect(screen.getByText('What are we marking today?')).toBeInTheDocument();
    });
    expect(screen.getByText(/Upload paper \(PDF or photos\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Scan with camera/i)).toBeInTheDocument();
    expect(screen.getByText(/Browse past papers/i)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Browse past papers/i));
    expect(trackFunnelEvent).toHaveBeenCalledWith(
      'past_papers_opened',
      expect.objectContaining({ source: 'cold_start' }),
      'test-user'
    );
  });

  test('keeps landing screen calm and pre-filters Past Papers to International AS on 1-click browse from /exams/international-a-level', async () => {
    const { saveLandingExamContext, clearLandingExamContext } = require('../../utils/landingContext');
    const ConfigService = require('../../services/configService').default;
    ConfigService.getExamMetadata.mockResolvedValueOnce({
      boards: ['AQA', 'CIE', 'Pearson Edexcel'],
      qualifications: ['GCSE', 'IGCSE', 'A-Level', 'International AS'],
      tiers: [],
      papers: [
        'GCSE Pearson Edexcel - 1MA1/1H - June 2024',
        'International AS CIE - 9701/22 - May/June 2022',
      ],
      codes: ['1MA1/1H', '9701/22'],
      qualificationBoards: {
        GCSE: ['Pearson Edexcel'],
        'International AS': ['CIE'],
      },
      paperMeta: {
        'GCSE Pearson Edexcel - 1MA1/1H - June 2024': {
          qualification: 'GCSE',
          board: 'Pearson Edexcel',
          subject: 'Mathematics',
          code: '1MA1/1H',
          series: 'June 2024',
          tier: 'Higher Tier',
        },
        'International AS CIE - 9701/22 - May/June 2022': {
          qualification: 'International AS',
          board: 'CIE',
          subject: 'Chemistry',
          code: '9701/22',
          series: 'May/June 2022',
          tier: '',
        },
      },
    });

    saveLandingExamContext({
      board: '',
      subject: '',
      qualification: 'IAL',
      qualificationAliases: ['IAL', 'International AS'],
      qualificationLabel: 'International A-Level',
      sourcePath: '/exams/international-a-level',
    });

    try {
      renderInput();

      // Arrival stays calm (gallery closed) with International AS context in the prompt
      await waitFor(() => {
        expect(screen.getByText('International AS')).toBeInTheDocument();
      });
      const browseRow = screen.getByText(/Browse International AS past papers/i);
      expect(browseRow).toBeInTheDocument();
      expect(screen.queryByText(/9701\/22/)).not.toBeInTheDocument();

      // Clicking Browse opens the gallery pre-filtered to International AS and hides the redundant prompt
      fireEvent.click(browseRow);
      await waitFor(() => {
        expect(screen.getByText('CIE 9701/22')).toBeInTheDocument();
      });
      expect(screen.getByText('May/June 2022')).toBeInTheDocument();
      expect(screen.queryByText(/1MA1\/1H/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Browse International AS past papers/i)).not.toBeInTheDocument();

      // Single-option Board/Subject rows are hidden; compact header count + Reset + BYOMS row appear
      expect(screen.queryByText('All Boards')).not.toBeInTheDocument();
      expect(screen.queryByText('All Subjects')).not.toBeInTheDocument();
      expect(screen.getByText('Past Papers')).toBeInTheDocument();
      expect(screen.getByText('· 1')).toBeInTheDocument();
      expect(screen.getByText(/Don't see your International AS paper\?/i)).toBeInTheDocument();

      // Clicking Reset clears active filters and reveals all papers
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
      await waitFor(() => {
        expect(screen.getByText(/1MA1\/1H/)).toBeInTheDocument();
      });
    } finally {
      clearLandingExamContext();
    }
  });

  test('shows tailored cold-start prompt instead of unrelated GCSE papers when landing exam has no DB papers yet', async () => {
    const { saveLandingExamContext, clearLandingExamContext } = require('../../utils/landingContext');
    const ConfigService = require('../../services/configService').default;
    ConfigService.getExamMetadata.mockResolvedValueOnce({
      boards: ['AQA', 'Pearson Edexcel'],
      qualifications: ['GCSE', 'A-Level'],
      tiers: [],
      papers: ['GCSE Pearson Edexcel - 1MA1/1H - June 2024'],
      codes: ['1MA1/1H'],
    });

    saveLandingExamContext({
      board: 'IB',
      subject: '',
      qualification: 'IB',
      qualificationAliases: ['IB'],
      qualificationLabel: 'IB Diploma',
      sourcePath: '/exams/ib-diploma',
    });

    try {
      renderInput();

      await waitFor(() => {
        expect(screen.getByText('IB Diploma')).toBeInTheDocument();
      });
      expect(screen.getByText(/Upload IB Diploma paper & mark scheme/i)).toBeInTheDocument();
      expect(screen.queryByText(/1MA1\/1H/)).not.toBeInTheDocument();

      // Clicking Browse opens Past Papers filtered to 0 IB Diploma papers with active tab + BYOMS row
      fireEvent.click(screen.getByText(/Browse IB Diploma past papers/i));
      await waitFor(() => {
        expect(screen.getByText('· 0')).toBeInTheDocument();
      });
      expect(screen.getByText(/Don't see your IB Diploma paper\? Upload it with the official mark scheme \(free\)/i)).toBeInTheDocument();
      expect(screen.queryByText(/1MA1\/1H/)).not.toBeInTheDocument();

      // Clicking All Levels clears the unmatched exam filter and shows built-in papers
      fireEvent.click(screen.getByRole('tab', { name: 'All Levels' }));
      await waitFor(() => {
        expect(screen.getByText(/1MA1\/1H/)).toBeInTheDocument();
      });
    } finally {
      clearLandingExamContext();
    }
  });

  test('shows attach-paper guidance when user types non-matching text in first-time mode', async () => {
    const { trackFunnelEvent } = require('../../utils/funnelTracker');
    sessionStorage.clear();

    const { container } = renderInput();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'mark my chemistry homework' } });

    await waitFor(() => {
      expect(
        screen.getByText(/To mark your work, attach your paper \(PDF or photos\) — no need to type first/i)
      ).toBeInTheDocument();
    });
    expect(trackFunnelEvent).toHaveBeenCalledWith(
      'composer_text_typed',
      expect.objectContaining({ mode: 'first-time', hasFiles: false }),
      'test-user'
    );
  });

  test('keeps Send disabled when typing generic board name "AQA" in Model Answer mode even if only 1 AQA paper exists', async () => {
    const ConfigService = require('../../services/configService').default;
    ConfigService.getExamMetadata.mockResolvedValueOnce({
      boards: ['AQA'],
      qualifications: ['GCSE'],
      tiers: [],
      papers: ['GCSE AQA - 8464/B/1H - June 2024'],
      codes: ['8464/B/1H'],
    });

    mockIsModelAnswerMode = true;
    try {
      const { container } = renderInput();
      await waitFor(() => {
        expect(ConfigService.getExamMetadata).toHaveBeenCalled();
      });

      const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'AQA' } });

      expect(screen.getByTestId('send-button')).toBeDisabled();
      expect(screen.queryByText(/What would you like to do with/i)).not.toBeInTheDocument();
      expect(
        screen.getByText(/Please select a specific paper from Past Papers or enter a paper code/i)
      ).toBeInTheDocument();

      // Entering an actual paper code enables Send
      fireEvent.change(textarea, { target: { value: '8464/B/1H' } });
      await waitFor(() => {
        expect(screen.getByTestId('send-button')).not.toBeDisabled();
      });
    } finally {
      mockIsModelAnswerMode = false;
    }
  });

  test('promotes deep-linked paper code (e.g. 9701-22-MAY2022) into a PAPER attachment tile and clears raw code text', async () => {
    const ConfigService = require('../../services/configService').default;
    ConfigService.getExamMetadata.mockResolvedValueOnce({
      boards: ['CIE'],
      qualifications: ['International AS'],
      tiers: [],
      papers: ['International AS CIE - 9701/22 - May/June 2022'],
      codes: ['9701/22'],
      paperMeta: {
        'International AS CIE - 9701/22 - May/June 2022': {
          qualification: 'International AS',
          board: 'CIE',
          subject: 'Chemistry',
          code: '9701/22',
          series: 'May/June 2022',
          tier: '',
        },
      },
    });

    mockInitialInput = '9701-22-MAY2022';
    mockPendingModelAnswerPaper = '9701-22-MAY2022';
    try {
      const { container, rerender, props } = renderInput();

      await waitFor(() => {
        expect(screen.getByText('PAPER')).toBeInTheDocument();
      });
      expect(container.querySelector('.attachment-tile.paper-tile')).toHaveTextContent('CIE 9701/22');
      const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
      expect(textarea.value).toBe('');

      // Single click on "Generate model answers for this paper" activates Model Answer mode
      mockSetIsModelAnswerMode.mockClear();
      const genBtn = screen.getByRole('button', { name: /Generate model answers for this paper/i });
      fireEvent.click(genBtn);
      expect(mockSetIsModelAnswerMode).toHaveBeenCalledWith(true);

      // Once isModelAnswerMode is true, pre-inspect-panel hides and bottom action strip does not appear
      mockIsModelAnswerMode = true;
      rerender(<UnifiedChatInput {...props} />);
      expect(screen.queryByRole('button', { name: /Generate model answers for this paper/i })).not.toBeInTheDocument();
      expect(container.querySelector('.composer-bottom-action-strip')).toBeNull();

      // Exiting Model Answer mode restores pre-inspect-panel cleanly instead of showing bottom action strip
      mockIsModelAnswerMode = false;
      rerender(<UnifiedChatInput {...props} />);
      expect(screen.getByRole('button', { name: /Generate model answers for this paper/i })).toBeInTheDocument();
      expect(container.querySelector('.composer-bottom-action-strip')).toBeNull();
    } finally {
      mockInitialInput = '';
      mockPendingModelAnswerPaper = null;
      mockIsModelAnswerMode = false;
    }
  });

  test('defers pre-inspect while creditsLoading is true for logged-in user and skips if resolved as exhausted', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockClear();
    mockCreditsLoading = true;

    const { container, rerender, props } = renderInput({ isNegative: false });
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const pdf = createMockFile('Zeyad Mock 4.pdf', 'application/pdf', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [pdf] } });
    });

    await new Promise((r) => setTimeout(r, 100));
    expect(preInspectUploadedFiles).not.toHaveBeenCalled();

    // Credits finish loading as exhausted -> pre-inspect must still never run
    mockCreditsLoading = false;
    await act(async () => {
      rerender(<UnifiedChatInput {...props} isNegative={true} />);
    });

    await new Promise((r) => setTimeout(r, 100));
    expect(preInspectUploadedFiles).not.toHaveBeenCalled();
  });

  test('refreshes credits and opens credits modal when pre-inspect rejects with credits_exhausted', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockReset();
    preInspectUploadedFiles.mockRejectedValueOnce(
      Object.assign(new Error('Credits exhausted'), {
        credits_exhausted: true,
        remaining: -33.1,
      })
    );

    const { container } = renderInput({ isNegative: false });
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const pdf = createMockFile('Zeyad Mock 4.pdf', 'application/pdf', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [pdf] } });
    });

    await waitFor(() => {
      expect(mockRefreshCredits).toHaveBeenCalledTimes(1);
      expect(mockSetShowCreditsModal).toHaveBeenCalledWith(true);
    });
    expect(screen.queryByText(/Ready to mark/i)).not.toBeInTheDocument();
  });

  test('encourages uploading plain full exam paper for MS-only DB paper and submits to model-answer / marking-scheme handler with files', async () => {
    const ConfigService = require('../../services/configService').default;
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    const paperKey = 'IAL Pearson Edexcel - WBI11/01 - January 2020';

    ConfigService.getExamMetadata.mockResolvedValue({
      boards: ['Pearson Edexcel'],
      qualifications: ['IAL'],
      tiers: [],
      papers: [paperKey],
      codes: ['WBI11/01'],
      subjects: ['Biology'],
      paperSubjects: { [paperKey]: 'Biology' },
      paperMeta: {
        [paperKey]: {
          qualification: 'IAL',
          board: 'Pearson Edexcel',
          subject: 'Biology',
          code: 'WBI11/01',
          series: 'January 2020',
          tier: '',
          hasFullPaper: false,
          hasMarkScheme: true,
          schemeDocId: 'official_wbi11_01_jan_2020',
        },
      },
    });
    preInspectUploadedFiles.mockResolvedValue({
      preInspectToken: 'tok-qp-1',
      overallStatus: 'ready',
      docType: 'question_paper',
      isWarning: false,
      markSchemeSource: 'db_official',
      hasMarkScheme: true,
      bannerTitle: 'WBI11/01 · Question paper detected',
      suggestions: [],
      perFileRoles: [
        {
          fileName: 'WBI11_01_que.pdf',
          role: 'question_paper',
          pageCount: 16,
          sampledPages: [0],
          hasHandwriting: false,
          hasPrintedQuestions: true,
        },
      ],
    });

    mockOnGenerateModelAnswer.mockResolvedValue(true);
    mockOnExplainMarkingScheme.mockResolvedValue(true);
    mockInitialInput = 'WBI11/01 January 2020';
    mockPendingModelAnswerPaper = 'WBI11/01 January 2020';

    try {
      const { container, rerender, props } = renderInput();

      await waitFor(() => {
        expect(screen.getByText('PAPER')).toBeInTheDocument();
      });
      const paperTile = container.querySelector('.attachment-tile.paper-tile') as HTMLElement;
      expect(paperTile).toHaveTextContent('WBI11/01');
      expect(paperTile).toHaveTextContent('IAL Biology');
      expect(paperTile).toHaveTextContent('January 2020');

      // Clicking "Generate model answers for this paper" enters Model Answer mode and shows the encouraging upload prompt
      mockSetIsModelAnswerMode.mockClear();
      fireEvent.click(screen.getByRole('button', { name: /Generate model answers for this paper/i }));
      expect(mockSetIsModelAnswerMode).toHaveBeenCalledWith(true);

      mockIsModelAnswerMode = true;
      rerender(<UnifiedChatInput {...props} />);

      expect(
        screen.getByText(/We have the official mark scheme for this paper, but the full question paper isn't in our library yet/i)
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Upload plain paper/i })).toBeInTheDocument();
      expect(
        screen.queryByText(/^Full question paper isn't in our library yet/i)
      ).not.toBeInTheDocument();
      expect(screen.getByTestId('send-button')).toBeDisabled();

      // Dismissing the top amber banner falls back to the inline warning
      fireEvent.click(screen.getByRole('button', { name: /Dismiss error/i }));
      expect(
        screen.getByText(/^Full question paper isn't in our library yet/i)
      ).toBeInTheDocument();

      // Attaching the plain PDF clears the inline warning and enables Send
      const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
      const pdf = createMockFile('WBI11_01_que.pdf', 'application/pdf', 4096);
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
      });

      await waitFor(() => {
        expect(screen.getByTestId('send-button')).not.toBeDisabled();
      });
      expect(
        screen.queryByText(/^Full question paper isn't in our library yet/i)
      ).not.toBeInTheDocument();

      // Clicking Send calls onGenerateModelAnswer with (paper, displayLabel, [pdf]) instead of onAnalyzeImage
      await act(async () => {
        fireEvent.click(screen.getByTestId('send-button'));
      });

      await waitFor(() => {
        expect(mockOnGenerateModelAnswer).toHaveBeenCalledTimes(1);
      });
      const [calledPaper, calledLabel, calledFiles, calledExtraOpts] = mockOnGenerateModelAnswer.mock.calls[0];
      expect(calledPaper).toBe(paperKey);
      expect(calledLabel).toContain('WBI11/01');
      expect(calledFiles).toEqual([pdf]);
      expect(calledExtraOpts).toEqual({
        schemeDocId: 'official_wbi11_01_jan_2020',
        preInspectToken: 'tok-qp-1',
      });
      expect(props.onAnalyzeImage).not.toHaveBeenCalled();
      expect(props.onAnalyzeMultiImage).not.toHaveBeenCalled();

      // Also verify Explain Marking Scheme path
      mockIsModelAnswerMode = false;
      mockIsMarkingSchemeMode = true;
      mockInitialInput = 'WBI11/01 January 2020';
      rerender(<UnifiedChatInput {...props} />);

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
      });

      await waitFor(() => {
        expect(screen.getByTestId('send-button')).not.toBeDisabled();
      });

      await act(async () => {
        fireEvent.click(screen.getByTestId('send-button'));
      });

      await waitFor(() => {
        expect(mockOnExplainMarkingScheme).toHaveBeenCalledTimes(1);
      });
      expect(mockOnExplainMarkingScheme.mock.calls[0][2]).toEqual([pdf]);
      expect(mockOnExplainMarkingScheme.mock.calls[0][3]).toEqual({
        schemeDocId: 'official_wbi11_01_jan_2020',
        preInspectToken: 'tok-qp-1',
      });
    } finally {
      mockInitialInput = '';
      mockPendingModelAnswerPaper = null;
      mockIsModelAnswerMode = false;
      mockIsMarkingSchemeMode = false;
      mockOnGenerateModelAnswer.mockReset();
      mockOnExplainMarkingScheme.mockReset();
    }
  });

  test('shows mismatch banner with 1-click switch button when uploaded paper conflicts with selected paper', async () => {
    const ConfigService = require('../../services/configService').default;
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    const janKey = 'IAL Pearson Edexcel - WBI11/01 - January 2020';
    const octKey = 'IAL Pearson Edexcel - WBI11/01 - October 2020';

    ConfigService.getExamMetadata.mockResolvedValue({
      boards: ['Pearson Edexcel'],
      qualifications: ['IAL'],
      tiers: [],
      papers: [janKey, octKey],
      codes: ['WBI11/01'],
      subjects: ['Biology'],
      paperSubjects: { [janKey]: 'Biology', [octKey]: 'Biology' },
      paperMeta: {
        [janKey]: {
          qualification: 'IAL',
          board: 'Pearson Edexcel',
          subject: 'Biology',
          code: 'WBI11/01',
          series: 'January 2020',
          tier: '',
          hasFullPaper: false,
          hasMarkScheme: true,
          schemeDocId: 'scheme-jan-2020',
        },
        [octKey]: {
          qualification: 'IAL',
          board: 'Pearson Edexcel',
          subject: 'Biology',
          code: 'WBI11/01',
          series: 'October 2020',
          tier: '',
          hasFullPaper: false,
          hasMarkScheme: true,
          schemeDocId: 'scheme-oct-2020',
        },
      },
    });
    preInspectUploadedFiles.mockResolvedValue({
      preInspectToken: 'tok-mismatch',
      overallStatus: 'ready',
      docType: 'question_paper',
      isWarning: false,
      markSchemeSource: 'db_official',
      hasMarkScheme: true,
      examBoard: 'Pearson Edexcel',
      paperCode: 'WBI11/01',
      examSeries: 'October 2020',
      matchedPaper: {
        board: 'Pearson Edexcel',
        paperCode: 'WBI11/01',
        examSeries: 'October 2020',
        subject: 'Biology',
        displayLabel: 'Pearson Edexcel · WBI11/01 · October 2020',
      },
      bannerTitle: 'WBI11/01 · Question paper detected',
      suggestions: [],
      perFileRoles: [
        {
          fileName: 'WBI11_01_oct.pdf',
          role: 'question_paper',
          pageCount: 16,
          sampledPages: [0],
          hasHandwriting: false,
          hasPrintedQuestions: true,
        },
      ],
    });

    mockInitialInput = 'WBI11/01 January 2020';
    mockPendingModelAnswerPaper = 'WBI11/01 January 2020';
    mockIsModelAnswerMode = true;

    try {
      const { container } = renderInput();

      await waitFor(() => {
        expect(screen.getByText('PAPER')).toBeInTheDocument();
      });

      const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
      const pdf = createMockFile('WBI11_01_oct.pdf', 'application/pdf', 4096);
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
      });

      const switchBtn = await screen.findByRole('button', {
        name: /Switch to Pearson Edexcel · WBI11\/01 · October 2020/i,
      });
      expect(switchBtn).toBeInTheDocument();

      fireEvent.click(switchBtn);
      await waitFor(() => {
        expect(
          screen.queryByRole('button', { name: /Switch to Pearson Edexcel · WBI11\/01 · October 2020/i })
        ).not.toBeInTheDocument();
      });
      const paperTile = container.querySelector('.attachment-tile.paper-tile') as HTMLElement;
      expect(paperTile).toHaveTextContent('October 2020');
    } finally {
      mockInitialInput = '';
      mockPendingModelAnswerPaper = null;
      mockIsModelAnswerMode = false;
      mockIsMarkingSchemeMode = false;
    }
  });

  test('shows mode pill, concise placeholder, and hides Attach answers and duplicate rows for question_paper', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-qp-pill',
      overallStatus: 'ready',
      docType: 'question_paper',
      isWarning: false,
      examBoard: 'Pearson Edexcel',
      subject: 'Biology',
      paperCode: 'WBI11/01',
      examSeries: 'January 2020',
      markSchemeSource: 'db_official',
      hasMarkScheme: true,
      bannerTitle: 'Pearson Edexcel · WBI11/01 · January 2020 · Official mark scheme found',
      suggestions: [
        { id: 'qp-model-answer', label: 'Generate model answers for this paper', action: 'generate_model_answer' },
        { id: 'qp-explain-ms', label: 'Explain the official marking scheme', action: 'explain_marking_scheme' },
        { id: 'attach-answers', label: 'Attach my handwritten answers to mark', action: 'attach_file' },
      ],
      perFileRoles: [
        { fileName: 'WBI11_01_que.pdf', role: 'question_paper', pageCount: 16, sampledPages: [0] },
      ],
    });

    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const pdf = createMockFile('WBI11_01_que.pdf', 'application/pdf', 4096);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [pdf] } });
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Model answers');
    });
    expect(container.querySelector('textarea')).toHaveAttribute('placeholder', 'Add a note (e.g. Q1–Q3)');
    expect(screen.queryByRole('button', { name: /Attach answers/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Strict$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Attempted only$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Generate model answers for this paper/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Explain the official marking scheme/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Attach my handwritten answers to mark/i })).not.toBeInTheDocument();
  });

  test('hides Explain mark scheme option in pill menu when no mark scheme is available', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-qp-no-ms',
      overallStatus: 'ready',
      docType: 'question_paper',
      isWarning: false,
      markSchemeSource: 'none',
      hasMarkScheme: false,
      bannerTitle: 'Question paper detected',
      suggestions: [],
      perFileRoles: [
        { fileName: 'blank_qp.pdf', role: 'question_paper', pageCount: 8, sampledPages: [0] },
      ],
    });

    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const pdf = createMockFile('blank_qp.pdf', 'application/pdf', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [pdf] } });
    });

    const pill = await screen.findByRole('button', { name: 'Action' });
    fireEvent.click(pill);

    expect(screen.getByRole('menuitem', { name: /Model answers/i })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Explain mark scheme/i })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Mark paper/i })).toBeInTheDocument();
  });

  test('routes send to model answers, explain mark scheme, and student marking from mode pill', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    const qpResult = {
      preInspectToken: 'tok-qp-route',
      overallStatus: 'ready',
      docType: 'question_paper',
      isWarning: false,
      examBoard: 'Pearson Edexcel',
      subject: 'Biology',
      paperCode: 'WBI11/01',
      examSeries: 'January 2020',
      markSchemeSource: 'db_official',
      hasMarkScheme: true,
      matchedPaper: {
        board: 'Pearson Edexcel',
        subject: 'Biology',
        paperCode: 'WBI11/01',
        examSeries: 'January 2020',
        displayLabel: 'Pearson Edexcel · WBI11/01 · January 2020',
      },
      bannerTitle: 'WBI11/01 · Official mark scheme found',
      suggestions: [],
      perFileRoles: [
        { fileName: 'WBI11_01_que.pdf', role: 'question_paper', pageCount: 16, sampledPages: [0] },
      ],
    };

    mockOnGenerateModelAnswer.mockResolvedValue(true);
    mockOnExplainMarkingScheme.mockResolvedValue(true);

    try {
      // 1. Empty input in default Model answers mode
      preInspectUploadedFiles.mockResolvedValueOnce(qpResult);
      const { container, props } = renderInput();
      const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
      const pdf = createMockFile('WBI11_01_que.pdf', 'application/pdf', 4096);

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Model answers');
      });
      expect(screen.getByTestId('send-button')).not.toBeDisabled();

      await act(async () => {
        fireEvent.click(screen.getByTestId('send-button'));
      });
      await waitFor(() => {
        expect(mockOnGenerateModelAnswer).toHaveBeenCalledTimes(1);
      });
      expect(mockOnGenerateModelAnswer.mock.calls[0][2]).toEqual([pdf]);
      expect(mockOnGenerateModelAnswer.mock.calls[0][3]).toEqual({ preInspectToken: 'tok-qp-route' });
      expect(props.onAnalyzeImage).not.toHaveBeenCalled();
      expect(props.onAnalyzeMultiImage).not.toHaveBeenCalled();

      // 2. Explain mark scheme with typed instructions
      mockOnGenerateModelAnswer.mockClear();
      preInspectUploadedFiles.mockResolvedValueOnce(qpResult);
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Model answers');
      });
      fireEvent.click(screen.getByRole('button', { name: 'Action' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Explain mark scheme/i }));
      expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Explain mark scheme');

      const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'Only Q1–Q3' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('send-button'));
      });
      await waitFor(() => {
        expect(mockOnExplainMarkingScheme).toHaveBeenCalledTimes(1);
      });
      expect(mockOnExplainMarkingScheme.mock.calls[0][2]).toEqual([pdf]);
      expect(mockOnExplainMarkingScheme.mock.calls[0][3]).toEqual({
        preInspectToken: 'tok-qp-route',
        instructions: 'Only Q1–Q3',
      });

      // 3. Mark paper escape hatch
      mockOnGenerateModelAnswer.mockClear();
      mockOnExplainMarkingScheme.mockClear();
      preInspectUploadedFiles.mockResolvedValueOnce(qpResult);
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Model answers');
      });
      fireEvent.click(screen.getByRole('button', { name: 'Action' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Mark paper/i }));
      expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Mark paper');
      expect(container.querySelector('textarea')).toHaveAttribute('placeholder', 'Add a marking note');
      expect(screen.getByRole('button', { name: 'Strict' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Attempted only' })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('send-button'));
      });
      await waitFor(() => {
        expect(props.onAnalyzeMultiImage).toHaveBeenCalledTimes(1);
      });
      expect(props.onAnalyzeMultiImage).toHaveBeenCalledWith([pdf], '');
      expect(mockOnGenerateModelAnswer).not.toHaveBeenCalled();
      expect(mockOnExplainMarkingScheme).not.toHaveBeenCalled();
    } finally {
      mockOnGenerateModelAnswer.mockReset();
      mockOnExplainMarkingScheme.mockReset();
    }
  });

  test('shows concise placeholders and inline chips for student_work with and without mark scheme', async () => {
    const { preInspectUploadedFiles } = require('../../services/preInspectService');
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-sw-official',
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      markSchemeSource: 'db_official',
      hasMarkScheme: true,
      bannerTitle: 'CIE · 9701/22 · Official mark scheme found · Ready to mark',
      suggestions: [],
      perFileRoles: [{ fileName: 'scan_01.jpg', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
    });

    const { container } = renderInput();
    const fileInput = container.querySelector('#unified-file-input') as HTMLInputElement;
    const file1 = createMockFile('scan_01.jpg', 'image/jpeg', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file1] } });
    });

    await waitFor(() => {
      expect(container.querySelector('textarea')).toHaveAttribute('placeholder', 'Add a marking note');
    });
    expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Mark paper');
    expect(screen.getByRole('button', { name: 'Strict' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attempted only' })).toBeInTheDocument();

    // Switching pill to Model answers updates placeholder and hides marking chips
    fireEvent.click(screen.getByRole('button', { name: 'Action' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Model answers/i }));
    expect(screen.getByRole('button', { name: 'Action' })).toHaveTextContent('Model answers');
    expect(container.querySelector('textarea')).toHaveAttribute('placeholder', 'Add a note (e.g. Q1–Q3)');
    expect(screen.queryByRole('button', { name: 'Strict' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Attempted only' })).not.toBeInTheDocument();

    // Switch to student_work without mark scheme
    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-sw-none',
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      markSchemeSource: 'none',
      hasMarkScheme: false,
      bannerTitle: 'Mathematics · Ready to mark',
      suggestions: [],
      perFileRoles: [{ fileName: 'homework.jpg', role: 'student_paper', pageCount: 1, sampledPages: [0] }],
    });

    const file2 = createMockFile('homework.jpg', 'image/jpeg', 2048);
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file2] } });
    });

    await waitFor(() => {
      expect(container.querySelector('textarea')).toHaveAttribute('placeholder', 'Add a note or paste a mark scheme');
    });
    expect(screen.getByRole('button', { name: 'Strict' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attempted only' })).toBeInTheDocument();
  });

  it('sends fileRoles: null on submit when user did not manually edit any role pill (prevents fake student_work override on skipped MS screenshots)', async () => {
    const { preInspectUploadedFiles, setPendingPreInspectContext } = require('../../services/preInspectService');
    setPendingPreInspectContext.mockClear();

    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-mixed-ms',
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      markSchemeSource: 'user_attached',
      hasMarkScheme: true,
      bannerTitle: 'Economics · Using your attached mark scheme · Ready to mark',
      suggestions: [],
      perFileRoles: [
        { fileName: 'IMG_7075_page_4.jpeg', role: 'student_paper', pageCount: 1, sampledPages: [0], inspected: true },
        { fileName: 'IMG_7076_page_5.png', role: 'mark_scheme', pageCount: 1, sampledPages: [0], inspected: true },
        { fileName: 'IMG_7077_page_6.png', role: 'student_paper', pageCount: 1, sampledPages: [], inspected: false },
      ],
    });

    const { container } = renderInput({ mode: 'first-time' });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = createMockFile('IMG_7075_page_4.jpeg', 'image/jpeg', 2048);
    const f2 = createMockFile('IMG_7076_page_5.png', 'image/png', 2048);
    const f3 = createMockFile('IMG_7077_page_6.png', 'image/png', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [f1, f2, f3] } });
    });

    await waitFor(() => {
      expect(screen.getByTestId('send-button')).not.toBeDisabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    const submitCall = setPendingPreInspectContext.mock.calls.find(
      (call: any[]) => call[0] && call[0].preInspectToken === 'tok-mixed-ms' && 'fileRoles' in call[0]
    );
    expect(submitCall).toBeTruthy();
    expect(submitCall[0].fileRoles).toBeNull();
  });

  it('sends ONLY the manually edited file in fileRoles when user clicks one role pill in a multi-file upload', async () => {
    const { preInspectUploadedFiles, setPendingPreInspectContext } = require('../../services/preInspectService');
    setPendingPreInspectContext.mockClear();

    preInspectUploadedFiles.mockResolvedValueOnce({
      preInspectToken: 'tok-manual-one',
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      markSchemeSource: 'user_attached',
      hasMarkScheme: true,
      bannerTitle: 'Economics · Using your attached mark scheme · Ready to mark',
      suggestions: [],
      perFileRoles: [
        { fileName: 'IMG_7075_page_4.jpeg', role: 'student_paper', pageCount: 1, sampledPages: [0], inspected: true },
        { fileName: 'IMG_7076_page_5.png', role: 'mark_scheme', pageCount: 1, sampledPages: [0], inspected: true },
        { fileName: 'IMG_7077_page_6.png', role: 'student_paper', pageCount: 1, sampledPages: [], inspected: false },
      ],
    });

    const { container } = renderInput({ mode: 'first-time' });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = createMockFile('IMG_7075_page_4.jpeg', 'image/jpeg', 2048);
    const f2 = createMockFile('IMG_7076_page_5.png', 'image/png', 2048);
    const f3 = createMockFile('IMG_7077_page_6.png', 'image/png', 2048);

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [f1, f2, f3] } });
    });

    await waitFor(() => {
      expect(screen.getByTestId('send-button')).not.toBeDisabled();
    });

    // Click the role pill ONLY on the 3rd file (IMG_7077_page_6.png: student_work -> mark_scheme)
    const rolePills = Array.from(container.querySelectorAll('.attachment-tile-role-pill')) as HTMLButtonElement[];
    expect(rolePills.length).toBe(3);
    await act(async () => {
      fireEvent.click(rolePills[2]);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    const submitCall = setPendingPreInspectContext.mock.calls.find(
      (call: any[]) => call[0] && call[0].preInspectToken === 'tok-manual-one' && 'fileRoles' in call[0]
    );
    expect(submitCall).toBeTruthy();
    expect(submitCall[0].fileRoles).toEqual({
      '2': 'mark_scheme',
      'img_7077_page_6.png': 'mark_scheme',
    });
    expect(submitCall[0].fileRoles['0']).toBeUndefined();
    expect(submitCall[0].fileRoles['1']).toBeUndefined();
  });
});
