/**
 * Core type definitions for the Mark Homework System
 */

// Image processing types
export interface ImageDimensions {
  width: number;
  height: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  confidence?: number;
}

export interface ProcessedImageResult {
  ocrText: string;
  boundingBoxes: BoundingBox[];
  confidence: number;
  imageDimensions: ImageDimensions;
  isQuestion?: boolean;
}

// Mathpix OCR types
export interface MathpixResult {
  text: string;
  data: Array<{
    type: string;
    value: string;
    confidence: number;
    bbox: [number, number, number, number];
  }>;
  word_data?: Array<{
    text: string;
    confidence: number;
    cnt: number[][];
  }>;
  confidence: number;
  width: number;
  height: number;
}

export interface ProcessedMathpixResult {
  text: string;
  boundingBoxes: BoundingBox[];
  confidence: number;
  dimensions: ImageDimensions;
}

// Google Cloud Vision types
export interface ProcessedVisionResult {
  text: string;
  boundingBoxes: BoundingBox[];
  confidence: number;
  dimensions: ImageDimensions;
  symbols: Array<{
    text: string;
    boundingBox: BoundingBox;
    confidence: number;
  }>;
  rawResponse?: any; // Raw Google Vision API response for math detection
}

// MyScript OCR types
export interface MyScriptResult {
  result: {
    parts: Array<{
      type: string;
      latex?: string;
      symbols?: Array<{
        label: string;
        boundingBox: {
          x: number;
          y: number;
          width: number;
          height: number;
        };
      }>;
    }>;
  };
}

export interface ProcessedMyScriptResult {
  text: string;
  boundingBoxes: BoundingBox[];
  confidence: number;
  dimensions: ImageDimensions;
}

// Image annotation types
export interface ImageAnnotation {
  position: {
    x: number;
    y: number;
  };
  comment: string;
  hasComment: boolean;
  boundingBox?: BoundingBox;
}

export interface ImageAnnotationResult {
  originalImage: string;
  annotatedImage: string;
  annotations: ImageAnnotation[];
  svgOverlay: string;
}

// AI model types
export type ModelType = 'fast' | 'thinking' | 'pro' | 'lite' | 'gemini-helium' | 'gemini-4-hydrogen' | 'gemini-4-carbon' | 'gemini-4-neon' | 'gemini-3.8-flash' | 'gemini-4-argon' | 'gemini-3.5-flash-lite' | 'gemini-3.7-flash' | 'gemini-3.1-flash-lite' | 'gemini-3-flash-preview' | 'gemini-3.5-flash' | 'gemini-2.5-flash-lite' | 'gemini-2.5-flash' | 'gemini-2.5-pro' | 'openai-gpt-4o' | 'openai-gpt-4o-mini' | 'auto';

export interface AIModelConfig {
  name: string;
  apiEndpoint: string;
  maxTokens: number;
  label?: string;
  description?: string;
  model?: string;
  maxCompletionTokens?: number;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  cachedInputPricePer1M?: number;
}

export interface AIModelResponse {
  content: string;
  model: ModelType;
  confidence?: number;
  processingTime?: number;
}

// Annotation and Marking Types
export interface Annotation {
  action: 'circle' | 'write' | 'tick' | 'cross' | 'underline' | 'comment' | 'not_attempted';
  bbox: [number, number, number, number]; // [x, y, width, height]
  text?: string; // Text content for all annotation types
  reasoning?: string; // Optional explanation/rationale
  ocr_match_status?: 'MATCHED' | 'FALLBACK' | 'UNMATCHED' | 'VISUAL'; // Status of OCR matching
  studentText?: string; // Student work text selected by AI
  student_text?: string; // Student work text selected by AI (snake_case)
  classificationText?: string; // Text from classification
  classification_text?: string; // Text from classification (snake_case)
  subQuestion?: string; // Sub-question identifier (e.g., "a", "b", "i")
  visual_position?: { x: number; y: number; width: number; height: number }; // AI-estimated position for visual elements
  lineId?: string; // Unified identifier
  line_id?: string; // Unified identifier (AI compat)
  linked_ocr_id?: string; // Explicit Mathpix Block ID verified by AI
  pageIndex?: number; // Page index for multi-page annotations
  visualObservation?: string; // AI's description of the visual content
  unit?: 'pixels' | 'percentage'; // Explicit unit for coordinate scaling
  snappedBbox?: number[]; // [NEW] Definitive Single Source of Truth
  isUnattempted?: boolean; // Neutral UX flag for unattempted questions/sub-questions
  scoreBadgeText?: string; // Optional per-sub-question score badge (e.g. "0/2") for unattempted parts
  _path3Recovered?: boolean; // Set when PATH 3 recovered right-edge coordinates for UNMATCHED line
}

