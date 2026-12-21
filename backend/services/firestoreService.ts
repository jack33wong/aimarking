/**
 * Firestore Service for Mark Homework System
 * Handles real database storage and retrieval of marking results
 */

import admin from 'firebase-admin';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { getFirestore, getFirebaseAuth } from '../config/firebase.js';
import { createUserMessage, createAIMessage, createChatProgressData, createMarkingProgressData } from '../utils/messageUtils.js';
import { costToCredits } from '../config/credit.config.js';

// Firebase service account key filename
const SERVICE_ACCOUNT_FILE = 'intellimark-6649e-firebase-adminsdk-fbsvc-584c7c6d85.json';

// Helper function to sanitize data for Firestore (remove undefined values)
function sanitizeForFirestore(obj: any): any {
  if (obj === null || obj === undefined) {
    return null;
  }

  // Globally strip base64 strings (images or PDFs) to prevent 1MB limit crashes
  if (typeof obj === 'string' && (obj.startsWith('data:image') || obj.startsWith('data:application'))) {
    return null;
  }

  if (Array.isArray(obj)) {
    return obj.map(sanitizeForFirestore).filter(item => item !== undefined && item !== null);
  }
  
  if (typeof obj === 'object') {
    const sanitized: any = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined) {
        // Explicitly omit the top-level imageData property if it contains base64
        if (key === 'imageData' && typeof value === 'string' && value.startsWith('data:image')) {
            continue;
        }
        
        const cleanedValue = sanitizeForFirestore(value);
        if (cleanedValue !== null) {
          sanitized[key] = cleanedValue;
        } else if (key === 'url') {
          // If a URL was stripped because it was base64, keep the key as null for frontend consistency
          sanitized[key] = null;
        }
      }
    }
    return sanitized;
  }
  return obj;
}

const FIRESTORE_SAFE_BYTE_LIMIT = 850000; // Leave headroom for Firestore protobuf overhead (1 MiB = 1,048,576 bytes)
const LAST_MESSAGE_PREVIEW_MAX_CHARS = 500;

/**
 * Compact `detectedQuestion` for top-level session metadata so full question texts,
 * marking schemes, and nested `detection` objects are not duplicated outside `unifiedMessages`.
 */
export function buildCompactDetectedQuestion(dq: any): any {
  if (!dq || typeof dq !== 'object') return dq;
  const compactQuestionItem = (q: any) => ({
    questionNumber: q?.questionNumber,
    marks: q?.marks,
    totalMarks: q?.totalMarks,
    awardedMarks: q?.awardedMarks,
    pageIndex: q?.pageIndex,
    sourceImageIndex: q?.sourceImageIndex,
    ...(q?.detection !== undefined ? { detection: { found: Boolean(q.detection?.found) } } : {})
  });
  return {
    ...dq,
    ...(Array.isArray(dq.examPapers)
      ? {
          examPapers: dq.examPapers.map((ep: any) => ({
            ...ep,
            ...(Array.isArray(ep?.questions)
              ? { questions: ep.questions.map(compactQuestionItem) }
              : {})
          }))
        }
      : {}),
    ...(Array.isArray(dq.questions)
      ? { questions: dq.questions.map(compactQuestionItem) }
      : {})
  };
}

/**
 * Build a compact `lastMessagePreview` object (never duplicate a multi-KB full HTML response).
 */
export function buildLastMessagePreview(msg: any): { content: any; role: any; timestamp: string } {
  const rawContent = msg?.content;
  const previewContent =
    typeof rawContent === 'string' && rawContent.length > LAST_MESSAGE_PREVIEW_MAX_CHARS
      ? `${rawContent.slice(0, LAST_MESSAGE_PREVIEW_MAX_CHARS)}...`
      : rawContent;
  return {
    content: previewContent,
    role: msg?.role,
    timestamp: msg?.timestamp || msg?.createdAt || new Date().toISOString()
  };
}

/**
 * Trim oversized Firestore session payloads (>850 KB) in-place and collect offloaded heavy fields.
 * Handles both `createUnifiedSessionWithMessages` (full sessionDoc) and `addMessageToUnifiedSession`
 * (updateData evaluated against the existing document size).
 */
export function trimFirestoreSessionPayload(
  payload: any,
  existingBaseBytes: number = 0
): { byteSize: number; heavyData: Record<string, any>; strippedCount: number } {
  const measureBytes = () => existingBaseBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8');
  let byteSize = measureBytes();
  const heavyData: Record<string, any> = {};
  let strippedCount = 0;

  if (byteSize <= FIRESTORE_SAFE_BYTE_LIMIT) {
    return { byteSize, heavyData, strippedCount };
  }

  console.warn(`⚠️ Payload is ${byteSize} bytes! Offloading heavy fields to avoid Firestore crash.`);

  // Pass 1: Strip heavy OCR arrays from nested messages
  if (Array.isArray(payload.unifiedMessages)) {
    payload.unifiedMessages.forEach((msg: any, idx: number) => {
      if (msg.rawOcrBlocks || msg.stepsDataForMapping || msg.taggedOcrBlocks || msg.studentWork) {
        heavyData[`msg_${idx}`] = {
          rawOcrBlocks: msg.rawOcrBlocks,
          stepsDataForMapping: msg.stepsDataForMapping,
          taggedOcrBlocks: msg.taggedOcrBlocks,
          studentWork: msg.studentWork
        };
        delete msg.rawOcrBlocks;
        delete msg.stepsDataForMapping;
        delete msg.taggedOcrBlocks;
        delete msg.studentWork;
        strippedCount++;
      }
    });
  }

  byteSize = measureBytes();

  // Pass 2: Compact top-level detectedQuestion, preview, and heavy nested fields in messages
  if (byteSize > FIRESTORE_SAFE_BYTE_LIMIT) {
    if (payload.detectedQuestion) {
      payload.detectedQuestion = buildCompactDetectedQuestion(payload.detectedQuestion);
      strippedCount++;
    }
    if (payload.lastMessagePreview?.content && typeof payload.lastMessagePreview.content === 'string' && payload.lastMessagePreview.content.length > LAST_MESSAGE_PREVIEW_MAX_CHARS) {
      payload.lastMessagePreview = buildLastMessagePreview(payload.lastMessagePreview);
      strippedCount++;
    }

    if (Array.isArray(payload.unifiedMessages)) {
      payload.unifiedMessages.forEach((msg: any, idx: number) => {
        if (msg.markingContext?.questionResults && Array.isArray(msg.markingContext.questionResults)) {
          heavyData[`msg_${idx}_markingContextSchemes`] = msg.markingContext.questionResults.map((qr: any) => ({
            number: qr.number,
            scheme: qr.scheme,
            text: qr.text
          }));
          msg.markingContext.questionResults = msg.markingContext.questionResults.map((qr: any) => ({
            ...qr,
            scheme: typeof qr.scheme === 'string' && qr.scheme.length > 400 ? `${qr.scheme.slice(0, 400)}...` : qr.scheme,
            text: typeof qr.text === 'string' && qr.text.length > 400 ? `${qr.text.slice(0, 400)}...` : qr.text
          }));
          strippedCount++;
        }
        if (Array.isArray(msg.detectedQuestion?.examPapers)) {
          msg.detectedQuestion.examPapers = msg.detectedQuestion.examPapers.map((ep: any) => ({
            ...ep,
            ...(Array.isArray(ep?.questions)
              ? {
                  questions: ep.questions.map((q: any) => ({
                    ...q,
                    markingScheme: typeof q.markingScheme === 'string' && q.markingScheme.length > 500
                      ? `${q.markingScheme.slice(0, 500)}...`
                      : q.markingScheme
                  }))
                }
              : {})
          }));
          strippedCount++;
        }
        if (Array.isArray(msg.detectedQuestion?.questions)) {
          heavyData[`msg_${idx}_detectedQuestions`] = msg.detectedQuestion.questions;
          msg.detectedQuestion.questions = msg.detectedQuestion.questions.map((q: any) => {
            const { detection, ...rest } = q;
            return {
              ...rest,
              ...(detection !== undefined ? { detection: { found: Boolean(detection?.found) } } : {}),
              ...(typeof rest.markingScheme === 'string' && rest.markingScheme.length > 500
                ? { markingScheme: `${rest.markingScheme.slice(0, 500)}...` }
                : {}),
              ...(typeof rest.questionText === 'string' && rest.questionText.length > 500
                ? { questionText: `${rest.questionText.slice(0, 500)}...` }
                : {}),
              ...(typeof rest.extractedQuestionText === 'string' && rest.extractedQuestionText.length > 500
                ? { extractedQuestionText: `${rest.extractedQuestionText.slice(0, 500)}...` }
                : {})
            };
          });
          strippedCount++;
        }
      });
    }

    byteSize = measureBytes();
    console.warn(`📦 [FIRESTORE-FAILSAFE] Trimmed payload to ${byteSize} bytes.`);
  }

  // Pass 3 (last resort): If still above limit, compact message-level detectedQuestion.questions & markingContext text
  if (byteSize > FIRESTORE_SAFE_BYTE_LIMIT && Array.isArray(payload.unifiedMessages)) {
    payload.unifiedMessages.forEach((msg: any) => {
      if (msg.detectedQuestion) {
        msg.detectedQuestion = buildCompactDetectedQuestion(msg.detectedQuestion);
        strippedCount++;
      }
      if (msg.markingContext?.questionResults && Array.isArray(msg.markingContext.questionResults)) {
        msg.markingContext.questionResults = msg.markingContext.questionResults.map((qr: any) => ({
          number: qr.number,
          totalMarks: qr.totalMarks,
          earnedMarks: qr.earnedMarks,
          hasScheme: qr.hasScheme,
          pageIndex: qr.pageIndex
        }));
        strippedCount++;
      }
    });
    byteSize = measureBytes();
    console.warn(`📦 [FIRESTORE-FAILSAFE] Deep-trimmed payload to ${byteSize} bytes.`);
  }

  return { byteSize, heavyData, strippedCount };
}

