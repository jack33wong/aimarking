import { jest } from '@jest/globals';
import {
    AUTO_PERSIST_SCHEMA_VERSION,
    MarkingSchemeParserService,
    resolveSubQuestionTextWithChildRollup
} from '../services/marking/MarkingSchemeParserService.js';
import * as firebaseConfig from '../config/firebase.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';

describe('MarkingSchemeParserService child sub-question text rollup', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('bumps AUTO_PERSIST_SCHEMA_VERSION to 6', () => {
        expect(AUTO_PERSIST_SCHEMA_VERSION).toBe(6);
    });

    describe('resolveSubQuestionTextWithChildRollup', () => {
        it('returns trimmed direct match when present', () => {
            const textMap = new Map<string, string>([
                ['7b', '  Direct 7b text  '],
                ['7bi', 'Child 7bi'],
                ['7bii', 'Child 7bii']
            ]);
            const schemeKeys = new Set(['7b']);

            expect(resolveSubQuestionTextWithChildRollup('7b', '7', textMap, schemeKeys)).toBe('Direct 7b text');
        });

        it('rolls up child sub-questions (e.g. 7bi + 7bii -> 7b) in order', () => {
            const textMap = new Map<string, string>([
                ['7bii', '  Hence find the value of k.  '],
                ['7bi', '  Show that f(x) = 0.  '],
                ['7a', 'Find the gradient.']
            ]);
            const schemeKeys = new Set(['7a', '7b']);

            expect(resolveSubQuestionTextWithChildRollup('7b', '7', textMap, schemeKeys)).toBe(
                'Show that f(x) = 0.\nHence find the value of k.'
            );
        });

        it('excludes child keys that have their own standalone entry in schemeKeys', () => {
            const textMap = new Map<string, string>([
                ['7bi', 'Standalone part i'],
                ['7bii', 'Unlisted part ii']
            ]);
            const schemeKeys = new Set(['7b', '7bi']);

            expect(resolveSubQuestionTextWithChildRollup('7b', '7', textMap, schemeKeys)).toBe('Unlisted part ii');
        });

        it('does not roll up keys from a different base question (e.g. 10a into 1)', () => {
            const textMap = new Map<string, string>([
                ['10a', 'Question 10a text'],
                ['11a', 'Question 11a text']
            ]);
            const schemeKeys = new Set(['1', '10a', '11a']);

            expect(resolveSubQuestionTextWithChildRollup('1', '1', textMap, schemeKeys)).toBe('');
        });

        it('ignores empty or whitespace-only child entries', () => {
            const textMap = new Map<string, string>([
                ['13ci', '   '],
                ['13cii', '']
            ]);
            const schemeKeys = new Set(['13c']);

            expect(resolveSubQuestionTextWithChildRollup('13c', '13', textMap, schemeKeys)).toBe('');
        });
    });

    describe('assessQuestionPaperCompleteness', () => {
        it('accepts leaf child texts (7bi+7bii, 13ci+13cii) for grouped scheme keys (7b, 13c)', () => {
            const parsedScheme = {
                subQuestionMaxScores: {
                    '7a': 2,
                    '7b': 5,
                    '13a': 3,
                    '13b': 2,
                    '13c': 4
                }
            };
            const extractedQuestions = [
                { questionNumber: '7a', text: '7a stem' },
                { questionNumber: '7bi', text: '7bi stem' },
                { questionNumber: '7bii', text: '7bii stem' },
                { questionNumber: '13a', text: '13a stem' },
                { questionNumber: '13b', text: '13b stem' },
                { questionNumber: '13ci', text: '13ci stem' },
                { questionNumber: '13cii', text: '13cii stem' }
            ];

            const report = MarkingSchemeParserService.assessQuestionPaperCompleteness(parsedScheme, extractedQuestions);
            expect(report.isComplete).toBe(true);
            expect(report.reasons).toEqual([]);
        });

        it('reports missing text when neither direct key nor any child key has text', () => {
            const parsedScheme = {
                subQuestionMaxScores: {
                    '7a': 2,
                    '7b': 5
                }
            };
            const extractedQuestions = [
                { questionNumber: '7a', text: '7a stem' }
            ];

            const report = MarkingSchemeParserService.assessQuestionPaperCompleteness(parsedScheme, extractedQuestions);
            expect(report.isComplete).toBe(false);
            expect(report.reasons).toContain('No question text extracted for: 7b');
        });
    });

    describe('saveOfficialExamPaperQuestionsToDatabase', () => {
        it('persists rolled-up child texts on grouped sub_questions without duplicating into parent stem', async () => {
            const setMock = jest.fn(async () => undefined);
            const docMock = jest.fn(() => ({
                get: jest.fn(async () => ({ exists: false })),
                set: setMock
            }));
            const collectionMock = jest.fn(() => ({ doc: docMock }));

            jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue({ collection: collectionMock } as any);
            jest.spyOn(QuestionDetectionService, 'invalidatePapersCache').mockImplementation(() => {});

            const parsedScheme = {
                examDetails: {
                    board: 'Edexcel',
                    subject: 'Mathematics',
                    qualification: 'A-Level',
                    paperCode: '8MA0/01',
                    exam_series: 'Summer 2023'
                },
                subQuestionMaxScores: {
                    '1': 4,
                    '7a': 2,
                    '7b': 5,
                    '13a': 3,
                    '13c': 4
                },
                questions: {
                    '1': { answer: 'a1', marks: [{ mark: 'B4', answer: '4' }] },
                    '7a': { answer: 'a7a', marks: [{ mark: 'B2', answer: '2' }] },
                    '7b': { answer: 'a7b', marks: [{ mark: 'B5', answer: '5' }] },
                    '13a': { answer: 'a13a', marks: [{ mark: 'B3', answer: '3' }] },
                    '13c': { answer: 'a13c', marks: [{ mark: 'B4', answer: '4' }] }
                }
            };

            const extractedQuestions = [
                { questionNumber: '1', text: 'Solve x + 1 = 5.' },
                { questionNumber: '7', text: 'A curve has equation y = x^2.' },
                { questionNumber: '7', text: 'Part bi text' }, // should be filtered out by subTextValues
                { questionNumber: '7a', text: 'Find dy/dx.' },
                { questionNumber: '7bi', text: 'Part bi text' },
                { questionNumber: '7bii', text: 'Part bii text' },
                { questionNumber: '13a', text: 'Part 13a text' },
                { questionNumber: '13ci', text: 'Part 13ci text' },
                { questionNumber: '13cii', text: 'Part 13cii text' }
            ];

            await MarkingSchemeParserService.saveOfficialExamPaperQuestionsToDatabase(parsedScheme, extractedQuestions);

            expect(setMock).toHaveBeenCalledTimes(1);
            const savedPayload = (setMock.mock.calls[0] as any[])[0];
            expect(savedPayload.autoPersistVersion).toBe(6);

            const q7 = savedPayload.questions.find((q: any) => q.question_number === '7');
            expect(q7.question_text).toBe('A curve has equation y = x^2.');
            const q7b = q7.sub_questions.find((sq: any) => sq.question_part === 'b');
            expect(q7b.question_text).toBe('Part bi text\nPart bii text');
            expect(q7b.text_missing).toBeUndefined();

            const q13 = savedPayload.questions.find((q: any) => q.question_number === '13');
            const q13c = q13.sub_questions.find((sq: any) => sq.question_part === 'c');
            expect(q13c.question_text).toBe('Part 13ci text\nPart 13cii text');
            expect(q13c.text_missing).toBeUndefined();
        });
    });

    describe('blank-page enrichment for fullExamPapers auto-catalog', () => {
        const sampleScheme = {
            subQuestionMaxScores: {
                '12a': 2,
                '12b': 1,
                '13ai': 2,
                '13aii': 2,
                '13b': 3
            }
        };

        it('selects blank mapped pages when they cover all missing base questions (e.g. unattempted Q13)', () => {
            const extractedQuestions = [
                { questionNumber: '12a', text: 'Give two other features of digital currency.' },
                { questionNumber: '12b', text: 'Identify the process that uses a digital ledger.' },
                { questionNumber: '13', text: '' },
                { questionNumber: '13a.i', text: '' },
                { questionNumber: '13a.ii', text: '' },
                { questionNumber: '13b', text: '' }
            ];
            const blankMappedPages = [
                { pageIndex: 11, questionNumbers: ['13a.i', '13a.ii', '13b'], imageData: 'data:image/jpeg;base64,abc' }
            ];

            const selection = MarkingSchemeParserService.selectBlankPagesCoveringMissingQuestions(
                sampleScheme,
                extractedQuestions,
                blankMappedPages
            );

            expect(selection.canComplete).toBe(true);
            expect(selection.missingBases).toEqual(['13']);
            expect(selection.pagesToExtract).toHaveLength(1);
            expect(selection.pagesToExtract[0].pageIndex).toBe(11);
        });

        it('returns canComplete=false when missing questions are not all covered by blank mapped pages', () => {
            const extractedQuestions = [
                { questionNumber: '12a', text: '' },
                { questionNumber: '13', text: '' }
            ];
            const blankMappedPages = [
                { pageIndex: 11, questionNumbers: ['13a.i', '13a.ii', '13b'], imageData: 'data:image/jpeg;base64,abc' }
            ];

            const selection = MarkingSchemeParserService.selectBlankPagesCoveringMissingQuestions(
                sampleScheme,
                extractedQuestions,
                blankMappedPages
            );

            expect(selection.canComplete).toBe(false);
            expect(selection.pagesToExtract).toEqual([]);
        });

        it('merges blank-page extracted text into empty stubs so assessQuestionPaperCompleteness passes', () => {
            const extractedQuestions = [
                { questionNumber: '12a', text: 'Give two other features of digital currency.' },
                { questionNumber: '12b', text: 'Identify the process that uses a digital ledger.' },
                { questionNumber: '13', text: '' },
                { questionNumber: '13a.i', text: '' },
                { questionNumber: '13a.ii', text: '' },
                { questionNumber: '13b', text: '' }
            ];

            expect(MarkingSchemeParserService.assessQuestionPaperCompleteness(sampleScheme, extractedQuestions).isComplete).toBe(false);

            const merged = MarkingSchemeParserService.mergeExtractedBlankPageQuestions(extractedQuestions, [
                { questionNumber: '13', text: 'A computer uses primary and secondary storage.' },
                { questionNumber: '13a.i', text: 'State one example of primary storage.', parentText: 'A computer uses primary and secondary storage.' },
                { questionNumber: '13a.ii', text: 'Describe the purpose of RAM.', parentText: 'A computer uses primary and secondary storage.' },
                { questionNumber: '13b', text: 'Explain how virtual memory works.', parentText: 'A computer uses primary and secondary storage.' }
            ]);

            const report = MarkingSchemeParserService.assessQuestionPaperCompleteness(sampleScheme, merged);
            expect(report.isComplete).toBe(true);
            expect(report.reasons).toEqual([]);
        });

        it('does not cap blank-page selection when a large booklet has > 6 unattempted pages (e.g. 16 pages for Q2-Q3)', () => {
            const bigScheme = {
                subQuestionMaxScores: {
                    '1': 36,
                    '2': 32,
                    '3': 32
                }
            };
            const extractedQuestions = [
                { questionNumber: '1', text: 'Theme 1: Changing Places' },
                { questionNumber: '2', text: '' },
                { questionNumber: '3', text: '' }
            ];
            const blankMappedPages = [
                ...[10, 11, 12, 13, 14, 15, 16].map(pageIndex => ({
                    pageIndex,
                    questionNumbers: ['2a'],
                    imageData: `data:image/jpeg;base64,p${pageIndex}`
                })),
                ...[18, 19, 20, 21, 22, 23, 24, 25, 26].map(pageIndex => ({
                    pageIndex,
                    questionNumbers: ['3a'],
                    imageData: `data:image/jpeg;base64,p${pageIndex}`
                }))
            ];

            const selection = MarkingSchemeParserService.selectBlankPagesCoveringMissingQuestions(
                bigScheme,
                extractedQuestions,
                blankMappedPages
            );

            expect(selection.canComplete).toBe(true);
            expect(selection.missingBases).toEqual(['2', '3']);
            expect(selection.pagesToExtract).toHaveLength(16);
        });

        it('matches WJEC 7-char hyphenated paper codes (C112U10-1) in findCatalogedSchemeByPaperHint and normalizeFullPaperCode', async () => {
            const { normalizeFullPaperCode } = await import('../services/marking/PreFlightRules.js');
            const { QuestionDetectionService } = await import('../services/marking/questionDetectionService.js');

            expect(normalizeFullPaperCode('C112U10-1')).toBe('C112U10-1');

            const mockScheme = {
                examDetails: {
                    board: 'WJEC Eduqas',
                    subject: 'Geography',
                    paperCode: 'C112U10-1',
                    exam_series: 'Summer 2025'
                },
                questions: {
                    '1': { marks: 36, subQuestions: {} }
                }
            };
            const spy = jest
                .spyOn(QuestionDetectionService.getInstance(), 'getMarkingSchemesList')
                .mockResolvedValue([mockScheme]);

            try {
                const matched = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint(
                    'C112U10-1 Geography WEDNESDAY, 14 MAY 2025',
                    'Geography',
                    'May 2025',
                    { requireExplicitSeriesIfAmbiguous: true }
                );
                expect(matched).not.toBeNull();
                expect(matched?.examDetails?.paperCode).toBe('C112U10-1');
                expect(matched?.examDetails?.exam_series).toBe('Summer 2025');
            } finally {
                spy.mockRestore();
            }
        });

        it('filters board placeholders like "WJEC Paper" and allows DB scheme lookup on a single paper code with noisy minority subject pages', async () => {
            const { extractDistinctUnsupportedSubjects, lookupCatalogedOfficialSchemeIfEligible } = await import('../services/marking/PreFlightRules.js');
            const { QuestionDetectionService } = await import('../services/marking/questionDetectionService.js');

            const geoPages: any[] = [
                { detected_subject: 'UNSUPPORTED_SUBJECT', unsupported_subject_name: 'Geography', paper_code_hint: 'C112U10-1', exam_series: 'May 2025', evidence_text_snippet: 'WEDNESDAY, 14 MAY 2025' },
                { detected_subject: 'UNSUPPORTED_SUBJECT', unsupported_subject_name: 'Geography', paper_code_hint: 'C112U10-1' },
                { detected_subject: 'UNSUPPORTED_SUBJECT', unsupported_subject_name: 'WJEC Paper', paper_code_hint: 'C112U10-1' },
                { detected_subject: 'UNSUPPORTED_SUBJECT', unsupported_subject_name: 'Biology', paper_code_hint: 'C112U10-1' }
            ];
            const distinct = extractDistinctUnsupportedSubjects(geoPages);
            expect(distinct).toEqual(['Geography', 'Biology']);
            expect(distinct).not.toContain('WJEC Paper');

            const mockScheme = {
                examDetails: {
                    board: 'WJEC Eduqas',
                    subject: 'Geography',
                    paperCode: 'C112U10-1',
                    exam_series: 'Summer 2025'
                },
                questions: { '1': { marks: 36, subQuestions: {} } }
            };
            const spy = jest
                .spyOn(QuestionDetectionService.getInstance(), 'getMarkingSchemesList')
                .mockResolvedValue([mockScheme]);
            try {
                const res = await lookupCatalogedOfficialSchemeIfEligible({
                    geometryResults: geoPages,
                    unsupportedPages: geoPages,
                    distinctUnsupportedSubjects: distinct
                });
                expect(res.catalogedScheme?.examDetails?.paperCode).toBe('C112U10-1');
            } finally {
                spy.mockRestore();
            }
        });
    });
});