export interface MarkingInstructions {
  step_by_step_evaluation?: string[]; // Chain-of-thought mathematical reasoning scratchpad
  annotations: Annotation[];
  studentScore?: {
    totalMarks: number;
    awardedMarks: number;
    scoreText: string;
  };
  overallPerformanceSummary?: string; // AI-generated performance summary
  usage?: {
    llmTokens: number;
    llmInputTokens: number;
    llmOutputTokens: number;
  };
  visualObservation?: string; // AI's description of the visual content
  globalOffsetX?: number; // Physical page offset found via landmarks
  globalOffsetY?: number; // Physical page offset found via landmarks
  promptQuestionText?: string; // The exact text sent to the AI for the question
  promptMarkingScheme?: string; // The exact marking scheme text sent to the AI
}

export interface ImageClassification {
  category: "questionOnly" | "questionAnswer" | "metadata" | "frontPage" | "markScheme";
  reasoning: string;
  apiUsed: string;
  extractedQuestionText?: string; // Legacy support
  questions?: Array<{
    text: string;
    confidence: number;
  }>;
  usageTokens?: number;
  llmInputTokens?: number;
  llmOutputTokens?: number;
}

// Centralized DetectedQuestion interface - single source of truth
export interface DetectedQuestion {
  // Core flags
  found: boolean;
  multipleExamPapers: boolean;
  multipleQuestions: boolean;

  // Aggregated totals (convenience fields)
  totalMarks: number; // Sum of all examPapers[].totalMarks

  // Main data structure - grouped by exam paper
  examPapers: Array<{
    // Exam paper identification
    examBoard: string;
    examCode: string;
    examSeries: string;
    tier: string;
    subject: string;
    line_id?: string;
    student_text?: string;
    paperTitle: string; // e.g., "Pearson Edexcel Mathematics 1MA1/2F (June 2022)"

    // Aggregated data for this exam paper
    totalMarks: number; // Sum of all questions in this exam paper

    // Questions belonging to this specific exam paper
    questions: Array<{
      questionNumber: string; // e.g., "21" (just the number, not unique key)
      questionText: string;
      extractedQuestionText?: string;
      databaseQuestionText?: string;
      marks: number; // Marks for this individual question
      sourceImageIndex?: number; // Which image this question came from

      // Marking scheme for this specific question
      markingScheme: string | Array<{
        mark: string; // e.g., "M1", "A1", "P1"
        answer: string;
        comments?: string;
      }>;
    }>;
  }>;

  // Root-level questions (populated in Question Mode, including when examPapers is empty)
  questions?: Array<{
    questionNumber: string;
    questionText: string;
    extractedQuestionText?: string;
    databaseQuestionText?: string;
    marks: number;
    sourceImageIndex?: number;
    markingScheme?: any;
  }>;
}

export interface QuestionDetectionResult {
  found: boolean;
  questionText?: string;
  message?: string;
  markingScheme?: string;
  match?: {
    board: string;
    qualification: string;
    paperCode: string;
    year: string;
    tier?: string;
    questionNumber?: string;
    subQuestionNumber?: string;
    marks?: number;
    confidence?: number;
  };
}

// Unified Message types (matches frontend)
export interface UnifiedMessage {
  id?: string; // Frontend ID (optional in backend)
  messageId: string; // Backend primary key
  sessionId?: string;
  userId?: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string; // ISO string format
  type?: 'chat' | 'marking_original' | 'marking_annotated' | 'question_original' | 'question_response' | 'follow_up' | 'analysis';

  // Image data (imageLink only - Firebase Storage URLs)
  imageLink?: string;
  imageData?: string; // For unauthenticated users
  imageDataArray?: Array<{
    url: string;
    originalFileName: string;
    fileSize: number;
    pageIndex?: number;
  }>; // For multi-image cases - new structured format
  pdfContexts?: Array<{
    url: string;
    originalFileName: string;
    fileSize: number;
    pageIndex?: number;
  }>; // For PDF uploads - simplified to match imageDataArray structure

  // Display options
  isImageContext?: boolean;
  isProcessing?: boolean;


  // Student score for marking messages
  studentScore?: {
    totalMarks: number;
    awardedMarks: number;
    scoreText: string;
  };