// Initialize Firebase Admin if not already initialized
if (!admin.apps || admin.apps.length === 0) {
  try {
    // Force path to root where service account lives
    const serviceAccountPath = join(process.cwd(), SERVICE_ACCOUNT_FILE);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccountPath)
    });
  } catch (error) {
    console.error('❌ Firebase Admin initialization failed in Firestore service:', error);
  }
}

// Get Firestore instance
// Use the properly initialized Firestore instance
const db = getFirestore();

if (!db) {
  console.error('❌ Firestore database not available - check Firebase configuration');
  console.error('❌ This means sessions will not be saved to the database');
} else {
}

// Helper function to check if database is available
function ensureDbAvailable(): void {
  if (!db) {
    throw new Error('Firestore database not available - check Firebase configuration');
  }
}

// Collection names
const COLLECTIONS = {
  MARKING_RESULTS: 'markingResults',
  USERS: 'users',
  SESSIONS: 'sessions',
  UNIFIED_SESSIONS: 'unifiedSessions',  // NEW: Single collection with nested messages
  SUBJECT_MARKING_RESULTS: 'subjectMarkingResults',  // NEW: Subject-based marking results
  USAGE_RECORDS: 'usageRecords',  // NEW: Usage statistics for analytics
  USAGE_TRANSACTIONS: 'usageTransactions', // NEW: Transactional usage history
  MARKING_JOBS: 'markingJobs' // Active/recent marking job progress & status
} as const;

// Types for Firestore documents
export interface MarkingResultDocument {
  id: string;
  userId: string;
  userEmail: string;
  imageData: string;
  model: string;
  isQuestionOnly: boolean;
  classification: {
    isQuestionOnly: boolean;
    reasoning: string;
    apiUsed: string;
  };
  ocrResult: {
    ocrText: string;
    boundingBoxes: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      text: string;
      confidence?: number;
    }>;
    confidence: number;
    imageDimensions: {
      width: number;
      height: number;
    };
    isQuestion?: boolean;
  };
  markingInstructions: {
    annotations: Array<{
      action: 'tick' | 'circle' | 'underline' | 'comment';
      bbox: [number, number, number, number];
      text?: string;
    }>;
  };
  annotatedImage?: string;
  processingStats: {
    processingTimeMs: number;
    modelUsed: string;
    annotations: number;
    imageSize: number;
    confidence: number;
    apiUsed: string;
    ocrMethod: string;
  };
  createdAt: admin.firestore.Timestamp;
  updatedAt: admin.firestore.Timestamp;
}

export interface UserDocument {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
  role?: string;
  createdAt: admin.firestore.Timestamp;
  updatedAt: admin.firestore.Timestamp;
}

/**
 * Sanitize data for Firestore by removing unsupported types
 */
function sanitizeFirestoreData(obj: any): any {
  return JSON.parse(JSON.stringify(obj, (key, value) => {
    // Remove functions, undefined, symbols, and other unsupported types
    if (typeof value === 'function' ||
      typeof value === 'undefined' ||
      typeof value === 'symbol' ||
      value instanceof Buffer ||
      typeof value === 'bigint') {
      return null;
    }
    return value;
  }));
}

export class FirestoreService {
  /**
   * Determine the appropriate messageType for a session based on existing and new messages
   * Simple rule: If follow-up message type doesn't match original session type, change to "Mixed"
   */
  private static determineSessionMessageType(
    existingMessages: any[],
    newMessage: any,
    existingMessageType: string
  ): 'Marking' | 'Question' | 'Chat' | 'Mixed' {
    // Normalize legacy 'Mixed' sessions back to 'Marking' so they appear in the Mark tab
    if (existingMessageType === 'Mixed') {
      return 'Marking';
    }

    // If a session is already established as 'Marking' or 'Question',
    // follow-up chat messages belong to that session and must NOT change its root type.
    if (existingMessageType === 'Marking' || existingMessageType === 'Question') {
      if (newMessage.type === 'marking_original' || newMessage.type === 'marking_annotated') {
        return 'Marking';
      }
      return existingMessageType;
    }

    // If the session started as 'Chat', upgrade it if the user uploads homework or questions later
    if (newMessage.type === 'marking_original' || newMessage.type === 'marking_annotated') {
      return 'Marking';
    }
    if (newMessage.type === 'question_original' || newMessage.type === 'question_response') {
      return 'Question';
    }

    return (existingMessageType as 'Marking' | 'Question' | 'Chat') || 'Chat';
  }

