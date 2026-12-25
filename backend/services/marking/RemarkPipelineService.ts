import type { Request } from 'express';
import type { ModelType } from '../../types/index.js';
import PdfProcessingService from '../pdf/PdfProcessingService.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { MarkingOutputService } from './MarkingOutputService.js';
import { ImageGeometryService } from './ImageGeometryService.js';
import { createProgressData } from '../../utils/sseUtils.js';
import axios from 'axios';
import { getFirestore } from '../../config/firebase.js';
import { GradeBoundaryService } from './GradeBoundaryService.js';
import { ChatContextBuilder } from './ChatContextBuilder.js';
import { extractQuestionsFromClassification, getQuestionSortValue, getSuggestedFollowUps, calculateOverallScore } from './MarkingHelpers.js';
import UsageTracker from '../../utils/UsageTracker.js';
import { getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';
import { getDefaultModel } from '../../config/aiModels.js';
import type { StandardizedPage, PageOcrResult } from '../../types/markingRouter.js';
import { executeMarkingForQuestion, createMarkingTasksFromClassification } from './MarkingExecutor.js';
import { MarkingSchemeOrchestrationService } from './MarkingSchemeOrchestrationService.js';
import { resolveDuplicateMarkSchemeMapping } from './DuplicateQuestionScopeService.js';
import { SessionManagementService } from '../sessionManagementService.js';
import { resolveSubjectProfile, type SubjectProfile } from '../../config/subjectProfiles.js';
import { REMARK_STEPS } from './stages/PipelineTypes.js';
import { extractDeterministicInstructionProfile } from './MarkingScopeUtils.js';

export class RemarkPipelineService {
    /**
     * Executes the zero-reupload re-marking pipeline.
     * Reuses cached OCR data & student page images to re-grade against an official past paper mark scheme
     * and updates the session in-place. Deducts 0 credits!
     */
    static async executeRemarkPipeline(
        req: Request,
        options: {
            sessionId: string;
            paperTitle?: string;
            questionNumber?: string | null;
            uploadedSchemeFiles?: Array<{ originalName: string; mimeType: string; base64Data: string }>;
            model?: string;
            userId?: string;
            aiMessageId?: string;
            customText?: string;
            explicitMarkSchemeUpload?: boolean;
        },
        progressCallback: (data: any) => void,
        usageTracker: UsageTracker
    ): Promise<any> {
        const startTime = Date.now();
        const schemeFileSummary = Array.isArray(options.uploadedSchemeFiles) && options.uploadedSchemeFiles.length > 0
            ? options.uploadedSchemeFiles.map(f => `${f.originalName || 'unnamed'} (${f.mimeType || 'unknown'})`).join(', ')
            : 'none';
        console.log(`🚀 [REMARK-PIPELINE] Starting re-marking for session ${options.sessionId} | paper="${options.paperTitle || 'N/A'}" | question="${options.questionNumber || 'ALL'}" | schemeFiles=${options.uploadedSchemeFiles?.length || 0} [${schemeFileSummary}]`);

        // 1. Load Cache (loading_cache)
        progressCallback(createProgressData(0, 'Loading cached student work...', REMARK_STEPS));
        const db = getFirestore();
        if (!db) {
            throw new Error('Firestore is not available');
        }

        let resolvedSessionId = options.sessionId;
        let cacheDoc = await db.collection('unifiedSessions').doc(resolvedSessionId).collection('pipelineCache').doc('latest').get();

        if (!cacheDoc.exists) {
            const alternateId = resolvedSessionId.startsWith('sub-')
                ? resolvedSessionId.replace(/^sub-/, 'session-')
                : resolvedSessionId.startsWith('session-')
                ? resolvedSessionId.replace(/^session-/, 'sub-')
                : null;
            if (alternateId) {
                const altDoc = await db.collection('unifiedSessions').doc(alternateId).collection('pipelineCache').doc('latest').get();
                if (altDoc.exists) {
                    resolvedSessionId = alternateId;
                    cacheDoc = altDoc;
                }
            }
        }

        if (!cacheDoc.exists) {
            const sessionSnap = await db.collection('unifiedSessions').doc(options.sessionId).get();
            if (sessionSnap.exists) {
                const sData = sessionSnap.data() as any;
                if (sData?.pipelineCache) {
                    cacheDoc = { exists: true, data: () => sData.pipelineCache } as any;
                } else if (sData?.sessionId && sData.sessionId !== options.sessionId) {
                    const linkedDoc = await db.collection('unifiedSessions').doc(sData.sessionId).collection('pipelineCache').doc('latest').get();
                    if (linkedDoc.exists) {
                        resolvedSessionId = sData.sessionId;
                        cacheDoc = linkedDoc;
                    }
                }
            }
        }

        if (!cacheDoc.exists) {
            throw new Error(`Pipeline cache not found for session ${options.sessionId}. Please re-upload your document.`);
        }

        let cacheData = cacheDoc.data() as any;
        if (cacheData.cacheStorageUrl) {
            const resp = await axios.get(cacheData.cacheStorageUrl);
            cacheData = resp.data;
        }

        const pagesMeta = cacheData.pagesMeta || [];
        if (pagesMeta.length === 0) {
            throw new Error('No cached student pages found in pipeline cache.');
        }

        const standardizedPages: StandardizedPage[] = [];
        for (let i = 0; i < pagesMeta.length; i++) {
            const pm = pagesMeta[i];
            let imgData = '';
            if (pm.imageUrl) {
                if (pm.imageUrl.startsWith('data:')) {
                    imgData = pm.imageUrl;
                } else {
                    try {
                        const imgResp = await axios.get(pm.imageUrl, { responseType: 'arraybuffer' });
                        const contentType = imgResp.headers['content-type'] || 'image/jpeg';
                        const base64 = Buffer.from(imgResp.data).toString('base64');
                        imgData = `data:${contentType};base64,${base64}`;
                    } catch (fetchErr) {
                        console.error(`❌ [REMARK] Failed to fetch image from ${pm.imageUrl}:`, fetchErr);
                    }
                }
            }
            standardizedPages.push({
                pageIndex: pm.pageIndex ?? i,
                originalPageIndex: pm.originalPageIndex ?? i,
                originalFileName: pm.originalFileName || `page-${i + 1}.jpg`,
                width: pm.width,
                height: pm.height,
                imageData: imgData
            });
        }

        let classificationResult = JSON.parse(JSON.stringify(cacheData.classificationResult || { questions: [] }));
        let allClassificationResults = JSON.parse(JSON.stringify(cacheData.allClassificationResults || []));
        const allPagesOcrData: PageOcrResult[] = cacheData.allPagesOcrData || [];

        // 2. Resolve Target Rubric: Either Custom Uploaded Mark Scheme OR Official Past Paper
        progressCallback(createProgressData(1, 'Fetching & validating mark scheme...', REMARK_STEPS));

        let parsedCustomScheme: any = undefined;

        // --- PATH A: USER UPLOADED CUSTOM MARK SCHEME FILES ---
        if (Array.isArray(options.uploadedSchemeFiles) && options.uploadedSchemeFiles.length > 0) {
            const { MarkingSchemeParserService } = await import('./MarkingSchemeParserService.js');
            const decodedUploads = options.uploadedSchemeFiles.map(f => {
                const rawB64 = f.base64Data.includes(',') ? f.base64Data.split(',')[1] : f.base64Data;
                const buf = Buffer.from(rawB64, 'base64');
                const isPdfHeader = buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
                const isPdfDeclared = isPdfHeader || f.mimeType === 'application/pdf' || f.originalName?.toLowerCase().endsWith('.pdf');
                return { f, rawB64, buf, isPdfHeader, isPdfDeclared };
            });

            // Validate PDF headers upfront before cache lookup or rasterization
            for (const item of decodedUploads) {
                if (item.isPdfDeclared && !item.isPdfHeader) {
                    console.warn(`🛑 [REMARK-REJECTED] Uploaded file "${item.f.originalName || 'file'}" declared as PDF but lacks valid %PDF header.`);
                    throw new Error(`UNSUPPORTED_SCHEME_FORMAT: Could not read "${item.f.originalName || 'uploaded file'}" as a valid PDF. Please upload a standard PDF, JPG, PNG, or WebP file. Your existing marks have been kept.`);
                }
            }

            const isAllPdfUploads = decodedUploads.length > 0 && decodedUploads.every(d => d.isPdfHeader);
            let remarkPdfCacheKey = '';
            let remarkNormalizedTextKey = '';
            if (isAllPdfUploads) {
                // Tier 0: Exact binary SHA-256 cache ($0.00)
                const cached = await MarkingSchemeParserService.getCachedSchemeByPdfBuffers(
                    decodedUploads.map(d => d.buf),
                    decodedUploads[0]?.f.originalName
                );
                remarkPdfCacheKey = cached.cacheKey;
                if (cached.parsedScheme) {
                    parsedCustomScheme = cached.parsedScheme;
                    console.log(`⚡ [REMARK-SCHEME] Tier-0 binary SHA-256 PDF cache HIT — skipped rasterization & parsing (${Object.keys(parsedCustomScheme.questions || {}).length} question(s)).`);
                }

                // Tier 1 & Tier 2: Canonical Digital-Text SHA-256 cache ($0.00) -> Digital-Text Fast-Path
                if (!parsedCustomScheme && decodedUploads.length === 1) {
                    const extracted = await PdfProcessingService.extractPdfPagesText(decodedUploads[0].buf).catch(() => null);
                    if (extracted && !extracted.hasCorruptedGlyphs && extracted.pages.length > 0) {
                        const textCached = await MarkingSchemeParserService.getCachedSchemeByDigitalText(
                            extracted.pages,
                            decodedUploads[0].f.originalName
                        );
                        remarkNormalizedTextKey = textCached.cacheKey;
                        if (textCached.parsedScheme) {
                            parsedCustomScheme = textCached.parsedScheme;
                            console.log(`⚡ [REMARK-SCHEME] Tier-1 canonical digital-text cache HIT — skipped parsing ($0.00)!`);
                        } else {
                            const digitalParsed = await MarkingSchemeParserService.tryParseDigitalPdfScheme({
                                pdfBuffer: decodedUploads[0].buf,
                                rawPdfCacheKey: remarkPdfCacheKey,
                                normalizedTextCacheKey: remarkNormalizedTextKey || undefined,
                                preExtractedPageTexts: extracted,
                                tracker: usageTracker,
                                auditContext: {
                                    userId: options.userId || 'anonymous',
                                    sessionId: resolvedSessionId,
                                    sourceFileName: decodedUploads[0].f.originalName
                                }
                            });
                            if (digitalParsed && digitalParsed.questions && Object.keys(digitalParsed.questions).length > 0) {
                                parsedCustomScheme = digitalParsed;
                                console.log(`✅ [REMARK-SCHEME] Tier-2 digital MS parse succeeded (${Object.keys(parsedCustomScheme.questions).length} question(s)).`);
                            }
                        }
                    }
                }
            }

            if (!parsedCustomScheme) {
                const schemePageImages: string[] = [];

                for (const { f, rawB64, buf, isPdfDeclared } of decodedUploads) {
                    if (isPdfDeclared) {
                        const pdfPages = await PdfProcessingService.convertPdfToImages(buf, { maxPages: 30, density: 120 });
                        pdfPages.forEach(p => schemePageImages.push(p.imageData));
                    } else {
                        const probed = await ImageUtils.probeImageBuffer(buf);
                        if (!probed) {
                            console.warn(`🛑 [REMARK-REJECTED] Uploaded scheme file "${f.originalName || 'file'}" (mime=${f.mimeType || 'unknown'}, bytes=${buf.length}) is not a decodable image format.`);
                            throw new Error(`UNSUPPORTED_SCHEME_FORMAT: Could not read "${f.originalName || 'uploaded file'}" — unsupported or corrupted image format. Please upload a standard PDF, JPG, PNG, or WebP file. Your existing marks have been kept.`);
                        }
                        const normImg = await ImageUtils.normalizeOrientation(
                            f.base64Data.startsWith('data:') ? f.base64Data : `data:${f.mimeType || 'image/jpeg'};base64,${rawB64}`
                        );
                        schemePageImages.push(normImg);
                    }
                }

                if (schemePageImages.length === 0) {
                    throw new Error('INVALID_MARKING_SCHEME: Could not read any pages from the uploaded file.');
                }

                // 🛡️ VALIDATION GATE 1:
                // When user explicitly clicked "Attach Marking Scheme / Upload MS" (`explicitMarkSchemeUpload: true`),
                // accept custom/teacher/handwritten rubrics too — only reject unreadable or non-academic files.
                const lightSchemeImages = await Promise.all(
                    schemePageImages.map(img => ImageUtils.createLightweightCopy(img, 800))
                );
                const geoChecks = await Promise.all(
                    lightSchemeImages.map(img => ImageGeometryService.analyze(img, 800, 1000, 'fast', usageTracker))
                );

                const validSchemeImages = schemePageImages.filter((_, idx) => {
                    const g = geoChecks[idx];
                    if (!g || !g.is_acceptable_quality) return false;
                    if (options.explicitMarkSchemeUpload) {
                        return g.detected_subject !== 'NON_ACADEMIC';
                    }
                    return g.is_marking_scheme === true;
                });

                if (validSchemeImages.length === 0) {
                    console.warn(`🛑 [REMARK-REJECTED] Uploaded file(s) failed Marking Scheme validation gate (explicit=${Boolean(options.explicitMarkSchemeUpload)}). None of the ${schemePageImages.length} page(s) passed.`);
                    throw new Error(
                        options.explicitMarkSchemeUpload
                            ? 'INVALID_MARKING_SCHEME: The uploaded file could not be read or does not appear to contain academic marking criteria. Your existing marks have been kept.'
                            : 'INVALID_MARKING_SCHEME: The uploaded file is not a valid marking scheme (it looks like a student answer page or non-scheme image). Your existing marks have been kept.'
                    );
                }

                // 🛡️ STRICT VALIDATION GATE 2: Parse the scheme and ensure it contains valid question criteria
                parsedCustomScheme = await MarkingSchemeParserService.parseImagesToObject(validSchemeImages, usageTracker);

                if (!parsedCustomScheme || !parsedCustomScheme.questions || Object.keys(parsedCustomScheme.questions).length === 0) {
                    throw new Error('INVALID_MARKING_SCHEME: Could not extract any valid marking scheme criteria from the uploaded file. Your existing marks have been kept.');
                }
                if (isAllPdfUploads && remarkPdfCacheKey) {
                    void MarkingSchemeParserService.cacheSchemeByPdfBuffers(
                        remarkPdfCacheKey,
                        parsedCustomScheme,
                        validSchemeImages.length,
                        remarkNormalizedTextKey || undefined
                    );
                }
                console.log(`✅ [REMARK-SCHEME] Validated & parsed custom marking scheme with ${Object.keys(parsedCustomScheme.questions).length} question(s).`);
            }
        }

        // --- PATH B: USER SELECTED OFFICIAL PAST PAPER ---
        const targetQNum = options.questionNumber && options.questionNumber !== 'ALL'
            ? String(options.questionNumber).replace(/^Q/i, '').trim()
            : null;

        const findOfficialPaperDoc = async (paperTitleStr?: string): Promise<any | null> => {
            if (!paperTitleStr) return null;
            const exactSnap = await db.collection('fullExamPapers').where('paperTitle', '==', paperTitleStr).limit(1).get();
            if (!exactSnap.empty) return exactSnap.docs[0].data();

            const codeMatch = paperTitleStr.match(/\b([0-9A-Z]{4,6}\/[0-9A-Z]{1,3}|8700\/[12]|8300\/[123][FH]|1MA1\/[123][FH]|J560\/0[1-6]|J351\/0[12]|1EN0\/0[12])\b/i);
            if (codeMatch) {
                const targetCode = codeMatch[1].toUpperCase();
                let byCodeSnap = await db.collection('fullExamPapers').where('paperCode', '==', targetCode).get();
                if (byCodeSnap.empty) {
                    byCodeSnap = await db.collection('fullExamPapers').where('metadata.exam_code', '==', targetCode).get();
                }
                if (!byCodeSnap.empty) {
                    const norm = (s: string) => (s || '').toLowerCase().replace(/\b(june|may|summer)\b/g, 'summer').replace(/[^a-z0-9]/g, '');
                    const targetNorm = norm(paperTitleStr);
                    const matched = byCodeSnap.docs.find(d => {
                        const data = d.data();
                        const series = data.examSeries || data.metadata?.exam_series || '';
                        return series && targetNorm.includes(norm(series));
                    }) || byCodeSnap.docs[0];
                    return matched.data();
                }
            }
            return null;
        };

        const officialPaperDoc = await findOfficialPaperDoc(options.paperTitle);

        const getOfficialQuestionFromDoc = (paperDoc: any, qNum: string): any | null => {
            if (!paperDoc) return null;
            const qList = paperDoc.questions || paperDoc.marking_scheme?.questions || paperDoc.markingScheme?.allQuestions;
            const baseTarget = getBaseQuestionNumber(qNum) || qNum;
            if (Array.isArray(qList)) {
                return qList.find((q: any) => {
                    const qn = String(q.questionNumber ?? q.question_number ?? q.number ?? '').replace(/^0+/, '');
                    return qn === qNum || getBaseQuestionNumber(qn) === baseTarget;
                }) || null;
            } else if (qList && typeof qList === 'object') {
                return qList[qNum] || qList[`0${qNum}`] || qList[baseTarget] || null;
            }
            return null;
        };

        if (targetQNum) {
            const dbQObj = getOfficialQuestionFromDoc(officialPaperDoc, targetQNum);
            const officialStemText = dbQObj?.questionText || dbQObj?.question_text || dbQObj?.text || '';

            if (classificationResult?.questions?.length > 0) {
                classificationResult.questions.forEach((q: any) => {
                    q.questionNumber = targetQNum;
                    if (officialStemText) {
                        q.text = officialStemText;
                    }
                });
            }
            if (Array.isArray(allClassificationResults)) {
                allClassificationResults.forEach((cr: any) => {
                    const qArr = cr?.result?.questions || cr?.questions || [];
                    if (Array.isArray(qArr)) {
                        qArr.forEach((q: any) => {
                            q.questionNumber = targetQNum;
                            if (officialStemText) {
                                q.text = officialStemText;
                            }
                        });
                    }
                });
            }
        }

        let subjectProfile: SubjectProfile = resolveSubjectProfile({
            detectedSubject: cacheData.subjectProfileKey,
            subject: parsedCustomScheme?.examDetails?.subject || officialPaperDoc?.metadata?.subject || officialPaperDoc?.subject,
            paperCode: parsedCustomScheme?.examDetails?.paperCode || officialPaperDoc?.metadata?.exam_code || officialPaperDoc?.paperCode || options.paperTitle,
            paperTitle: options.paperTitle,
            customText: options.paperTitle
        });

        const individualQuestions = extractQuestionsFromClassification(classificationResult, standardizedPages[0]?.originalFileName);
        if (targetQNum && individualQuestions.length > 0) {
            const dbQObj = getOfficialQuestionFromDoc(officialPaperDoc, targetQNum);
            const officialStemText = dbQObj?.questionText || dbQObj?.question_text || dbQObj?.text || '';
            individualQuestions.forEach(iq => {
                iq.questionNumber = targetQNum;
                if (officialStemText) iq.text = officialStemText;
            });
        }

        let effectiveCustomScheme = parsedCustomScheme || (!options.paperTitle ? cacheData?.parsedCustomScheme : undefined);
        const effectiveRemarkPaperTitle =
            options.paperTitle ||
            (!effectiveCustomScheme && cacheData?.markingSource?.type === 'official' ? cacheData.markingSource.label : null);
        if (effectiveCustomScheme && effectiveCustomScheme.questions) {
            const msResolution = await resolveDuplicateMarkSchemeMapping(
                individualQuestions,
                effectiveCustomScheme,
                { tracker: usageTracker, model: 'fast' }
            );
            if (msResolution.didResolve) {
                effectiveCustomScheme = msResolution.resolvedMarkingScheme;
            }
        }

        const orchestrationResult = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
            individualQuestions,
            classificationResult,
            effectiveRemarkPaperTitle || null,
            effectiveCustomScheme,
            subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
            subjectProfile
        );

        const markingSchemesMap = orchestrationResult.markingSchemesMap;
        const detectionResults = orchestrationResult.detectionResults;
        classificationResult = orchestrationResult.updatedClassificationResult;

        // 📚 [AUTO-CATALOG REMARK]: Persist uploaded official mark schemes to Firestore
        // in the background (completeness-gated & duplicate-safe, same as main pipeline).
        if (parsedCustomScheme && !targetQNum && !parsedCustomScheme._isScopedPartialParse) {
            import('./MarkingSchemeParserService.js')
                .then(({ MarkingSchemeParserService }) => {
                    const questionsSnapshot = (individualQuestions || []).map((q: any) => ({
                        questionNumber: q.questionNumber,
                        text: q.text || q.questionText || '',
                        parentText: q.parentText || ''
                    }));
                    void MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
                        parsedScheme: parsedCustomScheme,
                        extractedQuestions: questionsSnapshot,
                        paperStatedTotal: null,
                        isUnofficialOrPracticePaper: false,
                        hasSeparateOfficialSchemeUpload: true,
                        auditContext: {
                            userId: options.userId || 'anonymous',
                            sessionId: resolvedSessionId,
                            sourceFileName: options.uploadedSchemeFiles?.[0]?.originalName
                        }
                    });
                })
                .catch((err) => {
                    console.warn('⚠️ [AUTO-CATALOG REMARK] Background auto-catalog dispatch failed:', err);
                });
        }

        const firstMatch = detectionResults.find((dr: any) => dr?.detectionResult?.found && dr?.detectionResult?.match)?.detectionResult?.match;
        if (firstMatch) {
            const dbResolvedProfile = resolveSubjectProfile({
                detectedSubject: cacheData.subjectProfileKey,
                subject: firstMatch.subject || firstMatch.qualification,
                paperCode: firstMatch.paperCode || firstMatch.examCode || options.paperTitle,
                paperTitle: firstMatch.paperTitle || options.paperTitle
            });
            if (dbResolvedProfile.key !== subjectProfile.key) {
                subjectProfile = dbResolvedProfile;
            }
        }

        // CRITICAL: Attach subjectProfile to every entry in markingSchemesMap so LoR vs M1/A1/B1 prompts work properly!
        if (markingSchemesMap && markingSchemesMap.size > 0) {
            for (const schemeEntry of markingSchemesMap.values()) {
                if (schemeEntry && typeof schemeEntry === 'object') {
                    schemeEntry.subjectProfile = subjectProfile;
                    if (schemeEntry.questionMarks && typeof schemeEntry.questionMarks === 'object') {
                        schemeEntry.questionMarks.subjectProfile = subjectProfile;
                    }
                }
            }
        }

        // 3. Run Fast Marking & Output Generation (marking -> generating_output)
        progressCallback(createProgressData(2, 'Re-marking with official marking scheme...', REMARK_STEPS));

        const pageDimensionsMap = new Map<number, { width: number; height: number }>();
        standardizedPages.forEach(p => {
            if (p.width && p.height) pageDimensionsMap.set(p.pageIndex, { width: p.width, height: p.height });
        });

        // Attach classificationResult to allPagesOcrData pages so createMarkingTasksFromClassification links lines properly
        allPagesOcrData.forEach(page => {
            const matches = allClassificationResults.filter((r: any) => r.pageIndex === page.pageIndex);
            if (matches.length > 0) {
                (page as any).classificationResult = {
                    questions: matches.flatMap((m: any) => m.result?.questions || m.questions || [])
                };
            }
        });

        const markingTasks = createMarkingTasksFromClassification(
            classificationResult,
            allPagesOcrData,
            markingSchemesMap,
            pageDimensionsMap,
            standardizedPages,
            allClassificationResults,
            []
        );

        const selectedTier = (options.model && options.model !== 'auto') ? options.model : getDefaultModel();
        const actualModel = selectedTier;

        // Preserve original student instruction and merge any new re-mark instruction on top (latest wins)
        const cachedCustomText = typeof cacheData?.customText === 'string' && cacheData.customText.trim()
            ? cacheData.customText.trim()
            : undefined;
        let sessionOrigInstruction: string | undefined;
        if (!cachedCustomText) {
            try {
                const sessionSnapForText = await db.collection('unifiedSessions').doc(resolvedSessionId).get();
                const sessionMsgs: any[] = sessionSnapForText.exists ? (sessionSnapForText.data()?.messages || []) : [];
                const origUserMsg = sessionMsgs.find((m: any) => m?.role === 'user' && typeof m?.content === 'string' && m.content.trim());
                const candidate = origUserMsg?.content?.trim() || '';
                if (candidate && !/^I have uploaded \d+ file\(s\) for marking\.?$/i.test(candidate)) {
                    sessionOrigInstruction = candidate;
                }
            } catch {
                // Non-fatal: continue without customText fallback
            }
        }
        const basePriorInstruction = cachedCustomText || sessionOrigInstruction;
        const incomingRemarkInstruction = typeof options.customText === 'string' && options.customText.trim()
            ? options.customText.trim()
            : undefined;
        const resolvedCustomText: string | undefined =
            incomingRemarkInstruction && basePriorInstruction && incomingRemarkInstruction !== basePriorInstruction
                ? `${incomingRemarkInstruction}\n(Earlier session instruction: ${basePriorInstruction})`
                : (incomingRemarkInstruction || basePriorInstruction);
        const remarkInstructionProfile = resolvedCustomText
            ? {
                ...(cacheData?.userInstructionProfile || {}),
                ...extractDeterministicInstructionProfile(resolvedCustomText),
                sanitizedRawInstruction: resolvedCustomText,
                scope: cacheData?.userInstructionProfile?.scope || null
            }
            : (cacheData?.userInstructionProfile || null);

        const { PROCESSING_CONSTANTS } = await import('../../config/constants.js');
        const REMARK_CONCURRENCY = PROCESSING_CONSTANTS.CONCURRENCY_LIMIT;
        const orderedResults: any[] = new Array(markingTasks.length);
        let nextTaskIdx = 0;

        const runWorker = async () => {
            while (nextTaskIdx < markingTasks.length) {
                const currentIdx = nextTaskIdx++;
                const task = markingTasks[currentIdx];
                const mockRes = {
                    write: (data: string) => {
                        if (data.startsWith('data: ')) {
                            try {
                                const parsed = JSON.parse(data.substring(6));
                                progressCallback(parsed);
                            } catch (e) {}
                        }
                    }
                } as any;
                const result = await executeMarkingForQuestion(
                    task,
                    mockRes,
                    resolvedSessionId,
                    actualModel as ModelType,
                    allPagesOcrData,
                    usageTracker,
                    resolvedCustomText,
                    undefined,
                    { profile: remarkInstructionProfile }
                );
                if (!result.studentWork) {
                    result.studentWork = task.classificationStudentWork || task.formattedOcrText || '';
                }
                if (!result.classificationBlocks && task.classificationBlocks) {
                    result.classificationBlocks = task.classificationBlocks;
                }
                if (task.questionText && !result.questionText) {
                    result.questionText = task.questionText;
                }
                if (task.databaseQuestionText && !result.databaseQuestionText) {
                    result.databaseQuestionText = task.databaseQuestionText;
                }
                orderedResults[currentIdx] = result;
            }
        };

        const workerCount = Math.min(REMARK_CONCURRENCY, Math.max(1, markingTasks.length));
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        const allQuestionResults: any[] = orderedResults.filter(Boolean);

        progressCallback(createProgressData(3, 'Updating grade boundaries & annotations...', REMARK_STEPS));

        const dummyFiles: any[] = standardizedPages.map((p, idx) => ({
            originalname: p.originalFileName || `page-${idx + 1}.jpg`,
            buffer: Buffer.from(p.imageData.replace(/^data:image\/[a-z]+;base64,/, ''), 'base64'),
            size: p.imageData.length
        }));

        let detectedQuestionForGrade: any = undefined;
        if (markingSchemesMap && markingSchemesMap.size > 0) {
            const allSchemes = Array.from(markingSchemesMap.values());
            const firstSchemeEntry = allSchemes.find((s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match) || allSchemes[0];
            detectedQuestionForGrade = firstSchemeEntry?.questionDetection || undefined;
        }

        const { overallScore: preRemarkOverall, totalPossibleScore: preRemarkTotal } = calculateOverallScore(allQuestionResults);
        const isRemarkModifiedPaper = detectionResults?.some((r: any) => r.detectionResult?.isModifiedQuestion === true) || false;
        const remarkValidDetection = detectionResults?.find((r: any) => {
            const m = r?.detectionResult?.match;
            return r?.detectionResult?.found === true && m?.board && m.board !== 'Unknown' && m.board !== 'N/A' && m?.paperCode !== 'Generic Question';
        });
        const remarkFirstDetection = remarkValidDetection?.detectionResult?.match || detectionResults?.[0]?.detectionResult?.match || {};
        const isRemarkPastPaper = Boolean(
            remarkFirstDetection.board &&
            remarkFirstDetection.board !== 'Unknown' &&
            detectionResults?.some((r: any) => r.detectionResult?.found === true)
        );

        const gradeResult = await GradeBoundaryService.calculateGradeWithOrchestration(
            preRemarkOverall,
            preRemarkTotal,
            detectedQuestionForGrade,
            markingSchemesMap
        );

        const remarkMetaPageGradeText =
            isRemarkPastPaper &&
            !isRemarkModifiedPaper &&
            gradeResult.grade &&
            gradeResult.grade !== 'Partial Paper' &&
            gradeResult.grade !== 'N/A'
                ? gradeResult.grade
                : undefined;

        const {
            finalAnnotatedOutput,
            overallScore,
            totalPossibleScore,
            overallScoreText,
            updatedQuestionResults,
            sortedStandardizedPages
        } = await MarkingOutputService.generateOutput(
            standardizedPages,
            allQuestionResults,
            classificationResult,
            allClassificationResults,
            allPagesOcrData,
            dummyFiles,
            resolvedSessionId,
            { userId: options.userId, gradeText: remarkMetaPageGradeText },
            markingSchemesMap,
            progressCallback,
            REMARK_STEPS
        );

        const remarkMarkingSource = parsedCustomScheme
            ? {
                type: 'user_uploaded' as const,
                label: options.uploadedSchemeFiles?.[0]?.originalName || 'Your Mark Scheme',
                ...(options.uploadedSchemeFiles?.[0]?.originalName ? { fileName: options.uploadedSchemeFiles[0].originalName } : {})
            }
            : (options.paperTitle
                ? { type: 'official' as const, label: options.paperTitle }
                : (cacheData?.markingSource || undefined));

        const richMarkingContext = await ChatContextBuilder.buildMarkingContext({
            allQuestionResults: updatedQuestionResults,
            questionDetection: detectionResults?.[0] || null,
            markingSchemesMap,
            detectionResults,
            overallScore: {
                awardedMarks: overallScore,
                totalMarks: totalPossibleScore,
                percentage: totalPossibleScore > 0 ? Math.round((overallScore / totalPossibleScore) * 100) : 0,
                scoreText: overallScoreText
            },
            gradeBoundaryResult: gradeResult,
            standardizedPages: sortedStandardizedPages,
            initialUserInstruction: resolvedCustomText,
            userInstructionProfile: remarkInstructionProfile,
            markingSource: remarkMarkingSource
        });

        // Persist updated customText, userInstructionProfile, markingSource & parsedCustomScheme for subsequent re-marks
        if (resolvedCustomText || remarkMarkingSource || effectiveCustomScheme) {
            void db.collection('unifiedSessions').doc(resolvedSessionId).collection('pipelineCache').doc('latest').set(
                {
                    ...(resolvedCustomText ? { customText: resolvedCustomText } : {}),
                    ...(remarkInstructionProfile ? { userInstructionProfile: remarkInstructionProfile } : {}),
                    ...(remarkMarkingSource ? { markingSource: remarkMarkingSource } : {}),
                    ...(parsedCustomScheme && JSON.stringify(parsedCustomScheme).length < 400000 ? { parsedCustomScheme } : {}),
                    updatedAt: new Date().toISOString()
                },
                { merge: true }
            ).catch(() => {});
        }

        // 4. Update Session In-Place using SessionManagementService.createAIMessageForDatabase
        const sessionRef = db.collection('unifiedSessions').doc(resolvedSessionId);
        const sessionSnap = await sessionRef.get();
        if (!sessionSnap.exists) {
            throw new Error(`Unified session ${resolvedSessionId} not found`);
        }
        const sessionDoc = sessionSnap.data() as any;
        const existingMessages: any[] = Array.isArray(sessionDoc.messages)
            ? [...sessionDoc.messages]
            : Array.isArray(sessionDoc.unifiedMessages)
                ? [...sessionDoc.unifiedMessages]
                : [];

        let assistantIndex = -1;
        for (let i = existingMessages.length - 1; i >= 0; i--) {
            if (existingMessages[i].role === 'assistant') {
                assistantIndex = i;
                break;
            }
        }

        const preservedAiMessageId = assistantIndex >= 0
            ? existingMessages[assistantIndex].id
            : (options.aiMessageId || `ai-${Date.now()}`);

        const stepTimings: any = {};
        const dbAiMessage = await SessionManagementService.createAIMessageForDatabase({
            allQuestionResults: updatedQuestionResults,
            finalAnnotatedOutput,
            files: dummyFiles as any,
            actualModel,
            startTime,
            markingSchemesMap,
            detectionResults,
            globalQuestionText: classificationResult?.questions?.[0]?.text || '',
            resolvedAIMessageId: preservedAiMessageId,
            studentScore: {
                totalMarks: totalPossibleScore,
                awardedMarks: overallScore,
                scoreText: overallScoreText
            },
            grade: gradeResult.grade,
            predictedGrade: gradeResult.predictedGrade,
            gradeBoundaryType: gradeResult.boundaryType,
            gradeBoundaries: gradeResult.boundaries,
            markingContext: richMarkingContext,
            usageTracker,
            stepTimings,
            standardizedPages: sortedStandardizedPages,
            customText: resolvedCustomText
        });

        (dbAiMessage as any).suggestedFollowUps = await getSuggestedFollowUps();
        (dbAiMessage as any).requiresMarkingScheme = false;
        (dbAiMessage as any).timestamp = new Date().toISOString();

        (dbAiMessage as any).questionResponses = updatedQuestionResults.map(qr => ({
            questionNumber: String(qr.questionNumber || ''),
            questionText: qr.questionText || '',
            markingScheme: qr.markingScheme || '',
            score: qr.score,
            annotations: Array.isArray(qr.annotations)
                ? [...qr.annotations].sort((a, b) => {
                    const subDiff = getQuestionSortValue(a.subQuestion) - getQuestionSortValue(b.subQuestion);
                    if (subDiff !== 0) return subDiff;
                    const pageDiff = Number(a.pageIndex ?? 0) - Number(b.pageIndex ?? 0);
                    if (pageDiff !== 0) return pageDiff;
                    return Number(a.bbox?.[1] ?? 0) - Number(b.bbox?.[1] ?? 0);
                })
                : qr.annotations,
            studentWork: qr.studentWork,
            pageIndex: qr.pageIndex,
            overallPerformanceSummary: qr.overallPerformanceSummary || qr.feedback,
            ...((qr as any).subQuestionRubrics ? { subQuestionRubrics: (qr as any).subQuestionRubrics } : {})
        })).sort((a, b) => getQuestionSortValue(a.questionNumber) - getQuestionSortValue(b.questionNumber));

        if (assistantIndex >= 0) {
            existingMessages[assistantIndex] = dbAiMessage;
        } else {
            existingMessages.push(dbAiMessage);
        }

        // Attach uploaded custom marking scheme thumbnails/PDFs onto the session's user message
        // so the chat UI displays both the original student paper and the attached mark scheme.
        if (Array.isArray(options.uploadedSchemeFiles) && options.uploadedSchemeFiles.length > 0) {
            try {
                let targetUserIdx = -1;
                const searchEnd = assistantIndex >= 0 ? assistantIndex - 1 : existingMessages.length - 1;
                for (let i = searchEnd; i >= 0; i--) {
                    if (existingMessages[i]?.role === 'user') {
                        targetUserIdx = i;
                        break;
                    }
                }
                if (targetUserIdx >= 0) {
                    const { ImageStorageService } = await import('../imageStorageService.js');
                    const userMsg = { ...existingMessages[targetUserIdx] };
                    const existingImages: any[] = Array.isArray(userMsg.imageDataArray)
                        ? [...userMsg.imageDataArray]
                        : [];
                    const existingPdfs: any[] = Array.isArray(userMsg.pdfContexts)
                        ? [...userMsg.pdfContexts]
                        : [];

                    const uploadedEntries = await Promise.all(
                        options.uploadedSchemeFiles.map(async (f, idx) => {
                            const name = f.originalName || `marking-scheme-${idx + 1}.png`;
                            const isPdf = f.mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf');
                            const rawB64 = f.base64Data.includes(',') ? f.base64Data.split(',')[1] : f.base64Data;
                            const fileSize = Buffer.byteLength(rawB64, 'base64');
                            try {
                                const url = isPdf
                                    ? await ImageStorageService.uploadPdf(
                                        f.base64Data,
                                        options.userId || 'anonymous',
                                        resolvedSessionId,
                                        name
                                    )
                                    : await ImageStorageService.uploadImage(
                                        f.base64Data,
                                        options.userId || 'anonymous',
                                        resolvedSessionId,
                                        'original',
                                        name
                                    );
                                return { isPdf, url, originalFileName: name, fileSize };
                            } catch (uploadErr) {
                                console.warn(`⚠️ [REMARK] Failed to upload scheme thumbnail "${name}":`, uploadErr);
                                return null;
                            }
                        })
                    );

                    const existingImgNames = new Set(existingImages.map((img: any) => String(img?.originalFileName || '').toLowerCase()));
                    const existingPdfNames = new Set(existingPdfs.map((pdf: any) => String(pdf?.originalFileName || '').toLowerCase()));
                    let addedCount = 0;

                    for (const entry of uploadedEntries) {
                        if (!entry || !entry.url) continue;
                        const lowerName = entry.originalFileName.toLowerCase();
                        if (entry.isPdf) {
                            if (!existingPdfNames.has(lowerName)) {
                                existingPdfs.push({
                                    url: entry.url,
                                    originalFileName: entry.originalFileName,
                                    fileSize: entry.fileSize
                                });
                                existingPdfNames.add(lowerName);
                                addedCount++;
                            }
                        } else {
                            if (!existingImgNames.has(lowerName)) {
                                existingImages.push({
                                    url: entry.url,
                                    originalFileName: entry.originalFileName,
                                    fileSize: entry.fileSize,
                                    pageIndex: existingImages.length
                                });
                                existingImgNames.add(lowerName);
                                addedCount++;
                            }
                        }
                    }

                    if (addedCount > 0) {
                        if (existingImages.length > 0) userMsg.imageDataArray = existingImages;
                        if (existingPdfs.length > 0) userMsg.pdfContexts = existingPdfs;
                        if (typeof userMsg.content === 'string' && /^I have uploaded \d+ file\(s\) for marking\.$/i.test(userMsg.content.trim())) {
                            const totalFiles = existingImages.length + existingPdfs.length;
                            userMsg.content = `I have uploaded ${totalFiles} file(s) for marking.`;
                        }
                        existingMessages[targetUserIdx] = userMsg;
                    }
                }
            } catch (schemeThumbErr) {
                console.warn('⚠️ [REMARK] Non-fatal error attaching scheme thumbnails to user message:', schemeThumbErr);
            }
        }

        const { generateSessionTitleFromDetectionResults } = await import('./questionDetectionService.js');
        const finalSessionTitle = detectionResults && detectionResults.length > 0
            ? generateSessionTitleFromDetectionResults(detectionResults, 'Marking')
            : `${options.paperTitle || 'Custom Mark Scheme'}${targetQNum ? ` Q${targetQNum}` : ''}`;

        const updatedSessionFields: any = {
            title: finalSessionTitle,
            sessionTitle: finalSessionTitle,
            messageType: 'Marking',
            usageMode: 'marking',
            isPastPaper: Boolean(options.paperTitle),
            studentScore: dbAiMessage.studentScore,
            detectedQuestion: dbAiMessage.detectedQuestion,
            messages: existingMessages,
            unifiedMessages: existingMessages,
            updatedAt: new Date().toISOString(),
            lastMessagePreview: {
                content: dbAiMessage.content,
                role: 'assistant',
                timestamp: dbAiMessage.timestamp
            }
        };

        await sessionRef.set(updatedSessionFields, { merge: true });

        const unifiedSessionPayload = {
            ...sessionDoc,
            ...updatedSessionFields,
            id: resolvedSessionId,
            sessionId: resolvedSessionId,
            messages: existingMessages
        };

        import('../subjectMarkingResultService.js').then(({ persistMarkingResultToSubject }) => {
            persistMarkingResultToSubject(unifiedSessionPayload, dbAiMessage).catch(() => {});
        }).catch(() => {});

        const finalOutput = {
            success: true,
            submissionId: resolvedSessionId,
            sessionId: resolvedSessionId,
            sessionTitle: finalSessionTitle,
            unifiedSession: unifiedSessionPayload,
            aiMessage: dbAiMessage,
            annotatedOutput: finalAnnotatedOutput,
            outputFormat: 'images',
            results: updatedQuestionResults,
            metadata: {
                totalQuestions: updatedQuestionResults.length,
                totalScore: overallScore,
                maxScore: totalPossibleScore,
                processingTime: (Date.now() - startTime) / 1000
            },
            processingStats: {
                modelUsed: actualModel,
                totalMarks: totalPossibleScore,
                awardedMarks: overallScore,
                questionCount: updatedQuestionResults.length
            }
        };

        progressCallback({ type: 'complete', result: finalOutput });
        return finalOutput;
    }
}