  // Message-specific processing stats
  processingStats?: {
    processingTimeMs?: number;
    confidence?: number;
    annotations?: number;
    imageSize?: number;
    ocrMethod?: string;
    classificationResult?: any;
    modelUsed?: string;				// Real model version (e.g., "gemini-2.5-flash")
    apiUsed?: string;              // API service used (e.g., "Google Gemini API")
    llmTokens?: number;
    llmInputTokens?: number;
    llmOutputTokens?: number;
    mathpixCalls?: number;
  };

  // Progress data for chat history (simplified)
  progressData?: {
    currentStepDescription: string;
    allSteps: string[];
    currentStepIndex: number;
    isComplete: boolean;
  };

  // Suggested follow-up questions
  suggestedFollowUps?: Array<{ text: string; mode: string }> | string[];

  // Exam information for frontend display
  detectedQuestion?: DetectedQuestion;

  // Context for follow-up chat (Stored Once principle)
  markingContext?: MarkingContext;

  // Question context for message grouping and focused AI responses
  contextQuestionId?: string;

  // Extracted Pre-Inspect / Geometry metadata persisted on aborted or early-exit uploads
  uploadedFileInspection?: UploadedFileInspectionSummary;
  detectedSubjectName?: string;
  paperCodeHint?: string;
  requiresStudentPaper?: boolean;

  // AI-generated performance summary (for marking messages)
  performanceSummary?: string;

  // Individual question responses with annotations
  questionResponses?: any[];

  // Firestore metadata
  createdAt?: string;
  updatedAt?: string;
}

export type UploadedFileInspectionRole =
  | 'mark_scheme'
  | 'question_paper'
  | 'student_work'
  | 'cover_page'
  | 'reference_insert'
  | 'non_academic'
  | 'unreadable';

export interface UploadedFileInspectionItem {
  fileName?: string;
  pageNumber?: number;
  role: UploadedFileInspectionRole;
  examBoard?: string;
  subject?: string;
  paperCode?: string;
  examSeries?: string;
  hasHandwriting?: boolean;
  hasPrintedQuestions?: boolean;
  evidenceText?: string;
  visualObservations?: string;
}

export interface UploadedFileInspectionSummary {
  examBoard?: string;
  subject?: string;
  paperCode?: string;
  examSeries?: string;
  hasMarkScheme: boolean;
  items: UploadedFileInspectionItem[];
}

// Context Types for Chat
export interface MarkingContext {
  sessionType: 'Marking' | 'Question' | 'Mixed';
  detectedSubject?: string;
  totalQuestionsMarked: number;
  overallScore: {
    awarded: number;
    total: number;
    percentage: number;
    scoreText: string;
  };
  examInfo?: {
    examBoard: string;
    subject: string;
    examCode: string;
    examSeries: string;
    tier: string;
    totalMarks: number;
  };
  grade?: {
    achieved: string | null;
    predicted?: string | null;
    boundaryType: 'Paper-Specific' | 'Overall-Total' | null;
    boundaries: { [grade: string]: number };
  };
  questionResults: MarkingContextQuestionResult[];
  followUpHistory?: FollowUpHistoryEntry[];
  initialUserInstruction?: string;
  userInstructionProfile?: {
    strictness?: 'strict' | 'standard' | 'lenient';
    focusAreas?: string[];
    responseLanguage?: string;
    detailLevel?: 'concise' | 'detailed' | 'step_by_step' | 'hints_only';
    ignoreTeacherMarkings?: boolean;
    customRubricText?: string;
    sanitizedRawInstruction?: string;
    scope?: { type: string; label: string } | null;
  };
  markingSource?: {
    type: 'official' | 'user_uploaded' | 'modified' | 'general';
    label?: string;
    fileName?: string;
    uncoveredQuestions?: string[];
  };
}

// Clean nested structure for question results
export interface Mark {
  code: string;              // "M0", "M1", "A0", "C1", "P1", etc.
  icon: string;              // "tick", "cross"
  reasoning: string;         // Why this mark was given
  lineId?: string;           // For reference: line_id
  unifiedLineId?: string;    // For reference: unified_line_id
  work?: string;             // Student work text for this specific mark
}

export interface QuestionPart {
  part: string;              // "", "a", "b", "ai", "aii", "bi", etc. Empty = main question
  marks: Mark[];             // Marks earned for this specific part
}

