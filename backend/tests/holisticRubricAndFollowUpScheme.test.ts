import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { normalizeMarkingScheme } from '../services/marking/MarkingInstructionService.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { resolveSubjectProfile } from '../config/subjectProfiles.js';

describe('Standalone Holistic Rubric Parsing & Orchestration', () => {
    const paper1CLevels = [
        { level: 5, markRange: '13-15', descriptor: 'Fully answers the question with a clear, focused argument. Full, accurate explanations.' },
        { level: 4, markRange: '10-12', descriptor: 'Demands of question are addressed. Relevant knowledge mostly explained.' },
        { level: 3, markRange: '7-9', descriptor: 'Demands of the question only partially addressed. Contains analysis lacking development.' },
        { level: 2, markRange: '4-6', descriptor: 'Some understanding of the demands of the question. Limited analysis present.' },
        { level: 1, markRange: '1-3', descriptor: 'Little understanding of the demands of the question. Response is descriptive.' }
    ];

    it('promotes a non-numeric standalone holistic rubric (e.g. IB Paper 1C) to key "1" instead of dropping it', () => {
        const rawParsed: any = {
            examDetails: {
                board: 'IB',
                subject: 'Psychology',
                qualification: 'IB',
                paperCode: 'Paper 1C'
            },
            subQuestionMaxScores: {
                essay_rubric: 15
            },
            questions: {
                essay_rubric: {
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Holistic Paper 1C Essay Rubric',
                    levels: paper1CLevels,
                    marks: [{ mark: 'Level of Response', answer: 'Band 1-5', comments: 'Max 15 marks' }]
                }
            }
        };

        const canonical = (MarkingSchemeParserService as any).canonicalizeParsedScheme(rawParsed);
        expect(canonical.isHolisticRubric).toBe(true);
        expect(Object.keys(canonical.questions)).toEqual(['1']);
        expect(canonical.subQuestionMaxScores['1']).toBe(15);
        expect(canonical.questions['1'].levels).toHaveLength(5);
    });

    it('recovers a standalone holistic rubric from sharedLevelGrids when questions is empty', () => {
        const rawParsed: any = {
            examDetails: { board: 'IB', subject: 'Psychology', paperCode: 'Paper 1C' },
            subQuestionMaxScores: {},
            questions: {},
            sharedLevelGrids: [{ maxMarks: 15, levels: paper1CLevels }]
        };

        const canonical = (MarkingSchemeParserService as any).canonicalizeParsedScheme(rawParsed);
        expect(canonical.isHolisticRubric).toBe(true);
        expect(canonical.questions['1']).toBeDefined();
        expect(canonical.questions['1'].levels).toHaveLength(5);
        expect(canonical.subQuestionMaxScores['1']).toBe(15);
    });

    it('still drops non-numeric rubric grid keys when numbered exam questions are present', () => {
        const rawParsed: any = {
            examDetails: { board: 'AQA', subject: 'History', paperCode: '8145' },
            subQuestionMaxScores: { '1': 4, '2': 8, evaluation_grid: 16 },
            questions: {
                '1': { paradigm: 'KEYWORD_POINT', marks: [{ mark: '1 mark', answer: 'Point A' }] },
                '2': { paradigm: 'LEVEL_OF_RESPONSE', levels: paper1CLevels, marks: [{ mark: 'AO1', answer: 'LoR' }] },
                evaluation_grid: { paradigm: 'LEVEL_OF_RESPONSE', levels: paper1CLevels, marks: [] }
            }
        };

        const canonical = (MarkingSchemeParserService as any).canonicalizeParsedScheme(rawParsed);
        expect(canonical.isHolisticRubric).toBeUndefined();
        expect(Object.keys(canonical.questions).sort()).toEqual(['1', '2']);
        expect(canonical.subQuestionMaxScores.evaluation_grid).toBeUndefined();
    });

    it('binds a standalone Paper 1C holistic rubric to Q1 and formats non-empty [OFFICIAL SCHEME] with MAX SCORE 15', async () => {
        const inputMarkingScheme = {
            examDetails: {
                board: 'IB',
                subject: 'Psychology',
                qualification: 'IB',
                paperCode: 'Paper 1C'
            },
            isHolisticRubric: true,
            subQuestionMaxScores: { '1c': 15 },
            questions: {
                '1c': {
                    questionNumber: '1c',
                    paradigm: 'LEVEL_OF_RESPONSE',
                    answer: 'Paper 1C Holistic Essay Rubric (15 marks)',
                    levels: paper1CLevels,
                    marks: [{ mark: 'Level of Response', answer: 'Holistic band assessment', comments: 'Max 15 marks' }]
                }
            }
        };

        const subjectProfile = resolveSubjectProfile({ subject: 'Psychology', paperCode: 'Paper 1C' });
        const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
            [
                {
                    questionNumber: '1',
                    text: 'In the context of learning and cognition, evaluate the role of neurotransmission with reference to measurement'
                }
            ],
            { questions: [{ questionNumber: '1', text: 'In the context of learning and cognition, evaluate the role of neurotransmission with reference to measurement' }] },
            'Paper 1C',
            inputMarkingScheme,
            false,
            subjectProfile
        );

        const schemeEntry = Array.from(result.markingSchemesMap.values())[0];
        expect(schemeEntry).toBeDefined();
        expect(schemeEntry.totalMarks).toBe(15);

        const normalized = normalizeMarkingScheme(schemeEntry);
        expect(normalized).not.toBeNull();
        const formatted = MarkingPromptService.formatMarkingSchemeForPrompt(normalized!, { subjectFamily: 'HUMANITIES_ESSAY' });
        expect(formatted).toContain('[MAX SCORE: 15]');
        expect(formatted).toContain('[LEVEL DESCRIPTORS]');
        expect(formatted).toContain('13-15');
    });

    it('falls back to generic mode instead of emitting an empty [OFFICIAL SCHEME] when custom scheme has 0 questions', async () => {
        const emptyScheme = {
            examDetails: { board: 'IB', subject: 'Psychology', paperCode: 'Paper 1C' },
            subQuestionMaxScores: {},
            questions: {}
        };

        const subjectProfile = resolveSubjectProfile({ subject: 'Psychology' });
        const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
            [{ questionNumber: '1', text: 'Evaluate the role of neurotransmission (15 marks)' }],
            { questions: [{ questionNumber: '1', text: 'Evaluate the role of neurotransmission (15 marks)' }] },
            null,
            emptyScheme,
            false,
            subjectProfile,
            null,
            undefined,
            { skipDbDetectionReason: 'Unit test' }
        );

        const schemeEntry = Array.from(result.markingSchemesMap.values())[0];
        expect(schemeEntry).toBeDefined();
        expect(schemeEntry.isGeneric).toBe(true);
    });
});
