import {
    scopeDuplicateMapperPages,
    bindScopedQuestionNumbersOnPage,
    resolveDuplicateMarkSchemeMapping,
    normalizeSourcePaperId
} from '../services/marking/DuplicateQuestionScopeService.js';
import {
    getBaseQuestionNumber,
    getScopedBaseQuestionNumber
} from '../utils/TextNormalizationUtils.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import {
    mergeParsedSchemeChunks,
    assertNoDuplicateQuestionsInMarkScheme
} from '../services/marking/MarkingSchemeParserService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { resolveSubjectProfile } from '../config/subjectProfiles.js';
import type { PageMap } from '../services/marking/ClassificationMapper.js';

describe('DuplicateQuestionScopeService (Phase 1 & Phase 2)', () => {
    it('extracts scoped and unscoped base question numbers cleanly', () => {
        expect(getBaseQuestionNumber('S2-4a')).toBe('4');
        expect(getBaseQuestionNumber('P4-2ci')).toBe('2');
        expect(getScopedBaseQuestionNumber('S2-4a')).toBe('S2-4');
        expect(getScopedBaseQuestionNumber('P4-2ci')).toBe('P4-2');
        expect(getScopedBaseQuestionNumber('04(a)')).toBe('4');
        expect(normalizeSourcePaperId('Chemistry · 2025 · May/June · Paper 1 · QP')).toBe('2025-mayjun-p1');
        expect(normalizeSourcePaperId('4CH1 | 2025 | May/Jun | Paper 1 | GradeMax')).toContain('2025-mayjun-p1');
    });

    it('is a 100% no-op on a normal single-section exam paper', () => {
        const pages: PageMap[] = [
            { pageIndex: 0, category: 'questionAnswer', questions: [{ questionNumber: '1', subQuestions: ['a'] }] },
            { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['a', 'b'] }] },
            { pageIndex: 2, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['c'] }] },
            { pageIndex: 3, category: 'questionAnswer', questions: [{ questionNumber: '3' }] }
        ];
        const res = scopeDuplicateMapperPages(pages);
        expect(res.didScope).toBe(false);
        expect(res.pageMaps.map(p => p.questions.map(q => q.questionNumber))).toEqual([['1'], ['2'], ['2'], ['3']]);
    });

    it('scopes a 2-section quiz (Quiz 4.pdf: Q1-Q6 structured + Q1-Q9 MCQ) and passes PaperSplitterService', () => {
        const pages: PageMap[] = [
            { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: '1', subQuestions: ['a'] }] },
            { pageIndex: 2, category: 'questionAnswer', questions: [{ questionNumber: '2' }] },
            { pageIndex: 3, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['a', 'b', 'c', 'd'] }] },
            { pageIndex: 4, category: 'questionAnswer', questions: [{ questionNumber: '3', subQuestions: ['b'] }] },
            { pageIndex: 5, category: 'questionAnswer', questions: [{ questionNumber: '4', subQuestions: ['a'] }] },
            { pageIndex: 6, category: 'questionAnswer', questions: [{ questionNumber: '5' }] },
            { pageIndex: 7, category: 'questionAnswer', questions: [{ questionNumber: '5', subQuestions: ['b', 'c'] }] },
            { pageIndex: 8, category: 'questionAnswer', questions: [{ questionNumber: '6', subQuestions: ['a', 'b'] }] },
            { pageIndex: 9, category: 'questionAnswer', questions: [{ questionNumber: '6', subQuestions: ['i', 'ii', 'iii'] }] },
            // MCQ section resets at Q1 on page 10
            { pageIndex: 10, category: 'questionAnswer', questions: [{ questionNumber: '1' }, { questionNumber: '2' }] },
            { pageIndex: 11, category: 'questionAnswer', questions: [{ questionNumber: '3' }, { questionNumber: '4' }] },
            { pageIndex: 12, category: 'questionAnswer', questions: [{ questionNumber: '5' }, { questionNumber: '6' }, { questionNumber: '7' }] }
        ];

        const { pageMaps, didScope } = scopeDuplicateMapperPages(pages);
        expect(didScope).toBe(true);

        // Structured half stays unscoped
        expect(pageMaps[0].questions[0].questionNumber).toBe('1');
        expect(pageMaps[4].questions[0].questionNumber).toBe('4');
        // MCQ half gets S2- prefix
        expect(pageMaps[9].questions.map(q => q.questionNumber)).toEqual(['S2-1', 'S2-2']);
        expect(pageMaps[10].questions.map(q => q.questionNumber)).toEqual(['S2-3', 'S2-4']);
        expect(pageMaps[11].questions.map(q => q.questionNumber)).toEqual(['S2-5', 'S2-6', 'S2-7']);

        // PaperSplitterService must NOT reject scoped classification results
        const mockClassification = [
            {
                pageIndex: 5,
                result: {
                    questions: [{ questionNumber: '4', text: 'Glycogen is a highly branched polysaccharide molecule stored in the liver.' }]
                }
            },
            {
                pageIndex: 11,
                result: {
                    questions: [{ questionNumber: 'S2-4', text: 'Which row about the bonding found in primary, secondary, tertiary and quaternary structure of proteins is correct?' }]
                }
            }
        ];
        expect(() => PaperSplitterService.assertSinglePaperClassification(mockClassification, { isPdf: true, pageCount: 14 })).not.toThrow();
    });

    it('handles same-page duplicate Q1s and binds Pass 2 outputs in top-to-bottom order', () => {
        const pages: PageMap[] = [
            {
                pageIndex: 0,
                category: 'questionAnswer',
                questions: [
                    { questionNumber: '1' },
                    { questionNumber: '2' },
                    { questionNumber: '1' }
                ]
            }
        ];
        const { pageMaps, didScope } = scopeDuplicateMapperPages(pages);
        expect(didScope).toBe(true);
        expect(pageMaps[0].questions.map(q => q.questionNumber)).toEqual(['1', '2', 'S2-1']);

        const pass2Extracted = [
            { questionNumber: '1', text: 'Exercise 1A: Solve 2x = 6' },
            { questionNumber: '2', text: 'Exercise 1A: Solve 3x = 9' },
            { questionNumber: '1', text: 'Exercise 1B: Factorise x^2 - 4' }
        ];
        bindScopedQuestionNumbersOnPage(pass2Extracted, pageMaps[0]);
        expect(pass2Extracted.map(q => q.questionNumber)).toEqual(['1', '2', 'S2-1']);
    });

    it('does NOT falsely scope Separate Question Paper (questionOnly) + Loose Answer Sheet (questionAnswer)', () => {
        const pages: PageMap[] = [
            { pageIndex: 0, category: 'questionOnly', questions: [{ questionNumber: '1' }, { questionNumber: '2' }] },
            { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: '1' }, { questionNumber: '2' }] }
        ];
        const res = scopeDuplicateMapperPages(pages);
        expect(res.didScope).toBe(false);
        expect(res.pageMaps[1].questions.map(q => q.questionNumber)).toEqual(['1', '2']);
    });

    it('handles GradeMax topic pack (partial + out-of-order upload + continuation page) via Tier 1 resolution', async () => {
        // Student uploaded Q4 (2025 May/Jun P1 #2), Q3 (2021 Jan P2 #2),
        // continuation of Q2 (2025 Oct/Nov P1 #2 part c, NO pack header!), and Q2 (2025 Oct/Nov P1 #2 a-b)
        const pages: PageMap[] = [
            { pageIndex: 0, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['a', 'b', 'ci', 'cii'], packQuestionNumber: '4', sourcePaperId: '2025 May/Jun Paper 1' }] },
            { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['ai', 'aii', 'aiii', 'aiv', 'b'], packQuestionNumber: '3', sourcePaperId: '2021 Jan Paper 2' }] },
            { pageIndex: 2, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['ci', 'cii'], sourcePaperId: 'Chemistry · 2025 · Oct/Nov · Paper 1 · QP' }] },
            { pageIndex: 3, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['ai', 'aii', 'aiii', 'b'], packQuestionNumber: '2', sourcePaperId: '2025 Oct/Nov Paper 1' }] }
        ];

        const { pageMaps, didScope } = scopeDuplicateMapperPages(pages);
        expect(didScope).toBe(true);
        // Continuation page 2 MUST inherit packQuestionNumber "2" -> P2-2 even though it appeared before page 3!
        expect(pageMaps.map(p => p.questions[0].questionNumber)).toEqual(['P4-2', 'P3-2', 'P2-2', 'P2-2']);

        const studentQuestions = [
            { questionNumber: 'P4-2a', text: 'Lithium reacts with water', marks: 2, packQuestionNumber: '4', sourcePaperId: '2025-mayjun-p1' },
            { questionNumber: 'P3-2ai', text: 'Most abundant gas', marks: 1, packQuestionNumber: '3', sourcePaperId: '2021-jan-p2' },
            { questionNumber: 'P2-2ci', text: 'Wet iron wool 93 - 77', marks: 2, packQuestionNumber: '2', sourcePaperId: '2025-octnov-p1' }
        ];

        const ms = {
            questions: {
                'P2-2ci': { answer: '16/93 * 100 = 17.2%', packQuestionNumber: '2', sourcePaperId: '2025-octnov-p1' },
                'P3-2ai': { answer: 'nitrogen', packQuestionNumber: '3', sourcePaperId: '2021-jan-p2' },
                'P4-2a': { answer: 'effervescence / moves / floats', packQuestionNumber: '4', sourcePaperId: '2025-mayjun-p1' },
                'P5-2ai': { answer: 'white solid/powder/ash', packQuestionNumber: '5', sourcePaperId: '2023-octnov-p2' }
            },
            subQuestionMaxScores: {
                'P2-2ci': 2,
                'P3-2ai': 1,
                'P4-2a': 2,
                'P5-2ai': 1
            }
        };

        const resolved = await resolveDuplicateMarkSchemeMapping(studentQuestions, ms, { disableLlmTieBreaker: true });
        expect(resolved.didResolve).toBe(true);
        expect(resolved.mapping).toEqual({
            'P4-2': 'P4-2',
            'P3-2': 'P3-2',
            'P2-2': 'P2-2'
        });
        expect(resolved.resolvedMarkingScheme.questions['P4-2a'].answer).toContain('effervescence');
        expect(resolved.resolvedMarkingScheme.questions['P2-2ci'].answer).toContain('17.2%');
    });

    it('preserves multi-chunk duplicate MS blocks and resolves header-less GradeMax Q2s via Tier 2 structural fingerprint (0 LLM cost)', async () => {
        // Simulate 3 separate MS chunks all parsed with unscoped "2..." keys for 3 different GradeMax Question 2s
        const chunk0 = {
            examDetails: { board: 'Edexcel', subject: 'Chemistry' },
            subQuestionMaxScores: { '2ai': 1, '2aii': 1, '2aiii': 1, '2b': 2, '2ci': 2, '2cii': 1 },
            questions: {
                '2ai': { answer: 'nitrogen', marks: [{ mark: 'B1', answer: 'nitrogen' }] },
                '2aii': { answer: 'argon', marks: [{ mark: 'B1', answer: 'argon' }] },
                '2aiii': { answer: 'oxygen', marks: [{ mark: 'B1', answer: 'oxygen' }] },
                '2b': { answer: 'heat copper(II) carbonate decomposes to carbon dioxide', marks: [{ mark: 'M1', answer: 'heat' }, { mark: 'M2', answer: 'decomposes' }] },
                '2ci': { answer: '93 - 77 = 16 mm; 16/93 * 100 = 17.2%', marks: [{ mark: 'M1', answer: '16' }, { mark: 'M2', answer: '17.2%' }] },
                '2cii': { answer: 'leave longer / excess iron wool', marks: [{ mark: 'B1', answer: 'excess iron wool' }] }
            }
        };
        const chunk1 = {
            examDetails: { board: 'Edexcel', subject: 'Chemistry' },
            subQuestionMaxScores: { '2ai': 1, '2aii': 1, '2aiii': 1, '2aiv': 1, '2b': 1 },
            questions: {
                '2ai': { answer: 'nitrogen', marks: [{ mark: 'B1', answer: 'nitrogen' }] },
                '2aii': { answer: 'carbon dioxide', marks: [{ mark: 'B1', answer: 'carbon dioxide' }] },
                '2aiii': { answer: 'argon', marks: [{ mark: 'B1', answer: 'argon' }] },
                '2aiv': { answer: 'carbon dioxide', marks: [{ mark: 'B1', answer: 'carbon dioxide' }] },
                '2b': { answer: 'lighted splint squeaky pop', marks: [{ mark: 'B1', answer: 'squeaky pop' }] }
            }
        };
        const chunk2 = {
            examDetails: { board: 'Edexcel', subject: 'Chemistry' },
            subQuestionMaxScores: { '2a': 2, '2b': 1, '2ci': 3, '2cii': 1, '2d': 1 },
            questions: {
                '2a': { answer: 'effervescence fizzing moves floats gets smaller', marks: [{ mark: 'M1', answer: 'effervescence' }, { mark: 'M2', answer: 'moves' }] },
                '2b': { answer: 'A lithium hydroxide and hydrogen', marks: [{ mark: 'B1', answer: 'A' }] },
                '2ci': { answer: 'blue purple pH 10-14 alkaline', marks: [{ mark: 'M1', answer: 'blue' }, { mark: 'M2', answer: 'pH 10-14' }, { mark: 'M3', answer: 'alkaline' }] },
                '2cii': { answer: 'OH-', marks: [{ mark: 'B1', answer: 'OH-' }] },
                '2d': { answer: 'C red', marks: [{ mark: 'B1', answer: 'C' }] }
            }
        };

        const mergedMs = mergeParsedSchemeChunks([chunk0, chunk1, chunk2]);
        expect(mergedMs).not.toBeNull();
        // Must preserve all 3 blocks as distinct scoped keys (2, S2-2, S3-2) and mark as unofficial/topic-pack
        expect(mergedMs.examDetails.isUnofficialOrPractice).toBe(true);
        expect(mergedMs.questions['2ci']).toBeDefined();
        expect(mergedMs.questions['S2-2aiv']).toBeDefined();
        expect(mergedMs.questions['S3-2a']).toBeDefined();
        expect(() => assertNoDuplicateQuestionsInMarkScheme(mergedMs, 'GradeMax_MS.pdf')).not.toThrow();

        // Now student uploads Lithium FIRST (scoped as "2") and Gases-5m SECOND (scoped as "S2-2") — completely different order!
        const studentQuestions = [
            { questionNumber: '2a', text: 'State two observations when lithium reacts with water', studentWork: 'effervescence, disappears', marks: 2 },
            { questionNumber: '2b', text: 'What are the products of the reaction? lithium hydroxide', marks: 1 },
            { questionNumber: '2ci', text: 'Explain the colour and pH of the solution with universal indicator', studentWork: 'blue alkaline OH-', marks: 3 },
            { questionNumber: '2cii', text: 'Formula of ion responsible for pH', studentWork: 'OH-', marks: 1 },
            { questionNumber: 'S2-2ai', text: 'Most abundant gas in atmosphere', studentWork: 'nitrogen', marks: 1 },
            { questionNumber: 'S2-2aii', text: 'Gas that is a compound', studentWork: 'carbon dioxide', marks: 1 },
            { questionNumber: 'S2-2aiii', text: 'Least reactive gas', studentWork: 'argon', marks: 1 },
            { questionNumber: 'S2-2aiv', text: 'Gas formed by complete combustion', marks: 1 },
            { questionNumber: 'S2-2b', text: 'Describe test for hydrogen gas', studentWork: 'lighted splint squeaky pop', marks: 1 }
        ];

        const resolved = await resolveDuplicateMarkSchemeMapping(studentQuestions, mergedMs, { disableLlmTieBreaker: true });
        expect(resolved.didResolve).toBe(true);
        // Student's "2" (Lithium) MUST map to MS's "S3-2" (Lithium), NOT MS's "2" (Wet iron wool)!
        expect(resolved.mapping['2']).toBe('S3-2');
        expect(resolved.mapping['S2-2']).toBe('S2-2');
        expect(resolved.resolvedMarkingScheme.questions['2a'].answer).toContain('effervescence');
        expect(resolved.resolvedMarkingScheme.questions['2cii'].answer).toBe('OH-');
        expect(resolved.resolvedMarkingScheme.questions['S2-2b'].answer).toContain('squeaky pop');
    });

    it('separates adjacent standalone Q1s across consecutive pages in a compiled topic pack (Plumi 31-question pack)', () => {
        // Reproduces Plumi Edexcel GCSE Maths compiled pack where Page 19 has standalone Q1 (frequency polygon)
        // and Page 20 immediately starts with another standalone Q1 (HCF), followed by Q9a/b and Q1 (calculator).
        const pages: PageMap[] = [
            { pageIndex: 2, category: 'questionAnswer', questions: [{ questionNumber: '4' }] },
            { pageIndex: 3, category: 'questionAnswer', questions: [{ questionNumber: '7' }] },
            { pageIndex: 4, category: 'questionAnswer', questions: [{ questionNumber: '20' }, { questionNumber: '12' }] },
            { pageIndex: 5, category: 'questionAnswer', questions: [{ questionNumber: '2' }, { questionNumber: '12' }] },
            { pageIndex: 16, category: 'questionAnswer', questions: [{ questionNumber: '10' }, { questionNumber: '10' }] },
            { pageIndex: 17, category: 'questionAnswer', questions: [{ questionNumber: '7' }, { questionNumber: '9' }] },
            { pageIndex: 18, category: 'questionAnswer', questions: [{ questionNumber: '21' }, { questionNumber: '14' }] },
            { pageIndex: 19, category: 'questionAnswer', questions: [{ questionNumber: '1' }] },
            {
                pageIndex: 20,
                category: 'questionAnswer',
                questions: [
                    { questionNumber: '1' },
                    { questionNumber: '9', subQuestions: ['a', 'b'] },
                    { questionNumber: '1' }
                ]
            }
        ];

        const { pageMaps, didScope } = scopeDuplicateMapperPages(pages);
        expect(didScope).toBe(true);

        const p19 = pageMaps.find(p => p.pageIndex === 19)!;
        const p20 = pageMaps.find(p => p.pageIndex === 20)!;
        // Page 19's Q1 and Page 20's first Q1 MUST receive distinct scoped keys so Pass 2 never merges/overwrites p19!
        expect(p19.questions.map(q => q.questionNumber)).toEqual(['S3-1']);
        expect(p20.questions.map(q => q.questionNumber)).toEqual(['S4-1', 'S4-9', 'S5-1']);
        expect(p19.questions[0].questionNumber).not.toBe(p20.questions[0].questionNumber);
    });

    it('does NOT falsely scope same-page or cross-page AQA decimal sub-questions (01.1, 01.2, 01.3, 02.1..04.1)', () => {
        const pages: PageMap[] = [
            {
                pageIndex: 0,
                category: 'questionAnswer',
                questions: [
                    { questionNumber: '01.1' },
                    { questionNumber: '01.2' },
                    { questionNumber: '01.3' },
                    { questionNumber: '02.1' },
                    { questionNumber: '02.2' },
                    { questionNumber: '02.3' },
                    { questionNumber: '03.1' }
                ]
            },
            {
                pageIndex: 1,
                category: 'questionAnswer',
                questions: [
                    { questionNumber: '03.2' },
                    { questionNumber: '03.3' },
                    { questionNumber: '03.4' },
                    { questionNumber: '04.1' }
                ]
            }
        ];

        const { pageMaps, didScope } = scopeDuplicateMapperPages(pages);
        expect(didScope).toBe(false);
        expect(pageMaps[0].questions.map(q => q.questionNumber)).toEqual(['01.1', '01.2', '01.3', '02.1', '02.2', '02.3', '03.1']);
        expect(pageMaps[1].questions.map(q => q.questionNumber)).toEqual(['03.2', '03.3', '03.4', '04.1']);
    });

    it('matches scoped student questions (S2-1, S5-2, S8-3) to an unscoped single-paper custom uploaded mark scheme without tearing down to Generic Mode', async () => {
        const customAqaScheme = {
            examDetails: {
                board: 'AQA',
                subject: 'Citizenship Studies',
                qualification: 'GCSE',
                paperCode: '8100/2',
                exam_series: 'Specimen'
            },
            subQuestionMaxScores: {
                '1.1': 1, '1.2': 2, '1.3': 4,
                '2.1': 1, '2.2': 2, '2.3': 4,
                '3.1': 1, '3.2': 1, '3.3': 2, '3.4': 4,
                '4.1': 1
            },
            questions: {
                '1.1': { answer: 'B', marks: [{ mark: 'AO1', answer: 'B' }] },
                '1.2': { answer: 'Multiple identity explanation + example', marks: [{ mark: 'AO1', answer: 'Account' }, { mark: 'AO1', answer: 'Example' }] },
                '1.3': { paradigm: 'LEVEL_OF_RESPONSE', totalMarks: 4, levels: [{ level: 2, markRange: '3-4', descriptor: 'Good application' }] },
                '2.1': { answer: 'C', marks: [{ mark: 'AO1', answer: 'C' }] },
                '2.2': { answer: 'Charter impartiality / publicly funded', marks: [{ mark: 'AO1', answer: 'Reason 1' }, { mark: 'AO1', answer: 'Reason 2' }] },
                '2.3': { paradigm: 'LEVEL_OF_RESPONSE', totalMarks: 4, levels: [{ level: 2, markRange: '3-4', descriptor: 'Good application' }] },
                '3.1': { answer: 'D', marks: [{ mark: 'AO1', answer: 'D' }] },
                '3.2': { answer: 'Movement of citizens from own country to another', marks: [{ mark: 'AO1', answer: 'Definition' }] },
                '3.3': { answer: 'Civil war, persecution, unemployment', marks: [{ mark: 'AO1', answer: 'Reason 1' }, { mark: 'AO1', answer: 'Reason 2' }] },
                '3.4': { paradigm: 'LEVEL_OF_RESPONSE', totalMarks: 4, levels: [{ level: 2, markRange: '3-4', descriptor: 'Good application' }] },
                '4.1': { answer: 'D', marks: [{ mark: 'AO1', answer: 'D' }] }
            }
        };

        const individualQuestions = [
            { questionNumber: '1.1', text: 'Question 01.1' },
            { questionNumber: 'S2-1', text: '01.1' },
            { questionNumber: 'S3-1', text: '01.2' },
            { questionNumber: 'S5-2.1', text: 'Question 02.1' },
            { questionNumber: 'S5-2.2', text: 'Question 02.2' },
            { questionNumber: 'S5-2.3', text: 'Question 02.3' },
            { questionNumber: 'S8-3', text: '03.4' },
            { questionNumber: 'S8-4', text: '04.1' }
        ];

        const subjectProfile = resolveSubjectProfile({ subject: 'Citizenship Studies', paperCode: '8100/2' });
        const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
            individualQuestions,
            { questions: individualQuestions },
            null,
            customAqaScheme,
            false,
            subjectProfile
        );

        const schemes = Array.from(result.markingSchemesMap.values());
        expect(schemes.length).toBeGreaterThanOrEqual(6);
        for (const s of schemes) {
            expect(s.isGeneric).toBe(false);
            expect(s.subQuestionNumbers.length).toBeGreaterThan(0);
        }
        const s5_2 = schemes.find(s => s.questionNumber === 'S5-2');
        expect(s5_2).toBeDefined();
        expect(s5_2.isGeneric).toBe(false);
        expect(s5_2.subQuestionNumbers).toEqual(['2.1', '2.2', '2.3']);
        expect(s5_2.totalMarks).toBe(7);

        const s8_3 = schemes.find(s => s.questionNumber === 'S8-3');
        expect(s8_3).toBeDefined();
        expect(s8_3.isGeneric).toBe(false);
        expect(s8_3.subQuestionNumbers).toEqual(['3.1', '3.2', '3.3', '3.4']);
    });

    it('never tears down matched custom-scheme questions to Generic Mode even when < 20% of groups match', async () => {
        const partialCustomScheme = {
            examDetails: { board: 'AQA', subject: 'Citizenship Studies', paperCode: '8100/2' },
            subQuestionMaxScores: { '1.1': 1 },
            questions: {
                '1.1': { answer: 'B', marks: [{ mark: 'AO1', answer: 'B' }] }
            }
        };

        // 11 parent groups, only Q1 exists in the uploaded custom scheme (1/11 = 9.1% < 20%)
        const individualQuestions = Array.from({ length: 11 }, (_, i) => ({
            questionNumber: String(i + 1),
            text: `Question ${i + 1}`
        }));

        const subjectProfile = resolveSubjectProfile({ subject: 'Citizenship Studies', paperCode: '8100/2' });
        const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
            individualQuestions,
            { questions: individualQuestions },
            null,
            partialCustomScheme,
            false,
            subjectProfile
        );

        const q1Scheme = Array.from(result.markingSchemesMap.values()).find(s => s.questionNumber === '1');
        expect(q1Scheme).toBeDefined();
        expect(q1Scheme.isGeneric).toBe(false);
        expect(q1Scheme.totalMarks).toBe(1);
    });
});