export interface MarkingContextQuestionResult {
  number: string;            // "1", "3", "8", "21"
  text: string;              // Full question text
  extractedQuestionText?: string; // Actual OCR/classification text from student's uploaded image
  databaseQuestionText?: string;  // Matched database question text (if DB match occurred)
  scheme: string;            // Marking scheme text
  totalMarks: number;        // Max marks available
  earnedMarks: number;       // Marks student got
  hasScheme: boolean;        // Whether marking scheme was found
  pageIndex?: number;        // Page index for navigation
  parts: QuestionPart[];     // Nested parts (main + sub-questions)
  rubricEvaluation?: any;    // Level-of-Response rubric evaluation & 3-part coaching block
  excludedSubQuestions?: Array<{ subQuestion: string; reason?: string; maxMarks?: number }>; // Scoped-mode unattempted/excluded parts not counted in denominator
}


export interface FollowUpHistoryEntry {
  timestamp: string;
  userMessage: string;
  aiResponse: string; // Truncated
  wasImageBased: boolean;
}

// Unified Session types
export interface UnifiedSession {
  id: string;
  title: string;
  messages: UnifiedMessage[];
  userId: string;
  messageType: 'Marking' | 'Question' | 'Chat' | 'Mixed';

  // Session timestamps
  createdAt: string;    // When session was created
  updatedAt: string;    // When session was last modified

  // User preferences
  favorite?: boolean;
  pinned?: boolean;
  rating?: number;

  // Session-specific flags
  isPastPaper?: boolean;

  // Aggregated stats across ALL messages
  sessionStats?: {
    totalProcessingTimeMs?: number;
    totalLlmTokens?: number;
    totalLlmInputTokens?: number;
    totalLlmOutputTokens?: number;
    totalMathpixCalls?: number;
    totalMessages: number;
    totalTokens?: number;   // sum of totalLlmTokens + totalMathpixCalls

    // Additional fields for Task Details dropdown
    imageSize?: number;           // For "Image Size" display
    averageConfidence?: number;   // For "Confidence" display  
    totalAnnotations?: number;    // For "Annotations" display
    lastApiUsed?: string;         // For consistency
    lastModelUsed?: string;       // For consistency

    // Cost calculation (in USD)
    totalCost?: number;           // Total cost for the session
    costBreakdown?: {
      llmCost: number;           // LLM API cost
      mathpixCost: number;       // Mathpix API cost
    };
  };

  // Exam-level question detection (matches UnifiedMessage.detectedQuestion)
  detectedQuestion?: DetectedQuestion;

  // Optimized previews for list views
  lastMessagePreview?: {
    content: string;
    role: string;
    timestamp: string;
  };
  imagesPreview?: Array<{
    src: string;
    role: string;
  }>;
  lastMessage?: {
    content: string;
    role: string;
    timestamp: string;
  };
}


// Subject Marking Result types
export interface SubjectMarkingResult {
  // Identity
  userId: string;
  subject: string; // "Mathematics", "Physics"

  // All marking results for this subject (across all sessions, exam series, qualifications)
  markingResults: Array<{
    // Session reference
    sessionId: string;
    timestamp: string; // ISO date

    // Exam metadata
    examMetadata: {
      examBoard: string;        // "Pearson Edexcel"
      examCode: string;          // "1MA1/1H"
      examSeries: string;        // "June 2024", "November 2024"
      qualification: string;     // "GCSE", "A-Level"
      tier?: string;             // "Higher", "Foundation"
    };

    // Marking results
    questionResults: Array<{
      questionNumber: string;    // "1", "2a", "3b", "12i"
      score: {
        awardedMarks: number;
        totalMarks: number;
      };
    }>;

    // Overall score for this session
    overallScore: {
      awardedMarks: number;
      totalMarks: number;
    };

    // Grade information
    grade?: string;               // "9", "8", "A*"
    gradeBoundaries?: {
      boundaries: { [grade: string]: number };
      boundaryType: 'Paper-Specific' | 'Overall-Total';
    };

    // AI model used
    modelUsed: string;            // "gemini-2.5-flash", "gpt-5-mini"
  }>;

  // Aggregated statistics (calculated from all markingResults)
  statistics: {
    totalSessions: number;
    totalQuestions: number;
    averageScore: {
      awardedMarks: number;
      totalMarks: number;
      percentage: number;
    };
    highestGrade?: string;         // Highest grade achieved
    averageGrade?: string;         // Most common grade
    examSeries: string[];         // All unique exam series
    qualifications: string[];     // All unique qualifications
    examBoards: string[];         // All unique exam boards
  };

