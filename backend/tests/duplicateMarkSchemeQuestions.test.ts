jest.mock('../config/firebase.js', () => ({
    getFirestore: () => null
}));

import {
    MarkingSchemeParserService,
    mergeParsedSchemeChunks,
    detectDuplicateQuestionsInParsedSchemeChunks,
    assertNoDuplicateQuestionsInMarkScheme
} from '../services/marking/MarkingSchemeParserService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { ImageUtils } from '../utils/ImageUtils.js';
import { UserFacingError } from '../utils/UserFacingError.js';

describe('Mark scheme duplicate question number detection', () => {
    it('detects duplicate question numbers reported by the parser and throws DUPLICATE_MARK_SCHEME_QUESTIONS_NOT_SUPPORTED', () => {
        const parsed = {
            examDetails: { board: 'Edexcel', subject: 'Mathematics', paperCode: 'Uploaded' },
            questions: {
                '1': { answer: '42', marks: [{ mark: 'A1', answer: '42' }] },
                '2': { answer: 'x = 5', marks: [{ mark: 'A1', answer: 'x = 5' }] }
            },
            duplicateQuestionNumbers: ['1', '2']
        };

        let caught: any;
        try {
            assertNoDuplicateQuestionsInMarkScheme(parsed, 'topic-pack-ms.pdf');
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(UserFacingError);
        expect(caught.code).toBe('DUPLICATE_MARK_SCHEME_QUESTIONS_NOT_SUPPORTED');
        expect(caught.category).toBe('user_fixable');
        expect(caught.shouldAlertAdmin).toBe(false);
        expect(caught.userMessage).toContain('topic-pack-ms.pdf');
        expect(caught.userMessage).toMatch(/duplicate question numbers/i);
        expect(caught.userMessage).toMatch(/not currently supported/i);
        expect(caught.userMessage).toMatch(/single unique marking scheme/i);
    });

    it('detects conflicting duplicate question numbers across multi-chunk mark schemes and scopes them for 3-tier QP-MS resolution', () => {
        const chunk1 = {
            examDetails: { board: 'AQA', subject: 'Mathematics', paperCode: 'Uploaded' },
            subQuestionMaxScores: { '1': 2, '2': 3 },
            questions: {
                '1': {
                    answer: 'x = 4',
                    marks: [
                        { mark: 'M1', answer: 'Rearrange 3x + 5 = 17 to 3x = 12' },
                        { mark: 'A1', answer: 'x = 4' }
                    ]
                },
                '2': {
                    answer: '(x - 2)(x - 7)',
                    marks: [
                        { mark: 'M1', answer: 'Find factors of 14 summing to -9' },
                        { mark: 'A1', answer: '(x - 2)(x - 7)' }
                    ]
                }
            }
        };

        const chunk2 = {
            examDetails: { board: 'AQA', subject: 'Mathematics', paperCode: 'Uploaded' },
            subQuestionMaxScores: { '3': 2 },
            questions: {
                '3': {
                    answer: '180 degrees',
                    marks: [{ mark: 'B1', answer: 'Angles in a triangle sum to 180' }]
                }
            }
        };

        const chunk3 = {
            examDetails: { board: 'AQA', subject: 'Mathematics', paperCode: 'Uploaded' },
            subQuestionMaxScores: { '1': 3, '2': 4 },
            questions: {
                '1': {
                    answer: '37.7 cm',
                    marks: [
                        { mark: 'M1', answer: 'Calculate circumference pi * 12' },
                        { mark: 'A1', answer: '37.7 cm' }
                    ]
                },
                '2': {
                    answer: 'x = 3, y = 4',
                    marks: [
                        { mark: 'M1', answer: 'Substitute y = 3x + 1 into 2y + x = 10' },
                        { mark: 'A1', answer: 'x = 3, y = 4' }
                    ]
                }
            }
        };

        const duplicates = detectDuplicateQuestionsInParsedSchemeChunks([chunk1, chunk2, chunk3]);
        expect(duplicates).toEqual(['1', '2']);

        const merged = mergeParsedSchemeChunks([chunk1, chunk2, chunk3]);
        // Subsequent distinct occurrences in chunk3 are preserved under S2- scoped keys and flagged unofficial
        expect(merged.examDetails.isUnofficialOrPractice).toBe(true);
        expect(merged.questions['1'].answer).toBe('x = 4');
        expect(merged.questions['S2-1'].answer).toBe('37.7 cm');
        expect(merged.questions['2'].answer).toBe('(x - 2)(x - 7)');
        expect(merged.questions['S2-2'].answer).toBe('x = 3, y = 4');
        expect(() => assertNoDuplicateQuestionsInMarkScheme(merged, 'compiled-ms.pdf')).not.toThrow();
    });

    it('does NOT flag normal adjacent-chunk overlap in a single-paper mark scheme', () => {
        const chunk1 = {
            examDetails: { board: 'Edexcel', subject: 'Mathematics', paperCode: '1MA1/1H' },
            subQuestionMaxScores: { '1': 2, '2': 3 },
            questions: {
                '1': {
                    answer: 'x = 4',
                    marks: [{ mark: 'M1', answer: '3x = 12' }, { mark: 'A1', answer: 'x = 4' }]
                },
                '2': {
                    answer: '37.7 cm',
                    marks: [{ mark: 'M1', answer: 'pi * 12' }, { mark: 'A1', answer: '37.7 cm' }]
                }
            }
        };

        const chunk2 = {
            examDetails: { board: 'Edexcel', subject: 'Mathematics', paperCode: '1MA1/1H' },
            subQuestionMaxScores: { '2': 3, '3': 2 },
            questions: {
                '2': {
                    answer: '37.7 cm',
                    marks: [{ mark: 'M1', answer: 'pi * 12' }, { mark: 'A1', answer: '37.7 cm' }]
                },
                '3': {
                    answer: '24',
                    marks: [{ mark: 'B1', answer: '24' }]
                }
            }
        };

        const merged = mergeParsedSchemeChunks([chunk1, chunk2]);
        expect(merged.duplicateQuestionNumbers).toBeUndefined();
        expect(() => assertNoDuplicateQuestionsInMarkScheme(merged, '1MA1-1H-ms.pdf')).not.toThrow();
    });

    it('detects conflicting multi-subpart single-base-question (1a, 1b) across non-adjacent chunks', () => {
        const chunk1 = {
            questions: {
                '1a': { answer: 'x = 4', marks: [{ mark: 'M1', answer: '3x = 12' }, { mark: 'A1', answer: 'x = 4' }] },
                '1b': { answer: 'y = 7', marks: [{ mark: 'B1', answer: 'Substitute x = 4 into y = x + 3' }] }
            }
        };
        const chunk2 = {
            questions: {
                '2': { answer: '180 degrees', marks: [{ mark: 'B1', answer: 'Angles in a triangle' }] }
            }
        };
        const chunk3 = {
            questions: {
                '1a': { answer: '37.7 cm', marks: [{ mark: 'M1', answer: 'Calculate circumference pi * 12' }, { mark: 'A1', answer: '37.7 cm' }] },
                '1b': { answer: '113.1 cm^2', marks: [{ mark: 'M1', answer: 'Calculate area pi * 36' }] }
            }
        };

        const duplicates = detectDuplicateQuestionsInParsedSchemeChunks([chunk1, chunk2, chunk3]);
        expect(duplicates).toEqual(['1']);
    });

    it('rethrows UserFacingError from MarkingSchemeParserService.parseImagesToObject without caching or returning null', async () => {
        const lightSpy = jest.spyOn(ImageUtils, 'createLightweightCopy').mockImplementation(async (img: string) => img);
        const geminiSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
            content: JSON.stringify({
                examDetails: { board: 'Edexcel', subject: 'Mathematics', paperCode: 'Uploaded' },
                subQuestionMaxScores: { '1': 2, '2': 3 },
                questions: {
                    '1': { answer: '42', marks: [{ mark: 'A1', answer: '42' }] },
                    '2': { answer: 'x = 5', marks: [{ mark: 'A1', answer: 'x = 5' }] }
                },
                duplicateQuestionNumbers: ['1', '2']
            }),
            usageTokens: 100
        } as any);

        try {
            const dummyImages = ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='];
            await expect(
                MarkingSchemeParserService.parseImagesToObject(dummyImages, undefined, {
                    sourceFileName: 'topic-pack-scheme.pdf'
                })
            ).rejects.toMatchObject({
                name: 'UserFacingError',
                code: 'DUPLICATE_MARK_SCHEME_QUESTIONS_NOT_SUPPORTED'
            });
            expect(geminiSpy).toHaveBeenCalledTimes(1);
        } finally {
            lightSpy.mockRestore();
            geminiSpy.mockRestore();
        }
    });

    it('merges multi-page LOR question (KAA + Evaluation split across adjacent batches) without false scoping or blocking auto-catalog (WEC11/01 regression)', () => {
        const chunk0 = {
            examDetails: {
                board: 'Pearson Edexcel',
                subject: 'Economics',
                qualification: 'IAL',
                paperCode: 'WEC11/01',
                exam_series: 'January 2024',
                paperTotalMarks: 80
            },
            subQuestionMaxScores: { '1': 1, '2': 1, '13': 20, '14': 20 },
            questions: {
                '1': { answer: 'C', marks: [{ mark: '1', answer: 'The only correct answer is C' }] },
                '2': { answer: 'D', marks: [{ mark: '1', answer: 'The only correct answer is D' }] },
                '13': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Knowledge, application and analysis (12 marks)',
                    levels: [
                        { level: 4, markRange: '10-12', descriptor: 'KAA Level 4 natural disasters' }
                    ],
                    indicativeContent: ['Natural disasters reduce supply'],
                    marks: [{ mark: 'KAA', answer: 'Knowledge, application and analysis (12 marks)' }]
                },
                '14': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Knowledge, application and analysis (12 marks)',
                    levels: [
                        { level: 4, markRange: '10-12', descriptor: 'KAA Level 4: Demonstrates accurate and precise knowledge' },
                        { level: 3, markRange: '7-9', descriptor: 'KAA Level 3: Demonstrates accurate knowledge' }
                    ],
                    indicativeContent: [
                        'Knowledge, application and analysis (12 marks):',
                        'Subsidy - cash grant paid to encourage production',
                        'Generates 4 000 new jobs in the USA'
                    ],
                    marks: [{ mark: 'KAA', answer: 'Knowledge, application and analysis (12 marks)' }]
                }
            }
        };

        const chunk1 = {
            examDetails: {
                board: 'Pearson Edexcel',
                subject: 'Economics',
                paperCode: 'WEC11/01',
                exam_series: 'January 2024'
            },
            subQuestionMaxScores: { '13': 8, '14': 8 },
            questions: {
                '13': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Evaluation (8 marks)',
                    levels: [
                        { level: 3, markRange: '6-8', descriptor: 'Evaluation Level 3 natural disasters' }
                    ],
                    indicativeContent: ['Magnitude of natural disaster varies'],
                    marks: [{ mark: 'EV', answer: 'Evaluation (8 marks)' }]
                },
                '14': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Evaluation (8 marks)',
                    levels: [
                        { level: 3, markRange: '6-8', descriptor: 'Evaluation Level 3: Sustained evaluative judgement' },
                        { level: 2, markRange: '3-5', descriptor: 'Evaluation Level 2: Some evaluative comments' }
                    ],
                    indicativeContent: [
                        'Evaluation (8 marks):',
                        'Opportunity cost of $1 billion subsidy',
                        'Depends on price elasticity of demand for electric vehicles'
                    ],
                    marks: [{ mark: 'EV', answer: 'Evaluation (8 marks)' }]
                }
            }
        };

        expect(detectDuplicateQuestionsInParsedSchemeChunks([chunk0, chunk1])).toEqual([]);

        const merged = mergeParsedSchemeChunks([chunk0, chunk1]);
        expect(merged).not.toBeNull();
        // Must NOT create S2-13 / S2-14 scoped keys or mark the official paper unofficial
        expect(merged.questions['S2-13']).toBeUndefined();
        expect(merged.questions['S2-14']).toBeUndefined();
        expect(merged.examDetails.isUnofficialOrPractice).toBeUndefined();
        expect(MarkingSchemeParserService.isOfficialPastPaperScheme(merged)).toBe(true);

        // Must preserve BOTH KAA and Evaluation levels + indicative content on Q14
        expect(merged.subQuestionMaxScores['14']).toBe(20);
        expect(merged.questions['14'].levels).toHaveLength(4);
        expect(merged.questions['14'].indicativeContent).toEqual(
            expect.arrayContaining([
                'Subsidy - cash grant paid to encourage production',
                'Opportunity cost of $1 billion subsidy',
                'Depends on price elasticity of demand for electric vehicles'
            ])
        );
        expect(merged.questions['14'].marks).toHaveLength(2);
    });

    it('sums disjoint KAA + Evaluation subQuestionMaxScores when each chunk only saw its own AO max, without double-counting overlapping LOR grids', () => {
        const kaaChunk = {
            examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC11/01', exam_series: 'January 2024' },
            subQuestionMaxScores: { '14': 12 },
            questions: {
                '14': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    levels: [{ level: 4, markRange: '10-12', descriptor: 'KAA Level 4' }],
                    indicativeContent: ['Subsidy reduces production costs'],
                    marks: [{ mark: 'KAA', answer: 'KAA 12m' }]
                }
            }
        };
        const evalChunk = {
            examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC11/01', exam_series: 'January 2024' },
            subQuestionMaxScores: { '14': 8 },
            questions: {
                '14': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    levels: [{ level: 3, markRange: '6-8', descriptor: 'Evaluation Level 3' }],
                    indicativeContent: ['Opportunity cost of subsidy'],
                    marks: [{ mark: 'EV', answer: 'Eval 8m' }]
                }
            }
        };

        const mergedDisjoint = mergeParsedSchemeChunks([kaaChunk, evalChunk]);
        expect(mergedDisjoint.subQuestionMaxScores['14']).toBe(20);
        expect(mergedDisjoint.questions['14'].levels).toHaveLength(2);

        // Overlapping identical KAA chunk must NOT double-count to 24
        const mergedOverlap = mergeParsedSchemeChunks([kaaChunk, JSON.parse(JSON.stringify(kaaChunk))]);
        expect(mergedOverlap.subQuestionMaxScores['14']).toBe(12);
        expect(mergedOverlap.questions['14'].levels).toHaveLength(1);
    });

    it('detects and bypasses stale cached official LOR schemes with S2- scoped splits while keeping healthy caches and real topic packs intact', async () => {
        const staleWec11 = {
            examDetails: {
                board: 'Pearson Edexcel',
                subject: 'Economics',
                paperCode: 'WEC11/01',
                exam_series: 'January 2024',
                isUnofficialOrPractice: true
            },
            questions: {
                '14': { paradigm: 'LEVEL_OF_RESPONSE', levels: [{ level: 4, markRange: '10-12', descriptor: 'KAA' }] },
                'S2-14': { paradigm: 'LEVEL_OF_RESPONSE', levels: [{ level: 3, markRange: '6-8', descriptor: 'Eval' }] }
            }
        };
        expect(MarkingSchemeParserService.isStaleScopedLorCacheEntry(staleWec11)).toBe(true);

        // Healthy official scheme (no S2- keys) -> NOT stale
        const healthyWec11 = {
            examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC11/01' },
            questions: {
                '14': { paradigm: 'LEVEL_OF_RESPONSE', levels: [{ level: 4, markRange: '10-12', descriptor: 'KAA' }] }
            }
        };
        expect(MarkingSchemeParserService.isStaleScopedLorCacheEntry(healthyWec11)).toBe(false);

        // Real topic pack (no official paperCode, or non-LOR short answers) -> NOT stale
        const realTopicPack = {
            examDetails: { board: 'Edexcel', subject: 'Chemistry', paperCode: 'Uploaded', isUnofficialOrPractice: true },
            questions: {
                '2b': { answer: 'heat copper carbonate', marks: [{ mark: 'M1', answer: 'heat' }] },
                'S2-2b': { answer: 'squeaky pop', marks: [{ mark: 'B1', answer: 'squeaky pop' }] }
            }
        };
        expect(MarkingSchemeParserService.isStaleScopedLorCacheEntry(realTopicPack)).toBe(false);

        // Verify getCachedSchemeByPdfBuffers bypasses and evicts stale in-memory entry
        const fakePdf = Buffer.from('%PDF-1.4 stale-wec11-test');
        const cacheKey = MarkingSchemeParserService.computePdfBufferCacheKey([fakePdf]);
        await MarkingSchemeParserService.cacheSchemeByPdfBuffers(cacheKey, staleWec11, 25);

        const lookup = await MarkingSchemeParserService.getCachedSchemeByPdfBuffers([fakePdf], 'wec11-01-rms-20240307.pdf');
        expect(lookup.parsedScheme).toBeNull();
    });

    it('does NOT falsely scope KEYWORD_POINT questions (e.g. 12c/12d) spanning adjacent chunks of an official single-paper mark scheme', () => {
        const chunk0 = {
            examDetails: {
                board: 'Pearson Edexcel',
                subject: 'Economics',
                qualification: 'IAL',
                paperCode: 'WEC11/01',
                exam_series: 'January 2024',
                paperTotalMarks: 80
            },
            subQuestionMaxScores: { '1': 1, '12a': 2, '12b': 4, '12c': 6 },
            questions: {
                '1': { paradigm: 'KEYWORD_POINT', answer: 'C', marks: [{ mark: '1', answer: 'C' }] },
                '12a': { paradigm: 'KEYWORD_POINT', answer: 'Responsiveness of QD to price', marks: [{ mark: '1', answer: 'Responsiveness' }, { mark: '1', answer: '% formula' }] },
                '12b': { paradigm: 'KEYWORD_POINT', answer: 'Normal good YED +1.04', marks: [{ mark: '1', answer: 'Normal good' }] },
                // Partial boundary extraction of 12c at end of chunk 0
                '12c': {
                    paradigm: 'KEYWORD_POINT',
                    answer: 'Demand increases as chicken is healthier',
                    marks: [{ mark: '1', answer: 'Healthier option than other meats' }]
                }
            }
        };
        const chunk1 = {
            examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC11/01', exam_series: 'January 2024' },
            subQuestionMaxScores: { '12c': 6, '12d': 8 },
            questions: {
                // Full extraction of 12c on chunk 1 with completely different summary wording (overlap < 0.25)
                '12c': {
                    paradigm: 'KEYWORD_POINT',
                    answer: 'Diagram showing rightward demand shift and leftward supply shift; $1.50 to $3.70',
                    marks: [
                        { mark: '2', answer: 'Original and new equilibrium on supply and demand diagram' },
                        { mark: '1', answer: 'Chicken became a more popular choice' },
                        { mark: '1', answer: '20% increase in feed cost / bird flu' },
                        { mark: '2', answer: 'Shift D right, S left; May 2020 $1.50 to $3.70' }
                    ]
                },
                '12d': {
                    paradigm: 'KEYWORD_POINT',
                    answer: 'External costs of chicken production: water, grain, CO2',
                    marks: [{ mark: '8', answer: '2K + 2AN + 2AP + 2EV' }]
                }
            }
        };

        const merged = mergeParsedSchemeChunks([chunk0, chunk1]);
        expect(merged).not.toBeNull();
        expect(merged.questions['S2-12c']).toBeUndefined();
        expect(merged.questions['S2-12d']).toBeUndefined();
        expect(merged.examDetails.isUnofficialOrPractice).toBeUndefined();
        expect(MarkingSchemeParserService.isOfficialPastPaperScheme(merged)).toBe(true);
        // Must pick the richer 6-mark version of 12c from chunk1
        expect(merged.questions['12c'].marks).toHaveLength(4);
    });

    it('rescues unnumbered continuation LOR Evaluation rubric mis-keyed as "1" in Chunk 2 into Q14 instead of creating S2-1 (WEC11/01 S2-1 regression)', () => {
        const chunk0 = {
            examDetails: {
                board: 'Pearson Edexcel',
                subject: 'Economics',
                qualification: 'IAL',
                paperCode: 'WEC11/01',
                exam_series: 'January 2024',
                paperTotalMarks: 80
            },
            subQuestionMaxScores: { '1': 1, '2': 1, '3': 1, '4': 1 },
            questions: {
                '1': { paradigm: 'KEYWORD_POINT', answer: 'C', marks: [{ mark: '1', answer: 'The only correct answer is C' }] },
                '2': { paradigm: 'KEYWORD_POINT', answer: 'D', marks: [{ mark: '1', answer: 'The only correct answer is D' }] },
                '3': { paradigm: 'KEYWORD_POINT', answer: 'B', marks: [{ mark: '1', answer: 'The only correct answer is B' }] },
                '4': { paradigm: 'KEYWORD_POINT', answer: 'A', marks: [{ mark: '1', answer: 'The only correct answer is A' }] }
            }
        };
        const chunk1 = {
            examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC11/01', exam_series: 'January 2024' },
            subQuestionMaxScores: { '14': 20 },
            questions: {
                '14': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'KAA (12 marks)',
                    levels: [{ level: 4, markRange: '10-12', descriptor: 'KAA Level 4' }],
                    indicativeContent: ['Subsidy reduces production costs'],
                    marks: [{ mark: 'KAA', answer: 'KAA (12 marks)' }]
                }
            }
        };
        // Chunk 2 contains ONLY the trailing unnumbered Evaluation (8 marks) rubric page, mis-keyed as "1"
        const chunk2 = {
            examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC11/01', exam_series: 'January 2024' },
            subQuestionMaxScores: { '1': 8 },
            questions: {
                '1': {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Evaluation (8 marks)',
                    levels: [
                        { level: 3, markRange: '6-8', descriptor: 'Evaluation Level 3: Sustained judgement' },
                        { level: 2, markRange: '3-5', descriptor: 'Evaluation Level 2: Some evaluative comments' }
                    ],
                    indicativeContent: ['Opportunity cost of $1bn subsidy', 'Depends on PED of EVs'],
                    marks: [{ mark: 'EV', answer: 'Evaluation (8 marks)' }]
                }
            }
        };

        const merged = mergeParsedSchemeChunks([chunk0, chunk1, chunk2]);
        expect(merged).not.toBeNull();
        expect(merged.questions['S2-1']).toBeUndefined();
        expect(merged.examDetails.isUnofficialOrPractice).toBeUndefined();
        expect(MarkingSchemeParserService.isOfficialPastPaperScheme(merged)).toBe(true);
        // Q1 remains the 1-mark MCQ; Q14 now has BOTH KAA + Evaluation levels and indicative content!
        expect(merged.questions['1'].answer).toBe('C');
        expect(merged.subQuestionMaxScores['1']).toBe(1);
        expect(merged.questions['14'].levels).toHaveLength(3);
        expect(merged.questions['14'].indicativeContent).toEqual(
            expect.arrayContaining(['Subsidy reduces production costs', 'Opportunity cost of $1bn subsidy'])
        );
    });

    it('drops a single stray non-adjacent duplicate key on ANY official single-paper mark scheme while still scoping real multi-question resets', () => {
        const makeOfficialChunks = (chunk2Questions: Record<string, any>, chunk2Scores: Record<string, number>) => ([
            {
                examDetails: { board: 'AQA', subject: 'Physics', paperCode: '7408/1', exam_series: 'June 2024', paperTotalMarks: 85 },
                subQuestionMaxScores: { '1': 3, '2': 4, '3': 5 },
                questions: {
                    '1': { paradigm: 'CALCULATION_STEP', answer: '4.2 m/s', marks: [{ mark: 'M1', answer: 'v = u + at' }] },
                    '2': { paradigm: 'CALCULATION_STEP', answer: '9.8 N', marks: [{ mark: 'B1', answer: 'F = ma' }] },
                    '3': { paradigm: 'CALCULATION_STEP', answer: '12 J', marks: [{ mark: 'A1', answer: '12 J' }] }
                }
            },
            {
                examDetails: { board: 'AQA', subject: 'Physics', paperCode: '7408/1', exam_series: 'June 2024' },
                subQuestionMaxScores: { '4': 6 },
                questions: {
                    '4': { paradigm: 'KEYWORD_POINT', answer: 'Conservation of momentum', marks: [{ mark: 'B1', answer: 'Momentum conserved' }] }
                }
            },
            {
                examDetails: { board: 'AQA', subject: 'Physics', paperCode: '7408/1', exam_series: 'June 2024' },
                subQuestionMaxScores: chunk2Scores,
                questions: chunk2Questions
            }
        ]);

        // Case 1: Single stray non-adjacent key ("2") in chunk 2 (e.g. misread table/header number)
        const mergedSingleStray = mergeParsedSchemeChunks(makeOfficialChunks(
            {
                '5': { paradigm: 'CALCULATION_STEP', answer: '50 Hz', marks: [{ mark: 'B1', answer: 'f = 1/T' }] },
                '2': { paradigm: 'KEYWORD_POINT', answer: 'Stray footnote row', marks: [{ mark: '1', answer: 'Stray footnote' }] }
            },
            { '5': 4, '2': 1 }
        ));
        expect(mergedSingleStray.questions['S2-2']).toBeUndefined();
        expect(mergedSingleStray.examDetails.isUnofficialOrPractice).toBeUndefined();
        expect(MarkingSchemeParserService.isOfficialPastPaperScheme(mergedSingleStray)).toBe(true);
        expect(mergedSingleStray.questions['2'].answer).toBe('9.8 N');

        // Case 2: Genuine multi-question reset (>= 2 distinct non-adjacent base keys: Q1 AND Q2) -> MUST still scope!
        const mergedConcatenatedPapers = mergeParsedSchemeChunks(makeOfficialChunks(
            {
                '1': { paradigm: 'CALCULATION_STEP', answer: '99 Ohms', marks: [{ mark: 'B1', answer: 'R = V/I' }] },
                '2': { paradigm: 'CALCULATION_STEP', answer: '0.5 A', marks: [{ mark: 'B1', answer: 'I = Q/t' }] }
            },
            { '1': 3, '2': 2 }
        ));
        expect(mergedConcatenatedPapers.questions['S2-1']).toBeDefined();
        expect(mergedConcatenatedPapers.questions['S2-2']).toBeDefined();
        expect(mergedConcatenatedPapers.examDetails.isUnofficialOrPractice).toBe(true);
    });
});
