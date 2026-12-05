import { jest } from '@jest/globals';
import { assertNoEarlyMultiCoverPdf } from '../services/marking/MarkingPipelineService.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import { CatalogCompletenessValidator } from '../services/marking/catalog/CatalogCompletenessValidator.js';
import { lookupCatalogedOfficialSchemeIfEligible } from '../services/marking/PreFlightRules.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import type { StandardizedPage } from '../types/markingRouter.js';
import type { GeometryAnalysisResult } from '../services/marking/ImageGeometryService.js';

function makeStdPage(overrides: Partial<StandardizedPage> & { _sourceIndex?: number; _rawPageIndex?: number } = {}): StandardizedPage {
    return {
        pageIndex: 0,
        imageData: 'data:image/jpeg;base64,/9j/4AAQ',
        originalFileName: 'paper.pdf',
        mimeType: 'image/jpeg',
        width: 1000,
        height: 1400,
        fileSize: 1024,
        ...overrides,
    } as StandardizedPage;
}

function makeGeo(overrides: Partial<GeometryAnalysisResult> = {}): GeometryAnalysisResult {
    return {
        visual_observations: 'Exam page',
        is_acceptable_quality: true,
        rejection_reason: '',
        needs_rotation: 0,
        is_two_page_spread: false,
        page_layout: '1x1',
        unsupported_layout_reason: '',
        is_marking_scheme: false,
        is_supported_doc: false,
        detected_subject: 'UNSUPPORTED_SUBJECT',
        unsupported_subject_name: 'Economics',
        exam_board: 'Pearson Edexcel',
        paper_code_hint: 'WEC11/01',
        exam_series: '',
        paper_total_marks_hint: null,
        is_cover_page: false,
        is_reference_insert: false,
        has_handwriting: false,
        has_printed_questions: true,
        booklet_page_number: null,
        first_question_number: null,
        is_unofficial_or_practice_paper: false,
        unofficial_reason: '',
        evidence_text_snippet: '',
        ...overrides,
    };
}

function makePdfFile(originalname: string): Express.Multer.File {
    return {
        fieldname: 'files',
        originalname,
        encoding: '7bit',
        mimetype: 'application/pdf',
        size: 1024,
        buffer: Buffer.from('%PDF-1.4\n'),
        stream: null as any,
        destination: '',
        filename: originalname,
        path: '',
    };
}