  // AI-generated analysis reports (stored per filter combination)
  // Structure: analysis[qualification][examBoard][paperCodeSetKey] = { ...analysis }
  // Example: analysis["GCSE"]["AQA"]["1H_2H_3H"] = { performance: {...}, strengths: [...], ... }
  // Legacy: If analysis.performance exists, it's the old structure (one analysis per subject)
  analysis?: {
    [key: string]: any;
  };

  // Metadata
  updatedAt: string;              // ISO date (updated when new marking result added)
  createdAt: string;              // ISO date (first marking result for this subject)
}

// Subscription types
export interface UserSubscription {
  id: string;
  userId: string;
  email: string;
  planId: string;
  billingCycle: string;
  amount: number;
  currency: string;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  status: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  createdAt: Date;
  updatedAt: Date;

  // Schedule tracking fields
  scheduledPlanId?: string;      // Plan scheduled for next period
  scheduleId?: string;            // Stripe schedule ID  
  scheduleEffectiveDate?: number; // When change takes effect (timestamp)
  previousPlanId?: string;        // Previous plan (for history)
  planChangedAt?: number;         // When plan was changed (timestamp)
}

export interface CreateSubscriptionData {
  userId: string;
  email: string;
  planId: string;
  billingCycle: string;
  amount: number;
  currency: string;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  status: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
}


// API request/response types
export interface MarkHomeworkRequest {
  imageData: string;
  model: ModelType;
  additionalInstructions?: string;
}

export interface MarkHomeworkResponse {
  success: boolean;
  category?: "questionOnly" | "questionAnswer" | "metadata" | "frontPage";
  result?: ProcessedImageResult;
  annotatedImage?: string | null;
  instructions?: MarkingInstructions;
  message?: string;
  suggestedFollowUps?: Array<{ text: string; mode: string }> | string[];
  apiUsed?: string;
  ocrMethod?: string;
  classification?: ImageClassification;
  questionDetection?: QuestionDetectionResult;
  sessionId?: string;
  sessionTitle?: string;
  isPastPaper?: boolean;
  studentScore?: {
    totalMarks: number;
    awardedMarks: number;
    scoreText: string;
  };
  processingStats?: {
    processingTimeMs?: number;
    confidence?: number;
    annotations?: number;
    imageSize?: number;
    modelUsed?: string;
    apiUsed?: string;
    llmTokens?: number;
    mathpixCalls?: number;
    ocrMethod?: string;
    classificationResult?: any;
  };
}

export interface ChatRequest {
  message: string;
  model: ModelType;
  imageData?: string;
  sessionId?: string;
  contextQuestionId?: string;
}

export interface ChatResponse {
  success: boolean;
  message?: any;
  error?: string;
}

// Error types
export class ImageProcessingError extends Error {
  public readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'ImageProcessingError';
    this.code = code;
  }
}

export class OCRServiceError extends Error {
  public readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'OCRServiceError';
    this.code = code;
  }
}

export class AIServiceError extends Error {
  public readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'AIServiceError';
    this.code = code;
  }
}

// Utility types
export type Result<T, E = Error> =
  | { success: true; data: T }
  | { success: false; error: E };

export interface ProcessingOptions {
  enablePreprocessing?: boolean;
  maxImageSize?: number;
  compressionQuality?: number;
  enableAnnotations?: boolean;
}

// MathBlock type (migrated from MathDetectionService)
export interface MathBlock {
  googleVisionText: string;
  mathpixLatex?: string;
  confidence: number;              // Google Vision confidence (NEVER modified)
  mathpixConfidence?: number;      // NEW: Mathpix confidence (only set after Mathpix)
  mathpixConfidenceRate?: number;  // Mathpix per-line confidence_rate (0-1)
  mathLikenessScore: number;
  coordinates: { x: number; y: number; width: number; height: number };
  suspicious?: boolean;
  lines?: any[];                   // NEW: Sub-line data from Mathpix
  sourceType?: string;             // NEW: Source type (e.g., 'hybrid')
  ocrSource?: string;              // NEW: OCR source (primary/fallback)
  hasLineData?: boolean;           // NEW: Line-level data flag
  isHandwritten?: boolean;         // NEW: Authentic Mathpix handwriting flag
  // Legacy support for globalBlockId and id used in MarkingExecutor
  globalBlockId?: string;
  id?: string;
  pageIndex?: number;
  text?: string;        // Compatibility alias for googleVisionText/mathpixLatex
  bbox?: [number, number, number, number]; // Compatibility for stepsDataForMapping
  cleanedText?: string;
  unified_line_id?: string;
  box_2d?: [number, number, number, number]; // Normalized coordinates [ymin, xmin, ymax, xmax] (0-1000)
  isPrinted?: boolean; // Flag if block is typed/printed
}