  /**
   * Retrieve marking results by ID
   */
  static async getMarkingResults(resultId: string): Promise<MarkingResultDocument | null> {
    try {
      const docRef = await db.collection(COLLECTIONS.MARKING_RESULTS).doc(resultId).get();

      if (!docRef.exists) {
        return null;
      }

      const data = docRef.data() as MarkingResultDocument;

      return {
        ...data,
        id: docRef.id
      };

    } catch (error) {
      console.error('❌ Failed to retrieve marking results from Firestore:', error);
      throw new Error(`Firestore retrieval failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get marking results for a specific user
   */
  static async getUserMarkingResults(userId: string, limit: number = 50): Promise<MarkingResultDocument[]> {
    try {
      // Use a simpler query to avoid index requirements
      const querySnapshot = await db.collection(COLLECTIONS.MARKING_RESULTS)
        .where('userId', '==', userId)
        .limit(limit)
        .get();

      const results: MarkingResultDocument[] = [];
      querySnapshot.forEach(doc => {
        const data = doc.data() as MarkingResultDocument;
        results.push({
          ...data,
          id: doc.id
        });
      });

      return results;

    } catch (error) {
      console.error('❌ Failed to retrieve user marking results from Firestore:', error);
      throw new Error(`Firestore user retrieval failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Update marking results
   */
  static async updateMarkingResults(
    resultId: string,
    updates: Partial<MarkingResultDocument>
  ): Promise<void> {
    try {
      await db.collection(COLLECTIONS.MARKING_RESULTS).doc(resultId).update({
        ...updates,
        updatedAt: admin.firestore.Timestamp.now()
      });

    } catch (error) {
      console.error('❌ Failed to update marking results in Firestore:', error);
      throw new Error(`Firestore update failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Delete marking results
   */
  static async deleteMarkingResults(resultId: string): Promise<void> {
    try {
      await db.collection(COLLECTIONS.MARKING_RESULTS).doc(resultId).delete();

    } catch (error) {
      console.error('❌ Failed to delete marking results from Firestore:', error);
      throw new Error(`Firestore deletion failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Save or update user document
   */
  static async saveUser(userData: Omit<UserDocument, 'createdAt' | 'updatedAt'>): Promise<void> {
    try {
      await db.collection(COLLECTIONS.USERS).doc(userData.uid).set({
        ...userData,
        updatedAt: admin.firestore.Timestamp.now()
      }, { merge: true });

    } catch (error) {
      console.error('❌ Failed to save user in Firestore:', error);
      throw new Error(`Firestore user save failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get user document
   */
  static async getUser(uid: string): Promise<UserDocument | null> {
    try {
      const docRef = await db.collection(COLLECTIONS.USERS).doc(uid).get();

      if (!docRef.exists) {
        return null;
      }

      const data = docRef.data() as UserDocument;

      return {
        ...data,
        uid: docRef.id
      };

    } catch (error) {
      console.error('❌ Failed to retrieve user from Firestore:', error);
      throw new Error(`Firestore user retrieval failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get system statistics
   */
  static async getSystemStats(): Promise<{
    totalResults: number;
    totalUsers: number;
    recentActivity: number;
  }> {
    try {
      const [resultsSnapshot, usersSnapshot] = await Promise.all([
        db.collection(COLLECTIONS.MARKING_RESULTS).count().get(),
        db.collection(COLLECTIONS.USERS).count().get()
      ]);

      // Get recent activity (last 24 hours)
      const oneDayAgo = admin.firestore.Timestamp.fromDate(
        new Date(Date.now() - 24 * 60 * 60 * 1000)
      );

      const recentSnapshot = await db.collection(COLLECTIONS.MARKING_RESULTS)
        .where('createdAt', '>=', oneDayAgo)
        .count()
        .get();

      const stats = {
        totalResults: resultsSnapshot.data().count,
        totalUsers: usersSnapshot.data().count,
        recentActivity: recentSnapshot.data().count
      };

      return stats;

    } catch (error) {
      console.error('❌ Failed to retrieve system statistics from Firestore:', error);
      throw new Error(`Firestore stats retrieval failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // Generic document operations for subscriptions
  static async createDocument(collection: string, docId: string | null, data: any): Promise<any> {
    try {
      let docRef;
      if (docId) {
        // Create document with specific ID
        docRef = await db.collection(collection).doc(docId).set({
          ...data,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        return { id: docId };
      } else {
        // Create document with auto-generated ID
        docRef = await db.collection(collection).add({
          ...data,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        return docRef;
      }
    } catch (error) {
      console.error(`❌ Error creating document in ${collection}:`, error);
      throw error;
    }
  }

  static async getDocument(collection: string, docId: string): Promise<any | null> {
    try {
      const doc = await db.collection(collection).doc(docId).get();
      if (doc.exists) {
        return { id: doc.id, ...doc.data() };
      }
      return null;
    } catch (error) {
      console.error(`❌ Error getting document from ${collection}:`, error);
      throw error;
    }
  }

  static async updateDocument(collection: string, docId: string, data: any): Promise<void> {
    try {
      await db.collection(collection).doc(docId).update({
        ...data,
        updatedAt: Date.now(),
      });
    } catch (error) {
      console.error(`❌ Error updating document in ${collection}:`, error);
      throw error;
    }
  }

  static async queryCollection(collection: string, field: string, operator: any, value: any): Promise<any[]> {
    try {
      const snapshot = await db.collection(collection).where(field, operator, value).get();
      const results: any[] = [];
      snapshot.forEach(doc => {
        results.push({ id: doc.id, ...doc.data() });
      });
      return results;
    } catch (error) {
      console.error(`❌ Error querying collection ${collection}:`, error);
      throw error;
    }
  }

  // ============================================================================
  // UNIFIED SESSIONS & MESSAGES (Parent-Child Structure)
  // ============================================================================

  /**
   * Create a UnifiedSession with nested messages (single document structure)
   * Stores large images in Firebase Storage and keeps only URLs in the document
   */
  static async createUnifiedSessionWithMessages(sessionData: {
    sessionId: string;
    title: string;
    userId: string;
    messageType: 'Marking' | 'Question' | 'Chat';
    messages: any[];
    sessionStats?: any;
    isPastPaper?: boolean;

    detectedQuestion?: any;
    usageMode?: string; // NEW: optional usage mode
    selectedModel?: string;
  }): Promise<string> {
    try {
      ensureDbAvailable();
      const { sessionId, title, userId, messageType, messages, sessionStats, detectedQuestion } = sessionData;

      // Import ImageStorageService
      const { ImageStorageService } = await import('./imageStorageService.js');

      // Prepare messages array with proper formatting  

      let unifiedMessages = [];
      try {
        unifiedMessages = await Promise.all(messages.map(async (message, index) => {
          let processedImageLink = message.imageLink;

          // All images should already be uploaded to Firebase Storage and have imageLink
          if (!message.imageLink && message.imageData) {
            // Legacy fallback - upload to Firebase Storage if imageData exists
            try {
              const imageUrl = await ImageStorageService.uploadImage(
                message.imageData,
                userId,
                sessionId,
                message.type === 'marking_original' ? 'original' : 'annotated'
              );
              processedImageLink = imageUrl;
            } catch (error) {
              console.error(`❌ Legacy image upload failed:`, error);
              processedImageLink = null;
            }
          }

          // Preserve ALL fields from the input message, with specific overrides for storage
          const messageDoc = {
            ...message, // Preserve all original fields
            imageLink: processedImageLink, // Override with processed image link
            // Only add updatedAt if it doesn't already exist (preserve existing timestamps)
            ...(message.updatedAt ? {} : { updatedAt: new Date().toISOString() })
          };


          // Remove null values, imageData, and base64 pdfContexts (base64 should not be in Firestore)
          const finalMessage = Object.fromEntries(
            Object.entries(messageDoc).filter(([key, value]) => {
              if (value === null || value === undefined) return false;
              if (key === 'imageData' && typeof value === 'string' && value.startsWith('data:image')) {
                // DIAGNOSTIC: Log if imageData (base64) is being filtered out
                const sizeMB = value.length / (1024 * 1024);
                console.log(`🔍 [DIAGNOSTIC] Filtering out imageData (base64) from message ${index}, size: ${sizeMB.toFixed(2)}MB`);
                return false; // Don't include base64 imageData in Firestore
              }
              if (key === 'pdfContexts' && Array.isArray(value)) {
                // Filter out base64 URLs from pdfContexts - only keep Firebase Storage URLs
                const filteredPdfContexts = value.map((pdf: any) => {
                  if (pdf.url && typeof pdf.url === 'string' && pdf.url.startsWith('data:')) {
                    // This is base64, filter it out
                    const sizeMB = pdf.url.length / (1024 * 1024);
                    return null;
                  }
                  return pdf; // Keep Firebase URLs
                }).filter((pdf: any) => pdf !== null);

                // Only include pdfContexts if there are valid URLs (not all base64)
                if (filteredPdfContexts.length === 0) {
                  return false; // Remove pdfContexts if all items were base64
                }
                // Replace with filtered array
                messageDoc[key] = filteredPdfContexts;
                return true;
              }
              if (key === 'imageDataArray' && Array.isArray(value)) {
                // Filter out base64 URLs from imageDataArray - keep metadata but remove the base64 string
                const filteredImageDataArray = value.map((img: any) => {
                  if (img.url && typeof img.url === 'string' && img.url.startsWith('data:')) {
                    return { ...img, url: null };
                  }
                  return img;
                });
                messageDoc[key] = filteredImageDataArray;
                return true;
              }
              return true;
            })
          );


          return finalMessage;
        }));

      } catch (messageProcessingError) {
        console.error(`❌ Message processing failed:`, messageProcessingError);
        console.error(`❌ Error details:`, messageProcessingError.message);
        console.error(`❌ Error stack:`, messageProcessingError.stack);
        throw new Error(`Message processing failed: ${messageProcessingError.message}`);
      }

      // Create single session document with nested messages



      // Calculate cost for the session if sessionStats exists
      let finalSessionStats = sessionStats || null;
      if (sessionStats) {
        // CRITICAL: Reuse UsageTracker cost if already calculated (single source of truth)
        // Otherwise fall back to calculateTotalCost
        if (sessionStats.totalCost !== undefined && sessionStats.costBreakdown) {
          // Already has UsageTracker cost - REUSE IT!
          // console.log(`💰 [FIRESTORE] Using UsageTracker cost: $${sessionStats.totalCost} (llm: $${sessionStats.costBreakdown.llmCost} + mathpix: $${sessionStats.costBreakdown.mathpixCost})`);
          finalSessionStats = {
            ...sessionStats,
            totalCost: sessionStats.totalCost || (sessionStats.costBreakdown?.llmCost + sessionStats.costBreakdown?.mathpixCost) || 0,
            creditsSpent: costToCredits(sessionStats.totalCost || (sessionStats.costBreakdown?.llmCost + sessionStats.costBreakdown?.mathpixCost) || 0),
            modelCost: sessionStats.costBreakdown?.llmCost || 0,
            mathpixCost: sessionStats.costBreakdown?.mathpixCost || 0,
          };
        } else {
          // Fall back to calculateTotalCost for backward compatibility
          const { calculateTotalCost } = await import('../utils/CostCalculator.js');
          const cost = calculateTotalCost(sessionStats);
          finalSessionStats = {
            ...sessionStats,
            totalCost: cost.total,
            creditsSpent: costToCredits(cost.total),
            costBreakdown: {
              llmCost: cost.llmCost,
              mathpixCost: cost.mathpixCost
            },
            modelCost: cost.llmCost,
            mathpixCost: cost.mathpixCost
          };
        }
      }

      const sessionDoc: any = {
        id: sessionId,
        title,
        userId,
        messageType,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        favorite: false,
        pinned: false,
        rating: 0,
        isPastPaper: sessionData.isPastPaper || false,
        sessionStats: finalSessionStats,
        unifiedMessages: unifiedMessages, // Nested messages array with storage URLs
        usageMode: sessionData.usageMode?.toLowerCase(), // PERSIST USAGE MODE
        selectedModel: sessionData.selectedModel || finalSessionStats?.selectedModel || null
      };




      // Add lastMessagePreview & imagesPreview for sidebar/library performance
      if (unifiedMessages.length > 0) {
        const lastMsg = unifiedMessages[unifiedMessages.length - 1];
        sessionDoc.lastMessagePreview = buildLastMessagePreview(lastMsg);

        // Extract image previews
        const images: any[] = [];
        unifiedMessages.forEach((msg: any) => {
          if (msg.imageLink) images.push({ src: msg.imageLink, role: msg.role });
          if (msg.imageDataArray) {
            msg.imageDataArray.forEach((img: any) => {
              const src = typeof img === 'string' ? img : (img.url || img.imageLink || img.imageData);
              if (src) images.push({ src, role: msg.role });
            });
          }
        });
        sessionDoc.imagesPreview = images.slice(0, 5); // Keep top 5

        const assistantMarkingMsg = unifiedMessages.find((m: any) => m.role === 'assistant' && (m.studentScore || m.detectedQuestion));

        if (assistantMarkingMsg) {
          if (assistantMarkingMsg.studentScore) {
            sessionDoc.studentScore = assistantMarkingMsg.studentScore;
          }
          if (assistantMarkingMsg.detectedQuestion && !sessionDoc.detectedQuestion) {
            sessionDoc.detectedQuestion = buildCompactDetectedQuestion(assistantMarkingMsg.detectedQuestion);
          }
        }
      }

      // Explicit detectedQuestion override if provided (keep compact at top-level; full copy lives on the message)
      if (detectedQuestion) {
        sessionDoc.detectedQuestion = buildCompactDetectedQuestion(detectedQuestion);
      }

      // Save complete session document to unifiedSessions collection
      if (!db) {
        throw new Error('Database instance is null - Firestore not properly initialized');
      }

      try {
        // 1. Run the base64 stripper (applied across the entire session doc)
        let finalPayload = sanitizeForFirestore(sessionDoc);

        // 2. 🛑 THE FAILSAFE (1MB limit = 1,048,576 bytes)
        const { heavyData, strippedCount } = trimFirestoreSessionPayload(finalPayload);
        if (strippedCount > 0 && Object.keys(heavyData).length > 0) {
          // Upload 'heavyData' to Google Cloud Storage as a .json file
          const fileUrl = await ImageStorageService.uploadJson(heavyData, userId, sessionId);
          finalPayload.heavyDataUrl = fileUrl; // Frontend can fetch this if needed
        }

        // 3. Safe to save!
        await db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId).set(finalPayload);

        // Verify the session was saved
        const verifyDoc = await db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId).get();
        if (!verifyDoc.exists) {
          throw new Error(`Session verification failed - document not found after save`);
        }

        if (finalSessionStats?.costBreakdown) {
          // Use provided usageMode or derive from messageType (fallback)
          const mode = (sessionData.usageMode || (sessionData.messageType === 'Chat' ? 'Chat' : (sessionData.messageType === 'Marking' ? 'Marking' : 'Question'))).toLowerCase() as any;

          await this.recordUsageTransaction(
            sessionId,
            userId,
            finalSessionStats,
            mode,
            'initial_session' // Use first message if available
          );
        }
      } catch (firestoreError) {
        console.error(`❌ Firestore operation failed:`, firestoreError);
        console.error(`❌ Error type: ${firestoreError.constructor.name}`);
        console.error(`❌ Error message: ${firestoreError.message}`);
        if (firestoreError.stack) {
          console.error(`❌ Error stack: ${firestoreError.stack}`);
        }
        throw firestoreError;
      }

      return sessionId;
    } catch (error) {
      console.error('❌ Failed to create UnifiedSession with nested messages:', error);
      throw new Error(`Session creation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get UnifiedSession with nested messages (single document structure)
   */
  static async getUnifiedSession(sessionId: string): Promise<any | null> {
    try {
      // Get session document with nested messages
      const sessionDoc = await db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId).get();

      if (!sessionDoc.exists) {
        return null;
      }

      const sessionData = sessionDoc.data();

      // Extract nested messages
      const unifiedMessages = sessionData?.unifiedMessages || [];

      // Sort messages by timestamp in JavaScript
      unifiedMessages.sort((a: any, b: any) => {
        const timeA = new Date(a.timestamp || 0).getTime();
        const timeB = new Date(b.timestamp || 0).getTime();
        return timeA - timeB;
      });

      // Map messages to ensure frontend compatibility while preserving object references
      const mappedMessages = unifiedMessages.map((msg: any) => {

        // HYDRATION: Ensure progressData exists for AI messages (fixes missing UI for history)
        if (msg.role === 'assistant' && !msg.progressData) {
          // Robust detection for marking messages (check score or explicit type)
          const isMarkingMessage = msg.studentScore ||
            msg.type === 'marking_annotated' ||
            msg.type === 'marking_original';

          if (isMarkingMessage) {
            msg.progressData = createMarkingProgressData(true);
          } else {
            msg.progressData = createChatProgressData(true);
          }
        }

        // Only modify if absolutely necessary to preserve React component state
        if (!msg.id && msg.messageId) {
          // Add id field if missing - but only if it's actually missing
          if (msg.id === undefined) {
            msg.id = msg.messageId;
          }
          return msg; // Return the SAME object reference
        } else if (!msg.messageId && msg.id) {
          // Add messageId field if missing - but only if it's actually missing
          if (msg.messageId === undefined) {
            msg.messageId = msg.id;
          }
          return msg; // Return the SAME object reference
        } else if (!msg.id && !msg.messageId) {
          // Both missing, add both (shouldn't happen in normal flow)
          const fallbackId = `msg-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
          msg.id = fallbackId;
          msg.messageId = fallbackId;
          return msg; // Return the SAME object reference
        }
        // Both fields exist, return original object to preserve React state
        return msg;
      });

      // Create result without unifiedMessages to avoid duplication
      const result = {
        id: sessionData.id,
        title: sessionData.title,
        userId: sessionData.userId,
        messageType: sessionData.messageType,
        createdAt: sessionData.createdAt,
        updatedAt: sessionData.updatedAt,
        favorite: sessionData.favorite,
        pinned: sessionData.pinned || false,
        rating: sessionData.rating,
        isDeleted: Boolean(sessionData.isDeleted),
        deletedAt: sessionData.deletedAt || null,
        isPastPaper: sessionData.isPastPaper,  // Include isPastPaper
        detectedQuestion: sessionData.detectedQuestion,
        sessionStats: sessionData.sessionStats,
        usageMode: sessionData.usageMode, // HYDRATE USAGE MODE
        messages: mappedMessages  // Use mapped messages with id field
      };

      return result;
    } catch (error) {
      console.error('❌ Failed to get UnifiedSession:', error);
      throw new Error(`Failed to get session: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get user's UnifiedSessions (lightweight list with nested messages)
   */
  static async getUserUnifiedSessions(
    userId: string,
    limit: number = 50,
    lastUpdatedAt: string | null = null,
    messageType: string | null = null,
    searchQuery: string | null = null,
    options?: { favoriteOnly?: boolean; compact?: boolean; includeDeleted?: boolean }
  ): Promise<any[]> {
    try {
      const favoriteOnly = Boolean(options?.favoriteOnly);
      const compact = Boolean(options?.compact);
      const includeDeleted = Boolean(options?.includeDeleted);
      let sessionsRef: any = db.collection(COLLECTIONS.UNIFIED_SESSIONS);

      // Support 'all' keyword for admins to fetch global history
      if (userId !== 'all') {
        sessionsRef = sessionsRef.where('userId', '==', userId);
      }

      if (favoriteOnly) {
        // Equality-only filter avoids requiring a composite (userId, favorite, updatedAt) index;
        // results are sorted by pinned + updatedAt desc in JS below.
        sessionsRef = sessionsRef.where('favorite', '==', true);
      } else {
        if (messageType && messageType !== 'all') {
          if (messageType === 'Marking') {
            sessionsRef = sessionsRef.where('messageType', 'in', ['Marking', 'Mixed']);
          } else {
            sessionsRef = sessionsRef.where('messageType', '==', messageType);
          }
        }

        sessionsRef = sessionsRef.orderBy("updatedAt", "desc");

        if (lastUpdatedAt) {
          sessionsRef = sessionsRef.startAfter(lastUpdatedAt);
        }

        // Apply limit to the query - if searching, fetch more to allow in-memory filtering
        sessionsRef = sessionsRef.limit(searchQuery ? 500 : limit);
      }

      // --- PERFORMANCE OPTIMIZATION ---
      // Exclude massive messages array from list views; compact mode drops heavy metadata unused by Sidebar
      if (compact) {
        sessionsRef = sessionsRef.select(
          'id', 'title', 'userId', 'messageType', 'createdAt', 'updatedAt',
          'favorite', 'pinned', 'rating', 'isDeleted', 'deletedAt', 'lastMessagePreview', 'usageMode'
        );
      } else {
        sessionsRef = sessionsRef.select(
          'id', 'title', 'userId', 'messageType', 'createdAt', 'updatedAt',
          'favorite', 'pinned', 'rating', 'isDeleted', 'deletedAt', 'lastMessagePreview', 'imagesPreview', 'sessionStats', 'detectedQuestion', 'studentScore', 'usageMode'
        );
      }

      const fetchStart = Date.now();
      const snapshot = await sessionsRef.get();
      const fetchDuration = Date.now() - fetchStart;

      if (snapshot.empty) {
        return [];
      }

      let sessions = [];
      const processStart = Date.now();

      for (const doc of snapshot.docs) {
        const sessionData = doc.data();

        // Hide soft-deleted sessions unless explicitly requested (admin global views)
        if (!includeDeleted && sessionData.isDeleted) {
          continue;
        }

        // Search filtering: if searchQuery is provided, filter by title (case-insensitive token-based matching)
        if (searchQuery) {
          const title = (sessionData.title || '').toLowerCase();
          const queryTokens = searchQuery.toLowerCase().split(/\s+/).filter(t => t.length > 0);
          
          if (queryTokens.length > 0) {
            const matchesAllTokens = queryTokens.every(token => title.includes(token));
            if (!matchesAllTokens) {
              continue; // Skip if doesn't match all tokens
            }
          }
        }

        // 1. Get last message from preview OR fallback to extraction (backward compatibility)
        let lastMessage = sessionData.lastMessagePreview;

        // 2. Fallback for old sessions that don't have lastMessagePreview yet
        if (!lastMessage && sessionData.unifiedMessages) {
          const unifiedMessages = sessionData.unifiedMessages || [];
          if (unifiedMessages.length > 0) {
            const sortedMessages = [...unifiedMessages].sort((a: any, b: any) => {
              const timeA = new Date(a.timestamp || a.createdAt || 0).getTime();
              const timeB = new Date(b.timestamp || b.createdAt || 0).getTime();
              return timeB - timeA;
            });
            lastMessage = sortedMessages[0];
          }
        }

        // 3. Prepare optimized session object for list views
        sessions.push({
          id: doc.id,
          title: sessionData.title,
          userId: sessionData.userId,
          messageType: sessionData.messageType,
          createdAt: sessionData.createdAt,
          updatedAt: sessionData.updatedAt,
          favorite: sessionData.favorite || false,
          pinned: sessionData.pinned || false,
          rating: sessionData.rating || 0,
          isDeleted: Boolean(sessionData.isDeleted),
          deletedAt: sessionData.deletedAt || null,
          messages: [],
          detectedQuestion: sessionData.detectedQuestion || null,
          lastMessage: lastMessage ? {
            content: lastMessage.content,
            role: lastMessage.role,
            timestamp: lastMessage.timestamp || lastMessage.createdAt
          } : null,
          hasImage: sessionData.sessionStats?.hasImage || false,
          imagesPreview: sessionData.imagesPreview || [],
          lastApiUsed: sessionData.sessionStats?.lastApiUsed,
          studentScore: sessionData.studentScore || null,
          usageMode: sessionData.usageMode || null
        });

        // If searching, stop once we've reached the requested limit (e.g., 10 for default search)
        if (searchQuery && sessions.length >= limit) {
          break;
        }
      }

      // Sort sessions by pinned first, then updatedAt in JavaScript
      sessions.sort((a: any, b: any) => {
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;

        const timeA = new Date(a.updatedAt || 0).getTime();
        const timeB = new Date(b.updatedAt || 0).getTime();
        return timeB - timeA; // Descending order
      });

      // Fetch user emails for admin 'all' view
      if (userId === 'all' && sessions.length > 0) {
        try {
          // Filter out 'anonymous' and other non-standard UIDs that would cause getUsers to throw an error
          const uniqueUserIds = [...new Set(sessions.map(s => s.userId))]
            .filter(uid => uid && uid !== 'anonymous' && uid !== 'system' && uid !== 'all') as string[];
          if (uniqueUserIds.length > 0) {
            // Firebase limits getUsers to 100 identifiers at a time
            const firebaseAuth = getFirebaseAuth();
            if (!firebaseAuth) {
              throw new Error("Firebase Auth not available");
            }
            const userEmails = new Map<string, string>();
            
            // Chunk into batches of 100
            for (let i = 0; i < uniqueUserIds.length; i += 100) {
              const chunk = uniqueUserIds.slice(i, i + 100);
              const uidIdentifiers = chunk.map(uid => ({ uid }));
              const userRecords = await firebaseAuth.getUsers(uidIdentifiers);
              
              userRecords.users.forEach(userRecord => {
                if (userRecord.email) {
                  userEmails.set(userRecord.uid, userRecord.email);
                }
              });
            }
            
            // Attach email to sessions
            sessions.forEach(session => {
              if (userEmails.has(session.userId)) {
                session.userEmail = userEmails.get(session.userId);
              }
            });
          }
        } catch (e) {
          console.error("Failed to fetch user emails for admin view:", e);
        }
      }

      const processDuration = Date.now() - processStart;
      console.log(`[PERF] getUserUnifiedSessions: Fetch ${fetchDuration}ms, Process ${processDuration}ms for ${sessions.length} docs`);

      return sessions;
    } catch (error) {
      console.error('❌ Failed to get user UnifiedSessions:', error);
      throw new Error(`Failed to get sessions: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // NEW: Marking Results as Session Messages Methods

  /**
   * Save marking results as session messages
   */
  static async saveMarkingResultsAsMessages(
    userId: string,
    sessionId: string,
    imageData: string,
    model: string,
    result: any,
    instructions: any,
    classification: any,
    annotatedImage: string,
    processingStats: any,
    questionDetection?: any
  ): Promise<void> {
    try {
      // Upload images to Firebase Storage
      const { ImageStorageService } = await import('./imageStorageService.js');

      const originalImageUrl = await ImageStorageService.uploadImage(imageData, userId, sessionId, 'original');
      const annotatedImageUrl = await ImageStorageService.uploadImage(annotatedImage, userId, sessionId, 'annotated');

      // Helper function to remove undefined values recursively
      const removeUndefinedValues = (obj: any): any => {
        if (obj === null || obj === undefined) {
          return null;
        }
        if (Array.isArray(obj)) {
          return obj.map(removeUndefinedValues).filter(item => item !== undefined);
        }
        if (typeof obj === 'object') {
          const cleaned: any = {};
          for (const [key, value] of Object.entries(obj)) {
            if (value !== undefined) {
              cleaned[key] = removeUndefinedValues(value);
            }
          }
          return cleaned;
        }
        return obj;
      };

      // Create sanitized result without large image data and undefined values
      const sanitizedResult = {
        confidence: result.confidence || 0,
        extractedText: result.extractedText || '',
        annotations: result.annotations || [],
        // Remove large image data fields
        // originalImage: result.originalImage, // Remove this
        // annotatedImage: result.annotatedImage, // Remove this
        // Any other fields that might contain large data
      };

      // Create sanitized instructions without large data and undefined values
      const sanitizedInstructions = {
        annotations: instructions.annotations || [],
        // Remove any large fields that might exist
        // Keep only essential data
      };

      // Create detected question info
      // Use extractExamMetadata utility for consistency
      const { extractExamMetadata } = await import('./marking/questionDetectionService.js');
      const metadata = extractExamMetadata(questionDetection?.match); // ✅ Use utility function

      const detectedQuestion = questionDetection?.found ? {
        found: true,
        questionText: classification?.questions && Array.isArray(classification.questions)
          ? classification.questions.map((q: any) => q.text).join(' ')
          : classification?.extractedQuestionText || '',
        questionNumber: metadata.questionNumber,
        subQuestionNumber: metadata.subQuestionNumber,
        examBoard: metadata.examBoard,
        examCode: metadata.examCode,
        paperTitle: metadata.paperTitle,
        subject: metadata.subject, // ✅ From utility (always match.subject)
        tier: metadata.tier,
        examSeries: metadata.examSeries,
        marks: metadata.marks
      } : {
        found: false,
        questionText: '',
        questionNumber: '',
        subQuestionNumber: '',
        examBoard: '',
        examCode: '',
        paperTitle: '',
        subject: '',
        tier: '',
        examSeries: ''
      };

      // Create original image message using centralized factory
      const originalMessage = createUserMessage({
        content: 'Uploaded homework for marking',
        imageLink: originalImageUrl,
        sessionId: sessionId,
        model: 'auto'
      });

      // Add detectedQuestion data
      (originalMessage as any).detectedQuestion = removeUndefinedValues(detectedQuestion);

      // Create annotated image message with context summary using centralized factory
      const contextSummary = this.generateMarkingContextSummary(instructions, result);
      const annotatedMessage = createAIMessage({
        content: contextSummary,
        imageData: null, // We're using imageLink instead
        category: "questionAnswer",
        processingStats: {
          processingTimeMs: 0,
          modelUsed: 'auto',
          apiUsed: 'Legacy Session Creation',
          ocrMethod: 'Legacy Session Creation'
        }
      });

      // Add image link, detectedQuestion data, and student score
      (annotatedMessage as any).imageLink = annotatedImageUrl;
      (annotatedMessage as any).detectedQuestion = removeUndefinedValues(detectedQuestion);
      (annotatedMessage as any).studentScore = instructions.studentScore;

      // Add both messages to the session using unified approach
      await this.addMessageToUnifiedSession(sessionId, originalMessage);
      await this.addMessageToUnifiedSession(sessionId, annotatedMessage);

    } catch (error) {
      console.error('❌ Failed to save marking results as session messages:', error);
      throw error;
    }
  }

  /**
   * Save question-only data as session messages
   */
  static async saveQuestionOnlyAsMessages(
    userId: string,
    sessionId: string,
    imageData: string,
    model: string,
    classification: any,
    questionDetection?: any
  ): Promise<void> {
    try {
      // Upload image to Firebase Storage
      const { ImageStorageService } = await import('./imageStorageService.js');

      const originalImageUrl = await ImageStorageService.uploadImage(imageData, userId, sessionId, 'original');

      // Helper function to remove undefined values recursively
      const removeUndefinedValues = (obj: any): any => {
        if (obj === null || obj === undefined) {
          return null;
        }
        if (Array.isArray(obj)) {
          return obj.map(removeUndefinedValues).filter(item => item !== undefined);
        }
        if (typeof obj === 'object') {
          const cleaned: any = {};
          for (const [key, value] of Object.entries(obj)) {
            if (value !== undefined) {
              cleaned[key] = removeUndefinedValues(value);
            }
          }
          return cleaned;
        }
        return obj;
      };

      // Create detected question info
      // Use extractExamMetadata utility for consistency
      const { extractExamMetadata } = await import('./marking/questionDetectionService.js');
      const metadata = extractExamMetadata(questionDetection?.match); // ✅ Use utility function

      const detectedQuestion = questionDetection?.found ? {
        found: true,
        questionText: classification?.questions && Array.isArray(classification.questions)
          ? classification.questions.map((q: any) => q.text).join(' ')
          : classification?.extractedQuestionText || '',
        questionNumber: metadata.questionNumber,
        subQuestionNumber: metadata.subQuestionNumber,
        examBoard: metadata.examBoard,
        examCode: metadata.examCode,
        paperTitle: metadata.paperTitle,
        subject: metadata.subject, // ✅ From utility (always match.subject)
        tier: metadata.tier,
        examSeries: metadata.examSeries,
        marks: metadata.marks
      } : {
        found: false,
        questionText: '',
        questionNumber: '',
        subQuestionNumber: '',
        examBoard: '',
        examCode: '',
        paperTitle: '',
        subject: '',
        tier: '',
        examSeries: ''
      };

      // Create question image message using centralized factory
      const questionMessage = createUserMessage({
        content: 'Uploaded question for tutoring',
        imageLink: originalImageUrl,
        sessionId: sessionId,
        model: 'auto'
      });

      // Add detectedQuestion data
      (questionMessage as any).detectedQuestion = removeUndefinedValues(detectedQuestion);

      // Add message to the session using unified approach
      await this.addMessageToUnifiedSession(sessionId, questionMessage);

    } catch (error) {
      console.error('❌ Failed to save question-only data as session messages:', error);
      throw error;
    }
  }

  /**
   * Generate context summary for marking results
   */
  private static generateMarkingContextSummary(instructions: any, result: any): string {
    const annotationCount = instructions.annotations?.length || 0;
    const confidence = result.confidence || 0;

    return `I've marked your homework! Found ${annotationCount} areas to review with ${Math.round(confidence * 100)}% confidence. The annotated image shows my feedback and suggestions.`;
  }

  /**
   * Get all sessions from database
   */
  static async getAllSessions(): Promise<any[]> {
    try {
      const snapshot = await db.collection(COLLECTIONS.SESSIONS).get();
      return snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
    } catch (error) {
      console.error('❌ Failed to get all sessions:', error);
      throw error;
    }
  }

  /**
   * Delete user with image cleanup
   */
  static async deleteUser(userId: string): Promise<void> {
    try {
      // Import ImageStorageService dynamically to avoid circular dependencies
      const { ImageStorageService } = await import('./imageStorageService.js');

      // Delete all user images
      await ImageStorageService.deleteUserImages(userId);

      // Delete user from Firestore
      await db.collection(COLLECTIONS.USERS).doc(userId).delete();

    } catch (error) {
      console.error('❌ Failed to delete user:', error);
      throw error;
    }
  }

  /**
   * Soft-delete a UnifiedSession (preserves document for admin visibility)
   */
  static async deleteUnifiedSession(sessionId: string, userId: string, deletedBy?: string): Promise<void> {
    try {
      // Get session before soft-deleting to extract subject
      const session = await this.getUnifiedSession(sessionId);

      // Soft-delete: mark as deleted instead of removing the document
      await db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId).update({
        isDeleted: true,
        deletedAt: new Date().toISOString(),
        ...(deletedBy ? { deletedBy } : {})
      });

      // Remove marking result from subjectMarkingResults if session had marking results
      if (session) {
        // Find marking message with detectedQuestion
        const markingMessage = session.messages?.find(
          (msg: any) => msg.role === 'assistant' && msg.studentScore && msg.detectedQuestion?.found
        );

        if (markingMessage?.detectedQuestion) {
          const subject = markingMessage.detectedQuestion.examPapers?.[0]?.subject;
          if (subject) {
            // Remove in background (don't wait)
            this.removeMarkingResultFromSubject(userId, subject, sessionId).catch(err => {
              console.error('❌ [SUBJECT MARKING RESULT] Failed to remove marking result on session delete:', err);
            });
          }
        }
      }

    } catch (error) {
      console.error('❌ Failed to delete UnifiedSession:', error);
      throw error;
    }
  }

  /**
   * Add a message to an existing UnifiedSession
   * For chat functionality that requires incremental message addition
   */
  static async addMessageToUnifiedSession(sessionId: string, message: any, usageMode: string = 'Chat'): Promise<void> {
    try {
      // Get the existing session
      const sessionRef = db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId);
      const sessionDoc = await sessionRef.get();

      if (!sessionDoc.exists) {
        throw new Error(`Session ${sessionId} not found`);
      }

      const sessionData = sessionDoc.data();
      const existingMessages = sessionData?.unifiedMessages || [];
      const existingMessageType = sessionData?.messageType || 'Chat';

      // Sanitize the new message
      const sanitizedMessage = sanitizeForFirestore(message);

      // Determine if the session should become "Mixed" based on message types
      const newMessageType = this.determineSessionMessageType(existingMessages, sanitizedMessage, existingMessageType);

      // Log when a session becomes "Mixed"
      if (newMessageType === 'Mixed' && existingMessageType !== 'Mixed') {
        // Session type changed to Mixed
      }

      // Add the new message to the array
      const updatedMessages = [...existingMessages, sanitizedMessage];

      // Get existing sessionStats and accumulate token counts
      const existingStats = sessionData?.sessionStats || {};
      const newMessageTokens = sanitizedMessage?.processingStats?.llmTokens || 0;
      const newMessageInputTokens = sanitizedMessage?.processingStats?.llmInputTokens ?? (newMessageTokens * 0.8);
      const newMessageOutputTokens = sanitizedMessage?.processingStats?.llmOutputTokens ?? (newMessageTokens * 0.2);
      const newMessageMathpix = sanitizedMessage?.processingStats?.mathpixCalls || 0;

      // Accumulate token counts
      const accumulatedLlmTokens = (existingStats.totalLlmTokens || 0) + newMessageTokens;
      const accumulatedInputTokens = (existingStats.totalLlmInputTokens || 0) + newMessageInputTokens;
      const accumulatedOutputTokens = (existingStats.totalLlmOutputTokens || 0) + newMessageOutputTokens;
      const accumulatedMathpixCalls = (existingStats.totalMathpixCalls || 0) + newMessageMathpix;

      // Increment API requests only for assistant messages
      const currentApiRequests = existingStats.apiRequests || 0;
      const accumulatedApiRequests = currentApiRequests + (sanitizedMessage.role === 'assistant' ? 1 : 0);

      const lastModelUsed = sanitizedMessage?.processingStats?.modelUsed || existingStats.lastModelUsed || 'gemini-2.5-flash';
      const lastApiUsed = sanitizedMessage?.processingStats?.apiUsed || existingStats.lastApiUsed || 'Unknown';

      const updatedStats = {
        ...existingStats,
        totalLlmTokens: accumulatedLlmTokens,
        totalLlmInputTokens: accumulatedInputTokens,
        totalLlmOutputTokens: accumulatedOutputTokens,
        totalMathpixCalls: accumulatedMathpixCalls,
        totalTokens: accumulatedLlmTokens + accumulatedMathpixCalls,
        apiRequests: accumulatedApiRequests,
        lastModelUsed,
        lastApiUsed,
        totalMessages: updatedMessages.length,
        hasImage: updatedMessages.some((msg: any) => msg.imageLink)
      };

      // Calculate NEW cost delta
      // Calculate delta cost for this NEW message
      // Prefer pre-calculated cost from message (populated by UsageTracker) if available
      const messageStats = sanitizedMessage.processingStats || {};
      const messageCost = sanitizedMessage.totalCost || messageStats.totalCost;
      const messageCostBreakdown = sanitizedMessage.costBreakdown || messageStats.costBreakdown;

      const { calculateLLMCost, calculateMathpixCost } = await import('../utils/CostCalculator.js');
      const deltaLlmCost = messageCostBreakdown?.llmCost ?? calculateLLMCost(lastModelUsed, newMessageInputTokens, newMessageOutputTokens);
      const deltaMathpixCost = messageCostBreakdown?.mathpixCost ?? calculateMathpixCost(newMessageMathpix);
      const deltaTotalCost = messageCost ?? (deltaLlmCost + deltaMathpixCost);

      const newTotalCost = (existingStats.totalCost || 0) + deltaTotalCost;
      const newLlmCost = (existingStats.costBreakdown?.llmCost || (existingStats.totalCost || 0) - (existingStats.costBreakdown?.mathpixCost || 0)) + deltaLlmCost;
      const newMathpixCost = (existingStats.costBreakdown?.mathpixCost || 0) + deltaMathpixCost;

      const preservedUsageMode =
        sessionData?.usageMode && sessionData.usageMode !== 'chat'
          ? sessionData.usageMode
          : usageMode.toLowerCase();

      // Update the session in Firestore
      const updateData = {
        unifiedMessages: updatedMessages,
        messageType: newMessageType,
        updatedAt: new Date().toISOString(),
        'sessionStats.totalMessages': updatedMessages.length,
        'sessionStats.hasImage': updatedMessages.some((msg: any) => msg.imageLink),
        'sessionStats.lastApiUsed': lastApiUsed,
        'sessionStats.lastModelUsed': lastModelUsed,
        'sessionStats.totalLlmTokens': accumulatedLlmTokens,
        'sessionStats.totalLlmInputTokens': accumulatedInputTokens,
        'sessionStats.totalLlmOutputTokens': accumulatedOutputTokens,
        'sessionStats.totalMathpixCalls': accumulatedMathpixCalls,
        'sessionStats.apiRequests': accumulatedApiRequests,
        'sessionStats.totalTokens': accumulatedLlmTokens + accumulatedMathpixCalls,
        'sessionStats.totalCost': newTotalCost,
        'sessionStats.creditsSpent': costToCredits(newTotalCost),
        'sessionStats.costBreakdown': {
          llmCost: newLlmCost,
          mathpixCost: newMathpixCost
        },
        'sessionStats.modelCost': newLlmCost,
        'sessionStats.mathpixCost': newMathpixCost,
        lastMessagePreview: buildLastMessagePreview(sanitizedMessage),
        imagesPreview: updatedMessages
          .filter((msg: any) => msg.imageLink || (msg.imageDataArray && msg.imageDataArray.length > 0))
          .flatMap((msg: any) => {
            if (msg.imageLink) return [{ src: msg.imageLink, role: msg.role }];
            return (msg.imageDataArray || []).map((img: any) => ({
              src: typeof img === 'string' ? img : (img.url || img.imageLink || img.imageData),
              role: msg.role
            }));
          }).slice(0, 5),
        usageMode: preservedUsageMode
      };

      // Denormalize studentScore and compact detectedQuestion to session level if present in the new message
      if (sanitizedMessage.role === 'assistant') {
        if (sanitizedMessage.studentScore) {
          (updateData as any).studentScore = sanitizedMessage.studentScore;
        }
        if (sanitizedMessage.detectedQuestion) {
          (updateData as any).detectedQuestion = buildCompactDetectedQuestion(sanitizedMessage.detectedQuestion);
        }
      }

      // Apply Firestore 1MB failsafe on incremental updates too (measuring existing non-updated fields + updateData)
      const { unifiedMessages: _oldMsgs, detectedQuestion: _oldDq, lastMessagePreview: _oldPrev, ...existingStaticFields } = sessionData || {};
      const existingStaticBytes = Buffer.byteLength(JSON.stringify(existingStaticFields), 'utf8');
      const { heavyData, strippedCount } = trimFirestoreSessionPayload(updateData, existingStaticBytes);
      if (strippedCount > 0 && Object.keys(heavyData).length > 0 && sessionData?.userId) {
        try {
          const { ImageStorageService } = await import('./imageStorageService.js');
          const fileUrl = await ImageStorageService.uploadJson(heavyData, sessionData.userId, sessionId);
          (updateData as any).heavyDataUrl = fileUrl;
        } catch (offloadErr) {
          console.warn('⚠️ [FIRESTORE-FAILSAFE] Failed to upload offloaded heavyData during update:', offloadErr);
        }
      }

      await sessionRef.update(updateData);

      // RECORD TRANSACTION: Only for billable interaction OR AI assistant message
      const isBillableOrAI = deltaTotalCost > 0 || sanitizedMessage.role === 'assistant';

      if (isBillableOrAI) {
        await this.recordUsageTransaction(
          sessionId,
          sessionData.userId,
          {
            lastModelUsed,
            totalCost: deltaTotalCost,
            creditsSpent: costToCredits(deltaTotalCost),
            totalLlmTokens: newMessageTokens,
            totalLlmInputTokens: newMessageInputTokens,
            totalLlmOutputTokens: newMessageOutputTokens,
            totalMathpixCalls: newMessageMathpix,
            costBreakdown: {
              llmCost: deltaLlmCost,
              mathpixCost: deltaMathpixCost
            }
          },
          usageMode.toLowerCase() as any,
          sanitizedMessage.id
        );
      }
    } catch (error) {
      console.error('❌ Failed to add message to UnifiedSession:', error);
      throw error;
    }
  }

  /**
   * Update UnifiedSession metadata (favorite, rating, title, etc.)
   */
  static async updateUnifiedSession(sessionId: string, updates: any): Promise<void> {
    try {
      const sessionRef = db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId);
      const sessionDoc = await sessionRef.get();

      if (!sessionDoc.exists) {
        throw new Error(`Session ${sessionId} not found`);
      }

      // If sessionStats is being updated, calculate cost
      if (updates.sessionStats) {
        const { calculateTotalCost } = await import('../utils/CostCalculator.js');
        const cost = calculateTotalCost(updates.sessionStats);
        updates.sessionStats.totalCost = cost.total;
        updates.sessionStats.creditsSpent = costToCredits(cost.total);
        updates.sessionStats.costBreakdown = {
          llmCost: cost.llmCost,
          mathpixCost: cost.mathpixCost
        };
        updates.sessionStats.modelCost = cost.llmCost;
        updates.sessionStats.mathpixCost = cost.mathpixCost;
      }

      // Sanitize updates and add timestamp
      const sanitizedUpdates = sanitizeForFirestore({
        ...updates,
        updatedAt: new Date().toISOString()
      });

      await sessionRef.update(sanitizedUpdates);
    } catch (error) {
      console.error('❌ Failed to update UnifiedSession:', error);
      throw error;
    }
  }

  /**
   * Record an independent usage transaction
   */
  static async recordUsageTransaction(
    sessionId: string,
    userId: string,
    stats: any,
    mode: 'marking' | 'question' | 'chat' | 'analysis',
    interactionId: string
  ): Promise<void> {
    try {
      if (!db) {
        throw new Error('Firestore not available');
      }

      const costBreakdown = stats.costBreakdown;
      if (!costBreakdown) {
        throw new Error('Cost breakdown is required');
      }

      const transaction = {
        userId,
        sessionId,
        interactionId,
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
        mode: mode.toLowerCase(),
        modelUsed: stats.lastModelUsed || 'unknown',
        totalCost: Math.round(stats.totalCost * 10000) / 10000,
        creditsSpent: costToCredits(stats.totalCost),
        costBreakdown: {
          llmCost: Math.round(costBreakdown.llmCost * 10000) / 10000,
          mathpixCost: Math.round(costBreakdown.mathpixCost * 10000) / 10000
        },
        tokens: {
          input: stats.totalLlmInputTokens || 0,
          output: stats.totalLlmOutputTokens || 0,
          total: stats.totalLlmTokens || 0
        },
        mathpixCalls: stats.totalMathpixCalls || 0
      };

      await db.collection(COLLECTIONS.USAGE_TRANSACTIONS).add(transaction);

    } catch (error) {
      console.error('❌ Failed to record usage transaction:', error);
      throw error;
    }
  }
  /**
   * Get subject marking result document from subjectMarkingResults collection
   */
  static async getSubjectMarkingResult(userId: string, subject: string): Promise<any | null> {
    try {
      ensureDbAvailable();
      const normalizedSubject = subject.toLowerCase().replace(/\s+/g, '_');
      const docId = `${userId}_${normalizedSubject}`;
      const doc = await db.collection(COLLECTIONS.SUBJECT_MARKING_RESULTS).doc(docId).get();

      if (doc.exists) {
        return { id: doc.id, ...doc.data() };
      }
      return null;
    } catch (error) {
      console.error('❌ Failed to get subject marking result:', error);
      throw error;
    }
  }

  /**
   * Add or update marking result in subjectMarkingResults
   * This is called in background after marking completes
   */
  static async addMarkingResultToSubject(
    userId: string,
    subject: string,
    markingResult: any
  ): Promise<void> {
    try {
      ensureDbAvailable();
      const normalizedSubject = subject.toLowerCase().replace(/\s+/g, '_');
      const docId = `${userId}_${normalizedSubject}`;
      const docRef = db.collection(COLLECTIONS.SUBJECT_MARKING_RESULTS).doc(docId);
      const doc = await docRef.get();

      const now = new Date().toISOString();

      if (doc.exists) {
        // Update existing document
        const existing = doc.data()!;
        const markingResults = existing.markingResults || [];

        // Remove existing result for this sessionId (if re-marking)
        const filteredResults = markingResults.filter((r: any) => r.sessionId !== markingResult.sessionId);

        // Add new marking result
        filteredResults.push(markingResult);

        // Update statistics in background (don't wait)
        this.updateSubjectStatistics(docId, filteredResults).catch(err => {
          console.error('❌ Failed to update statistics in background:', err);
        });

        // Update document
        // Note: reAnalysisNeeded is now handled per filter combination in analysis structure
        await docRef.update({
          markingResults: filteredResults,
          updatedAt: now
        });
      } else {
        // Create new document
        const newDoc: any = {
          userId,
          subject,
          markingResults: [markingResult],
          statistics: {
            totalSessions: 1,
            totalQuestions: markingResult.questionResults?.length || 0,
            averageScore: {
              awardedMarks: markingResult.overallScore.awardedMarks,
              totalMarks: markingResult.overallScore.totalMarks,
              percentage: markingResult.overallScore.percentage
            },
            highestGrade: markingResult.grade,
            averageGrade: markingResult.grade,
            examSeries: [markingResult.examMetadata.examSeries],
            qualifications: [markingResult.examMetadata.qualification],
            examBoards: [markingResult.examMetadata.examBoard]
          },
          createdAt: now,
          updatedAt: now
        };

        await docRef.set(sanitizeForFirestore(newDoc));
      }
    } catch (error) {
      console.error('❌ Failed to add marking result to subject:', error);
      throw error;
    }
  }

  /**
   * Update aggregated statistics for a subject
   * Called in background after adding marking results
   */
  private static async updateSubjectStatistics(docId: string, markingResults: any[]): Promise<void> {
    try {
      ensureDbAvailable();

      if (markingResults.length === 0) {
        return;
      }

      // Calculate aggregated statistics
      const totalSessions = markingResults.length;
      const totalQuestions = markingResults.reduce((sum, r) => sum + (r.questionResults?.length || 0), 0);

      // Calculate average score
      const totalAwarded = markingResults.reduce((sum, r) => sum + (r.overallScore?.awardedMarks || 0), 0);
      const totalPossible = markingResults.reduce((sum, r) => sum + (r.overallScore?.totalMarks || 0), 0);
      const avgAwarded = totalSessions > 0 ? Math.round(totalAwarded / totalSessions) : 0;
      const avgTotal = totalSessions > 0 ? Math.round(totalPossible / totalSessions) : 0;
      const avgPercentage = avgTotal > 0 ? Math.round((avgAwarded / avgTotal) * 100) : 0;

      // Collect unique values
      const examSeriesSet = new Set<string>();
      const qualificationsSet = new Set<string>();
      const examBoardsSet = new Set<string>();
      const grades: string[] = [];

      markingResults.forEach(r => {
        if (r.examMetadata?.examSeries) examSeriesSet.add(r.examMetadata.examSeries);
        if (r.examMetadata?.qualification) qualificationsSet.add(r.examMetadata.qualification);
        if (r.examMetadata?.examBoard) examBoardsSet.add(r.examMetadata.examBoard);
        if (r.grade) grades.push(r.grade);
      });

      // Find highest grade (convert to number for comparison)
      const highestGrade = grades.length > 0
        ? grades.reduce((highest, grade) => {
          const numHighest = parseInt(highest, 10) || 0;
          const numGrade = parseInt(grade, 10) || 0;
          return numGrade > numHighest ? grade : highest;
        })
        : undefined;

      // Find most common grade
      const gradeCounts = new Map<string, number>();
      grades.forEach(g => gradeCounts.set(g, (gradeCounts.get(g) || 0) + 1));
      let maxCount = 0;
      let averageGrade: string | undefined = undefined;
      gradeCounts.forEach((count, grade) => {
        if (count > maxCount) {
          maxCount = count;
          averageGrade = grade;
        }
      });

      // Update statistics
      await db.collection(COLLECTIONS.SUBJECT_MARKING_RESULTS).doc(docId).update({
        statistics: {
          totalSessions,
          totalQuestions,
          averageScore: {
            awardedMarks: avgAwarded,
            totalMarks: avgTotal,
            percentage: avgPercentage
          },
          highestGrade,
          averageGrade,
          examSeries: Array.from(examSeriesSet),
          qualifications: Array.from(qualificationsSet),
          examBoards: Array.from(examBoardsSet)
        }
      });
    } catch (error) {
      console.error('❌ Failed to update subject statistics:', error);
      throw error;
    }
  }

  /**
   * Remove marking result from subject (when session is deleted/re-marked)
   */
  static async removeMarkingResultFromSubject(
    userId: string,
    subject: string,
    sessionId: string
  ): Promise<void> {
    try {
      ensureDbAvailable();
      const normalizedSubject = subject.toLowerCase().replace(/\s+/g, '_');
      const docId = `${userId}_${normalizedSubject}`;
      const docRef = db.collection(COLLECTIONS.SUBJECT_MARKING_RESULTS).doc(docId);
      const doc = await docRef.get();

      if (!doc.exists) {
        return; // Document doesn't exist, nothing to remove
      }

      const existing = doc.data()!;
      const markingResults = (existing.markingResults || []).filter(
        (r: any) => r.sessionId !== sessionId
      );

      if (markingResults.length === 0) {
        // No more marking results, delete the document
        await docRef.delete();
      } else {
        // Update document with filtered results and recalculate statistics
        // Note: Analysis cache is per filter combination, so no global reAnalysisNeeded flag needed
        await docRef.update({
          markingResults,
          updatedAt: new Date().toISOString()
        });

        // Update statistics in background
        this.updateSubjectStatistics(docId, markingResults).catch(err => {
          console.error('❌ Failed to update statistics in background:', err);
        });
      }
    } catch (error) {
      console.error('❌ Failed to remove marking result from subject:', error);
      throw error;
    }
  }

  /**
   * Update analysis in subjectMarkingResults with filter-based storage
   * Stores analysis in nested structure: analysis[qualification][examBoard][paperCodeSetKey]
   */
  static async updateSubjectAnalysis(
    userId: string,
    subject: string,
    analysis: any,
    modelUsed: string,
    qualification?: string,
    examBoard?: string,
    paperCodeSet?: string[]
  ): Promise<void> {
    try {
      ensureDbAvailable();
      const normalizedSubject = subject.toLowerCase().replace(/\s+/g, '_');
      const docId = `${userId}_${normalizedSubject}`;
      const docRef = db.collection(COLLECTIONS.SUBJECT_MARKING_RESULTS).doc(docId);
      const doc = await docRef.get();

      const analysisData = {
        ...analysis,
        generatedAt: new Date().toISOString(),
        modelUsed
      };

      if (!qualification || !examBoard || !paperCodeSet || paperCodeSet.length === 0) {
        // If no filters provided, store at root level (legacy support)
        await docRef.update({
          analysis: analysisData
        });
        return;
      }

      // Generate paper code set key (e.g., "1H_2H_3H")
      const paperCodeSetKey = paperCodeSet.sort().join('_');

      // Get existing analysis structure
      const existing = doc.exists ? doc.data() : null;
      const existingAnalysis = existing?.analysis || {};

      // Build nested structure
      const updatedAnalysis = { ...existingAnalysis };
      if (!updatedAnalysis[qualification]) {
        updatedAnalysis[qualification] = {};
      }
      if (!updatedAnalysis[qualification][examBoard]) {
        updatedAnalysis[qualification][examBoard] = {};
      }
      updatedAnalysis[qualification][examBoard][paperCodeSetKey] = analysisData;

      await docRef.update({
        analysis: updatedAnalysis
      });
    } catch (error) {
      console.error('❌ Failed to update subject analysis:', error);
      throw error;
    }
  }

  /**
   * Get analysis from subjectMarkingResults by filter combination
   */
  static async getSubjectAnalysisByFilters(
    userId: string,
    subject: string,
    qualification?: string,
    examBoard?: string,
    paperCodeSet?: string[]
  ): Promise<any | null> {
    try {
      const subjectResult = await this.getSubjectMarkingResult(userId, subject);
      if (!subjectResult || !subjectResult.analysis) {
        return null;
      }

      const analysis = subjectResult.analysis;

      // If no filters provided, return root level analysis (legacy support)
      if (!qualification || !examBoard || !paperCodeSet || paperCodeSet.length === 0) {
        // Check if it's the old structure (direct analysis object) or new structure
        if (analysis.performance || analysis.strengths) {
          return analysis; // Old structure
        }
        return null;
      }

      // Generate paper code set key
      const paperCodeSetKey = paperCodeSet.sort().join('_');

      // Navigate nested structure
      if (analysis[qualification]?.[examBoard]?.[paperCodeSetKey]) {
        return analysis[qualification][examBoard][paperCodeSetKey];
      }

      return null;
    } catch (error) {
      console.error('❌ Failed to get subject analysis by filters:', error);
      return null;
    }
  }

  /**
   * Get all subject marking results for a user
   */
  static async getUserSubjectMarkingResults(userId: string): Promise<any[]> {
    try {
      ensureDbAvailable();
      const snapshot = await db.collection(COLLECTIONS.SUBJECT_MARKING_RESULTS)
        .where('userId', '==', userId)
        .get();

      return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch (error) {
      console.error('❌ Failed to get user subject marking results:', error);
      throw error;
    }
  }

  /**
   * Persist user reading/viewing engagement metrics for a session
   * Merges cumulatively if the user views the same session across multiple visits.
   */
  static async saveSessionEngagement(
    sessionId: string,
    payload: {
      userId?: string;
      totalActiveSec: number;
      totalPages: number;
      uniquePagesViewed: number;
      pagesOpened?: number;
      lastPageViewed?: number;
      coveragePct: number;
      viewedAllPages: boolean;
      openedSplitMode: boolean;
      questionNavClicks: number;
      summaryChipClicks: number;
      pageDwellSec: Record<string, number>;
      flushReason?: string;
    }
  ): Promise<void> {
    try {
      if (!db || !sessionId || sessionId.startsWith('temp-')) return;

      const sessionRef = db.collection(COLLECTIONS.UNIFIED_SESSIONS).doc(sessionId);
      const sessionDoc = await sessionRef.get();
      if (!sessionDoc.exists) return;

      const sessionData = sessionDoc.data() || {};
      const sessionOwnerId = sessionData.userId;

      // Guard: Only record engagement if the viewer is the owner of the session
      // (Prevents Admin or third-party viewers from polluting student reading metrics)
      if (
        sessionOwnerId &&
        sessionOwnerId !== 'guest' &&
        sessionOwnerId !== 'anonymous' &&
        payload.userId !== sessionOwnerId
      ) {
        return;
      }

      const prevEngagement = sessionData?.sessionStats?.engagement || {};

      // Merge per-page dwell times (take max per page if cumulative, or sum if new visit)
      const prevDwell: Record<string, number> = prevEngagement.pageDwellSec || {};
      const incomingDwell: Record<string, number> = payload.pageDwellSec || {};
      const mergedDwell: Record<string, number> = { ...prevDwell };

      for (const [pageKey, sec] of Object.entries(incomingDwell)) {
        mergedDwell[pageKey] = Math.round(Math.max(mergedDwell[pageKey] || 0, Number(sec) || 0) * 10) / 10;
      }

      const totalPages = Math.max(Number(payload.totalPages) || 1, Number(prevEngagement.totalPages) || 1);
      const meaningfulPages = Object.entries(mergedDwell).filter(([k, sec]) => sec >= 1.0 || k === 'p1').length;
      const uniquePagesViewed = Math.min(
        totalPages,
        Math.max(meaningfulPages, Number(payload.uniquePagesViewed) || 0, Number(prevEngagement.uniquePagesViewed) || 0)
      );
      const coveragePct = Math.min(100, Math.round((uniquePagesViewed / totalPages) * 100));
      const totalActiveSec = Math.round(
        Math.max(Number(payload.totalActiveSec) || 0, Number(prevEngagement.totalActiveSec) || 0) * 10
      ) / 10;

      const maxDwellPage = Object.keys(mergedDwell).reduce((max, k) => {
        const match = /^p(\d+)$/.exec(k);
        if (!match) return max;
        const pageNum = parseInt(match[1], 10);
        return pageNum > max ? pageNum : max;
      }, 0);
      const pagesOpened = Math.min(
        totalPages,
        Math.max(
          Object.keys(mergedDwell).length,
          Number(payload.pagesOpened) || 0,
          Number(prevEngagement.pagesOpened) || 0,
          uniquePagesViewed
        )
      );
      const rawLastPage = Number(payload.lastPageViewed) > 0
        ? Number(payload.lastPageViewed)
        : (Number(prevEngagement.lastPageViewed) > 0
          ? Number(prevEngagement.lastPageViewed)
          : (maxDwellPage > 0 ? maxDwellPage : 1));
      const lastPageViewed = Math.min(totalPages, Math.max(1, Math.round(rawLastPage)));

      const engagementRecord = {
        totalActiveSec,
        totalPages,
        uniquePagesViewed,
        pagesOpened,
        lastPageViewed,
        coveragePct,
        viewedAllPages: uniquePagesViewed >= totalPages,
        openedSplitMode: Boolean(prevEngagement.openedSplitMode || payload.openedSplitMode),
        questionNavClicks: Math.max(Number(prevEngagement.questionNavClicks) || 0, Number(payload.questionNavClicks) || 0),
        summaryChipClicks: Math.max(Number(prevEngagement.summaryChipClicks) || 0, Number(payload.summaryChipClicks) || 0),
        pageDwellSec: mergedDwell,
        lastViewedAt: new Date().toISOString()
      };

      // 1. Save inside unifiedSessions/{sessionId}.sessionStats.engagement
      // Note: Do NOT overwrite session.updatedAt so viewing an old session doesn't reorder sidebar history
      await sessionRef.update({
        'sessionStats.engagement': engagementRecord
      });

      // 2. Also attach to the initial_session usageTransactions doc (if the Admin Usage tab queries usageTransactions)
      const txSnap = await db
        .collection(COLLECTIONS.USAGE_TRANSACTIONS)
        .where('sessionId', '==', sessionId)
        .limit(5)
        .get();

      if (!txSnap.empty) {
        const batch = db.batch();
        let hasUpdates = false;
        txSnap.docs.forEach(doc => {
          const txUserId = doc.data()?.userId;
          if (!txUserId || txUserId === 'guest' || txUserId === 'anonymous' || txUserId === payload.userId) {
            batch.update(doc.ref, { engagement: engagementRecord });
            hasUpdates = true;
          }
        });
        if (hasUpdates) {
          await batch.commit();
        }
      }
    } catch (err) {
      console.warn(`⚠️ [ENGAGEMENT] Failed to persist engagement for session ${sessionId}:`, err);
    }
  }

  /**
   * Upsert active/completed/failed marking job metadata for reload & background polling recovery.
   */
  static async upsertMarkingJob(jobId: string, data: Record<string, any>): Promise<void> {
    try {
      if (!db || !jobId) return;
      const sanitized = sanitizeForFirestore(data) || {};
      await db.collection(COLLECTIONS.MARKING_JOBS).doc(jobId).set(
        {
          ...sanitized,
          updatedAt: Date.now()
        },
        { merge: true }
      );
    } catch (err) {
      console.warn(`⚠️ [MARKING-JOB] Failed to upsert marking job ${jobId}:`, err);
    }
  }

  /**
   * Retrieve marking job metadata by sessionId / submissionId.
   */
  static async getMarkingJob(jobId: string): Promise<any | null> {
    try {
      if (!db || !jobId) return null;
      const doc = await db.collection(COLLECTIONS.MARKING_JOBS).doc(jobId).get();
      if (!doc.exists) return null;
      return {
        id: doc.id,
        ...doc.data()
      };
    } catch (err) {
      console.warn(`⚠️ [MARKING-JOB] Failed to get marking job ${jobId}:`, err);
      return null;
    }
  }

  /**
   * Delete marking job metadata.
   */
  static async clearMarkingJob(jobId: string): Promise<void> {
    try {
      if (!db || !jobId) return;
      await db.collection(COLLECTIONS.MARKING_JOBS).doc(jobId).delete();
    } catch (err) {
      console.warn(`⚠️ [MARKING-JOB] Failed to clear marking job ${jobId}:`, err);
    }
  }
}