describe('Production Fixes: Source Booklet Cover, Student+Blank QP Bucketing, and Series-Strict DB Lookup', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('1. assertNoEarlyMultiCoverPdf — Source Booklet / Insert tolerance', () => {
        it('allows a 24-page Edexcel IAL Economics PDF when page 22 (index 21) is the same-paper Source Booklet cover', () => {
            const pages = Array.from({ length: 24 }, (_, idx) =>
                makeStdPage({
                    pageIndex: idx,
                    _sourceIndex: 0,
                    _rawPageIndex: idx,
                    originalFileName: 'Economics AS Level June 2025.pdf',
                })
            );
            // Even when LLM mistakenly sets is_cover_page: true and is_reference_insert: false on index 21
            const geos = pages.map((_, idx) => {
                if (idx === 0) {
                    return makeGeo({
                        is_cover_page: true,
                        paper_code_hint: 'WEC11/01',
                        exam_series: 'May 2025',
                        has_printed_questions: false,
                    });
                }
                if (idx === 21) {
                    return makeGeo({
                        is_cover_page: true,
                        is_reference_insert: false,
                        paper_code_hint: 'WEC11/01',
                        exam_series: 'May 2025',
                        has_printed_questions: false,
                        has_handwriting: false,
                    });
                }
                if (idx >= 22) {
                    return makeGeo({
                        is_reference_insert: true,
                        has_printed_questions: false,
                        has_handwriting: false,
                    });
                }
                return makeGeo({ has_handwriting: true, has_printed_questions: true });
            });

            expect(() =>
                assertNoEarlyMultiCoverPdf({ standardizedPages: pages, geometryResults: geos })
            ).not.toThrow();
        });

        it('ignores a second cover page explicitly marked is_reference_insert or describing a Source Booklet', () => {
            const pages = Array.from({ length: 16 }, (_, idx) =>
                makeStdPage({ pageIndex: idx, _sourceIndex: 0, originalFileName: 'econ.pdf' })
            );
            const geos = pages.map((_, idx) =>
                makeGeo({
                    is_cover_page: idx === 0 || idx === 12,
                    visual_observations: idx === 12 ? 'Pearson Edexcel Source Booklet cover page' : 'Exam page',
                    has_printed_questions: idx > 0 && idx < 12,
                })
            );

            expect(() =>
                assertNoEarlyMultiCoverPdf({ standardizedPages: pages, geometryResults: geos })
            ).not.toThrow();
        });

        it('still rejects a genuinely combined multi-paper PDF with different paper codes or years', () => {
            const pages = Array.from({ length: 20 }, (_, idx) =>
                makeStdPage({ pageIndex: idx, _sourceIndex: 0, originalFileName: 'combined.pdf' })
            );
            const geos = pages.map((_, idx) =>
                makeGeo({
                    is_cover_page: idx === 0 || idx === 10,
                    paper_code_hint: idx < 10 ? 'WEC11/01' : 'WEC12/01',
                    exam_series: 'May 2025',
                    has_handwriting: idx !== 0 && idx !== 10,
                })
            );

            let caught: any;
            try {
                assertNoEarlyMultiCoverPdf({ standardizedPages: pages, geometryResults: geos });
            } catch (e) {
                caught = e;
            }
            expect(caught).toBeInstanceOf(UserFacingError);
            expect(caught.code).toBe('COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED');
        });
    });

    describe('2. PaperSplitterService.splitIntoPaperBuckets — Student Script PDF + Blank Reference QP PDF', () => {
        it('drops a redundant blank Reference QP PDF when student PDF already has printed questions + handwriting, allowing 1 MS to pair cleanly', () => {
            const studentPages = Array.from({ length: 24 }, (_, idx) =>
                makeStdPage({
                    pageIndex: idx,
                    _sourceIndex: 0,
                    _rawPageIndex: idx,
                    originalFileName: 'Economics AS Level June 2025.pdf',
                })
            );
            const blankQpPages = Array.from({ length: 32 }, (_, idx) =>
                makeStdPage({
                    pageIndex: 24 + idx,
                    _sourceIndex: 1,
                    _rawPageIndex: 24 + idx,
                    originalFileName: 'WEC11_01_que_20250508.pdf',
                })
            );
            const allPages = [...studentPages, ...blankQpPages];
            const allGeos = [
                ...studentPages.map((_, idx) =>
                    makeGeo({
                        is_cover_page: idx === 0,
                        paper_code_hint: 'WEC11/01',
                        exam_series: idx === 0 ? 'May 2025' : '',
                        has_handwriting: idx > 0 && idx < 21,
                        has_printed_questions: idx > 0 && idx < 21,
                    })
                ),
                ...blankQpPages.map((_, idx) =>
                    makeGeo({
                        is_cover_page: idx === 0,
                        paper_code_hint: 'WEC11/01',
                        exam_series: idx === 0 ? 'May 2025' : '',
                        has_handwriting: false,
                        has_printed_questions: idx > 0,
                    })
                ),
            ];
            const msFile = makePdfFile('IAL_ECONOMICS_2025_June_U1_MS.pdf');

            const buckets = PaperSplitterService.splitIntoPaperBuckets({
                standardizedPages: allPages,
                lightweightPages: allPages,
                geometryResults: allGeos,
                interceptedSchemeImages: [],
                deferredSchemePdfFiles: [msFile],
                files: [
                    makePdfFile('Economics AS Level June 2025.pdf'),
                    makePdfFile('WEC11_01_que_20250508.pdf'),
                    msFile,
                ],
            });

            expect(buckets).toHaveLength(1);
            expect(buckets[0].standardizedPages).toHaveLength(24);
            expect(buckets[0].deferredSchemePdfFiles).toHaveLength(1);
            expect(buckets[0].deferredSchemePdfFiles[0].originalname).toBe('IAL_ECONOMICS_2025_June_U1_MS.pdf');
            expect(buckets[0].paperCodeHint).toBe('WEC11/01');
        });

        it('merges 1 blank Reference QP PDF + 1 handwritten answers-only PDF (0 printed questions) into 1 bucket', () => {
            const blankQpPages = Array.from({ length: 10 }, (_, idx) =>
                makeStdPage({
                    pageIndex: idx,
                    _sourceIndex: 0,
                    originalFileName: 'WEC11_01_que_20250508.pdf',
                })
            );
            const answersOnlyPages = Array.from({ length: 6 }, (_, idx) =>
                makeStdPage({
                    pageIndex: 10 + idx,
                    _sourceIndex: 1,
                    originalFileName: 'student_lined_answers.pdf',
                })
            );
            const allPages = [...blankQpPages, ...answersOnlyPages];
            const allGeos = [
                ...blankQpPages.map((_, idx) =>
                    makeGeo({
                        is_cover_page: idx === 0,
                        paper_code_hint: 'WEC11/01',
                        has_handwriting: false,
                        has_printed_questions: idx > 0,
                    })
                ),
                ...answersOnlyPages.map(() =>
                    makeGeo({
                        is_cover_page: false,
                        paper_code_hint: '',
                        has_handwriting: true,
                        has_printed_questions: false,
                    })
                ),
            ];
            const msFile = makePdfFile('IAL_ECONOMICS_2025_June_U1_MS.pdf');

            const buckets = PaperSplitterService.splitIntoPaperBuckets({
                standardizedPages: allPages,
                lightweightPages: allPages,
                geometryResults: allGeos,
                interceptedSchemeImages: [],
                deferredSchemePdfFiles: [msFile],
                files: [
                    makePdfFile('WEC11_01_que_20250508.pdf'),
                    makePdfFile('student_lined_answers.pdf'),
                    msFile,
                ],
            });

            expect(buckets).toHaveLength(1);
            expect(buckets[0].standardizedPages).toHaveLength(16);
            expect(buckets[0].deferredSchemePdfFiles).toHaveLength(1);
        });

        it('does NOT drop a blank PDF if it belongs to a different paper code (e.g. WEC11/01 vs WEC12/01)', () => {
            const p1Pages = Array.from({ length: 4 }, (_, idx) =>
                makeStdPage({ pageIndex: idx, _sourceIndex: 0, originalFileName: 'WEC11_01.pdf' })
            );
            const p2Pages = Array.from({ length: 4 }, (_, idx) =>
                makeStdPage({ pageIndex: 4 + idx, _sourceIndex: 1, originalFileName: 'WEC12_01.pdf' })
            );
            const allPages = [...p1Pages, ...p2Pages];
            const allGeos = [
                ...p1Pages.map((_, idx) =>
                    makeGeo({ is_cover_page: idx === 0, paper_code_hint: 'WEC11/01', has_handwriting: idx > 0, has_printed_questions: idx > 0 })
                ),
                ...p2Pages.map((_, idx) =>
                    makeGeo({ is_cover_page: idx === 0, paper_code_hint: 'WEC12/01', has_handwriting: false, has_printed_questions: idx > 0 })
                ),
            ];

            const buckets = PaperSplitterService.splitIntoPaperBuckets({
                standardizedPages: allPages,
                lightweightPages: allPages,
                geometryResults: allGeos,
                interceptedSchemeImages: [],
                deferredSchemePdfFiles: [],
                files: [makePdfFile('WEC11_01.pdf'), makePdfFile('WEC12_01.pdf')],
            });

            expect(buckets).toHaveLength(2);
        });
    });

    describe('3. lookupCatalogedOfficialSchemeIfEligible — Series-strict DB matching', () => {
        it('does NOT match a Summer 2022 DB mark scheme when cover page geometry explicitly has exam_series "May 2025"', async () => {
            const qds = QuestionDetectionService.getInstance();
            jest.spyOn(qds, 'getMarkingSchemesList').mockResolvedValue([
                {
                    id: 'edexcel-wec11-01-summer-2022',
                    examDetails: {
                        board: 'Pearson Edexcel',
                        paperCode: 'WEC11/01',
                        subject: 'Economics',
                        exam_series: 'Summer 2022',
                        isOfficial: true,
                    },
                    questions: { '1': { questionNumber: '1', marks: [{ mark: '1', answer: 'A' }] } },
                },
            ] as any);
            jest.spyOn(qds, 'getExamPapersList').mockResolvedValue([]);

            const geos = [
                makeGeo({
                    is_cover_page: true,
                    paper_code_hint: 'WEC11/01',
                    exam_series: 'May 2025',
                    has_printed_questions: false,
                }),
                makeGeo({
                    paper_code_hint: 'WEC11/01',
                    exam_series: '',
                    evidence_text_snippet: 'Figure 1 Average world price March 2023 and March 2024 shipping container',
                }),
            ];

            const res = await lookupCatalogedOfficialSchemeIfEligible({
                geometryResults: geos,
                unsupportedPages: geos,
                distinctUnsupportedSubjects: ['Economics'],
                fileNames: ['Economics AS Level June 2025.pdf'],
                allowAllSubjects: true,
            });

            expect(res.catalogedScheme).toBeNull();
        });

        it('matches the Summer 2025 DB mark scheme when exam_series is "May 2025" and Summer 2025 exists in DB', async () => {
            const qds = QuestionDetectionService.getInstance();
            jest.spyOn(qds, 'getMarkingSchemesList').mockResolvedValue([
                {
                    id: 'edexcel-wec11-01-summer-2022',
                    examDetails: {
                        board: 'Pearson Edexcel',
                        paperCode: 'WEC11/01',
                        subject: 'Economics',
                        exam_series: 'Summer 2022',
                        isOfficial: true,
                    },
                    questions: { '1': { questionNumber: '1', marks: [{ mark: '1', answer: 'A' }] } },
                },
                {
                    id: 'edexcel-wec11-01-summer-2025',
                    examDetails: {
                        board: 'Pearson Edexcel',
                        paperCode: 'WEC11/01',
                        subject: 'Economics',
                        exam_series: 'Summer 2025',
                        isOfficial: true,
                    },
                    questions: { '1': { questionNumber: '1', marks: [{ mark: '1', answer: 'A' }] } },
                },
            ] as any);

            const geos = [
                makeGeo({
                    is_cover_page: true,
                    paper_code_hint: 'WEC11/01',
                    exam_series: 'May 2025',
                    has_printed_questions: false,
                }),
            ];

            const res = await lookupCatalogedOfficialSchemeIfEligible({
                geometryResults: geos,
                unsupportedPages: geos,
                distinctUnsupportedSubjects: ['Economics'],
                fileNames: ['Economics AS Level June 2025.pdf'],
                allowAllSubjects: true,
            });

            expect(res.catalogedScheme).not.toBeNull();
            expect(res.catalogedScheme.id).toBe('edexcel-wec11-01-summer-2025');
        });
    });

    describe('4. PaperSplitterService.assertSinglePaperClassification — Edexcel Section C overview + Section D choice answer box', () => {
        it('allows Section C multi-part overview page (12a-12e) followed by reprinted 12(a) answer page AND Section D choice box answer page (Q13)', () => {
            const classificationResults = [
                {
                    pageIndex: 11,
                    result: {
                        category: 'questionOnly',
                        questions: [
                            {
                                questionNumber: '12a',
                                text: "Define the term 'public good' (Extract A, line 13)",
                                studentWork: '',
                            },
                            {
                                questionNumber: '12b',
                                text: 'With reference to Figure 1 and Extract A, analyse two factors that caused the average world price of transporting goods in shipping containers to rise rapidly.',
                                studentWork: '',
                            },
                            {
                                questionNumber: '12c',
                                text: 'With reference to Extract B, explain the difference between price inelastic supply and price elastic supply.',
                                studentWork: '',
                            },
                        ],
                    },
                },
                {
                    pageIndex: 12,
                    result: {
                        category: 'questionAnswer',
                        questions: [
                            {
                                questionNumber: '12a',
                                text: "12 (a) Define the term 'public good' (Extract A, line 13)",
                                studentWork: 'Public goods are non-rival and non-excludable...',
                            },
                        ],
                    },
                },
                {
                    pageIndex: 18,
                    result: {
                        category: 'questionOnly',
                        questions: [
                            {
                                questionNumber: '13',
                                text: 'The table shows the global sales of electric vehicles in 2017 and 2023. Evaluate the microeconomic benefits of this increase in demand for electric vehicles.',
                                studentWork: '',
                            },
                            {
                                questionNumber: '14',
                                text: 'The Governments of the UK, Spain and Italy have introduced a tax on plastic packaging. Evaluate the microeconomic benefits of introducing a tax on plastic packaging.',
                                studentWork: '',
                            },
                        ],
                    },
                },
                {
                    pageIndex: 19,
                    result: {
                        category: 'questionAnswer',
                        questions: [
                            {
                                questionNumber: '13',
                                text: 'Indicate which question you are answering by marking a cross in the box. If you change your mind, put a line through the box and then indicate your new question with a cross. Chosen question number: Question 13 [X] Question 14 [ ] Write your answer here',
                                studentWork: 'One benefit is that with the increase in demand for electric vehicles...',
                            },
                        ],
                    },
                },
            ];

            expect(() =>
                PaperSplitterService.assertSinglePaperClassification(classificationResults, {
                    isPdf: true,
                    pageCount: 24,
                    fileName: 'Economics AS Level June 2025.pdf',
                    hasUploadedMarkingScheme: true,
                })
            ).not.toThrow();
        });
    });

    describe('5. CatalogCompletenessValidator — Ignore non-numeric rubric/grid keys like evaluation_grid', () => {
        it('ignores non-numeric evaluation_grid key so fullExamPapers auto-cataloging succeeds', () => {
            const parsedScheme = {
                examDetails: {
                    board: 'Pearson Edexcel',
                    paperCode: 'WEC11/01',
                    subject: 'Economics',
                    exam_series: 'Summer 2025',
                    paperTotalMarks: 80,
                },
                subQuestionMaxScores: {
                    '1': 1,
                    '2': 1,
                    evaluation_grid: 8,
                },
                questions: {
                    '1': { questionNumber: '1', marks: [{ mark: '1', answer: 'B' }] },
                    '2': { questionNumber: '2', marks: [{ mark: '1', answer: 'D' }] },
                    evaluation_grid: { questionNumber: 'evaluation_grid', marks: [{ mark: '8', answer: 'Level 3' }] },
                },
            };

            const scores = CatalogCompletenessValidator.collectSchemeScores(parsedScheme);
            expect(scores.has('evaluation_grid')).toBe(false);
            expect(Array.from(scores.keys())).toEqual(['1', '2']);

            const qpCheck = CatalogCompletenessValidator.assessQuestionPaperCompleteness(parsedScheme, [
                { questionNumber: '1', text: 'Which one of the following is an example of a market failure?' },
                { questionNumber: '2', text: 'In 2015 the Government of Thailand set a maximum price...' },
            ]);
            expect(qpCheck.isComplete).toBe(true);
            expect(qpCheck.reasons).toEqual([]);
        });
    });
});