// Marking Task type (migrated from MarkingExecutor)
export interface MarkingTask {
  questionNumber: number | string;
  mathBlocks: MathBlock[]; // Raw OCR blocks for this question
  markingScheme: any;
  sourcePages: number[];
  isSeparateAnswerSheet?: boolean; // Separate handwritten answer sheet without physical printed stem on page
  classificationStudentWork?: string | null; // Raw classification student work (may include [DRAWING])
  formattedOcrText?: string; // Formatted OCR text for context
  questionText?: string; // Detected question text
  databaseQuestionText?: string; // Text from database match
  nextQuestionText?: string; // [SEMANTIC-STOP] Lookahead text for zone termination
  classificationBlocks?: Array<{  // Original classification blocks with position data (for Q18-style accumulated questions)
    text: string;
    pageIndex: number;
    studentWorkPosition?: { x: number; y: number; width: number; height: number }; // Percentage position
    subQuestions?: any[]; // Allow access to sub-questions for page lookup
    hasStudentDrawing?: boolean; // Propagate drawing flag
    studentWorkLines?: any[]; // Allow access to lines
  }>;
  allClassificationBlocks?: Array<{ // [GLOBAL CONTEXT] Every landmark on the involved pages
    id: string;
    text: string;
    box: any;
    pageIndex: number;
    part: string;
    questionNumber?: string | number;
  }>;
  pageDimensions?: Map<number, { width: number; height: number }>; // Map of pageIndex -> dimensions for accurate bbox estimation
  pageContext?: any[]; // [GLOBAL CONTEXT] Siblings/Neighbors on the same page for layout calculation
  questionsOnPage?: Map<number, string[]>; // Map of pageIndex -> sorted unique question numbers on that page
  imageData?: string; // Base64 image data for edge cases where Drawing Classification failed (will trigger vision API)
  images?: string[]; // Array of base64 images for multi-page questions
  // Sub-question metadata for grouped sub-questions
  subQuestionMetadata?: {
    hasSubQuestions: boolean;
    subQuestions: Array<{
      part: string;        // "a", "b", "i", "ii", etc.
      text?: string;       // Sub-question text (optional)
    }>;
    subQuestionNumbers?: string[];  // ["22a", "22b"] for reference
  };
  subQuestionPageMap?: Record<string, number[]>; // NEW: Explicit mapping of sub-question part -> pageIndex(es)
  pageMap?: Record<number, number>; // [ID-LIE FIX]: Maps Absolute Page Index -> Relative Index (0, 1, 2)
  allowedPageUnion?: number[]; // NEW: Union of all pages for the main question (for fallback routing)
  semanticZones?: Record<string, any[]>; // NEW: Pre-calculated zones for all questions in the document
  metaPageIndices?: number[]; // NEW: Indices of pages that are metadata/frontPage
  // Legacy fields (kept for backward compatibility, but not used in enhanced marking)
  aiSegmentationResults?: Array<{ content: string; source?: string; blockId?: string; studentWorkLines?: any[] }>;
  blockToClassificationMap?: Map<string, { classificationLine: string; similarity: number; questionNumber?: string; subQuestionPart?: string }>;
}

// Enriched Annotation type (migrated from MarkingExecutor)
export interface EnrichedAnnotation extends Annotation {
  bbox: [number, number, number, number];
  pageIndex: number;
  line_id?: string; // Optional, for tracking which step this annotation maps to
  aiPosition?: { x: number; y: number; width: number; height: number }; // AI-estimated position for verification
  hasLineData?: boolean; // Flag indicating if annotation uses actual line data (OCR) or fallback
  isDrawing?: boolean; // Flag indicating if the annotation is for a drawing
  ocr_match_status?: 'MATCHED' | 'UNMATCHED' | 'VISUAL' | 'FALLBACK';
  visualObservation?: string; // AI's description of the visual content
  visualPosition?: { x: number; y: number; width: number; height: number }; // Explicit visual position for drawings
  unit?: 'pixels' | 'percentage'; // Explicit unit for coordinate scaling
  student_text?: string;
  classification_text?: string;
  snappedBbox?: number[]; // [NEW] Definitive Single Source of Truth
}
