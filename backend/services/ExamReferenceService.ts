import { getFirestore } from '../config/firebase.js';
import { detectCanonicalQualification, getShortExamBoard, getShortSubjectName } from './marking/MarkingHelpers.js';
import { sanitizePaperCodeForTitle } from '../utils/TextNormalizationUtils.js';
import { inferSubjectFromCode, normalizeFullPaperCode } from '../domain/curriculum/index.js';
import { hasSeriesConflict } from './marking/questionDetectionService.js';

export class ExamReferenceService {
    private static db = getFirestore();

    // [HELPER] Generate simplified fallbacks for Summer/June/May equivalence AND slug parsing
    public static generateFallbacks(input: string): string[] {
        // Normalize input for base generation
        const lowerInput = input.toLowerCase()
            .replace(/\bmathematics\b/g, 'maths')
            .replace(/\benglish language\b/g, 'englang')
            .replace(/\beng lang\b/g, 'englang')
            .replace(/\benglish literature\b/g, 'englit')
            .replace(/\beng lit\b/g, 'englit');
        let variations = [input, lowerInput];

        // 1. Handle Slugs (replace - and _ with spaces or slashes)
        if (/[_\-]/.test(lowerInput)) {
            const spaceVariation = lowerInput.replace(/[_\-]/g, ' ');
            const slashVariation = lowerInput.replace(/[_\-]/g, '/');
            variations.push(spaceVariation, slashVariation);
        }

        // 2. Handle real MonthYear concatenation ONLY (e.g. "nov2024" -> "nov 2024", "november2020" -> "november 2020", "jun25" -> "jun 2025")
        // Never match arbitrary paper codes such as "wbi11" -> "wbi 2011".
        const monthYearRegex = /^(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|summer|winter|autumn|spring)((?:19|20)?\d{2})$/i;
        const expandedVariations = [...variations];

        variations.forEach(v => {
            // Split chunks by space or slash and check each chunk
            const chunks = v.split(/[\s/]+/);
            let hasConcat = false;
            const newChunks = chunks.map(c => {
                if (monthYearRegex.test(c)) {
                    hasConcat = true;
                    return c.replace(monthYearRegex, (_, month, yr) => {
                        const fullYear = yr.length === 2 ? `20${yr}` : yr;
                        return `${month} ${fullYear}`;
                    });
                }
                return c;
            });

            if (hasConcat) {
                expandedVariations.push(newChunks.join(' '));
                expandedVariations.push(newChunks.join('/'));
            }
        });
        variations = expandedVariations;

        // 3. Map Short Months to Full Months (e.g. "nov" -> "november")
        const monthMap: Record<string, string> = {
            'jan': 'january', 'feb': 'february', 'mar': 'march', 'apr': 'april', 'may': 'may', 'jun': 'june',
            'jul': 'july', 'aug': 'august', 'sep': 'september', 'oct': 'october', 'nov': 'november', 'dec': 'december'
        };

        const mappedVariations: string[] = [];
        variations.forEach(v => {
            // Split to ensure we accurately replace full words only
            const words = v.split(/[\s/]+/);
            let hasShortMonth = false;
            const newWords = words.map(w => {
                if (monthMap[w]) {
                    hasShortMonth = true;
                    return monthMap[w];
                }
                return w;
            });

            if (hasShortMonth) {
                mappedVariations.push(newWords.join(' '));
            }
        });
        variations.push(...mappedVariations);

        // 4. Handle Summer/June/May equivalence (Existing Logic)
        const yearMatch = input.match(/(?:19|20)\d{2}/);
        const yearStr = yearMatch ? yearMatch[0] : '';
        const suffix = yearStr ? ` ${yearStr}` : '';

        const summerMonths = ['Summer', 'June', 'May'];
        const summerRegex = /\b(june|may|summer)\b/i;

        const summerVariations: string[] = [];
        variations.forEach(v => {
            if (summerRegex.test(v)) {
                for (const m of summerMonths) {
                    const sv = v.replace(summerRegex, m);
                    if (!variations.includes(sv)) summerVariations.push(sv);

                    // Year handling
                    if (yearStr) {
                        const svWithYear = sv.includes(yearStr) ? sv : `${sv}${suffix}`;
                        if (!variations.includes(svWithYear)) summerVariations.push(svWithYear);
                    }
                }
            }
        });

        // Final Merge
        const all = [...variations, ...summerVariations];
        return Array.from(new Set(all));
    }

    /**
     * Extracts an explicit exam paper code (e.g. "WBI11/01", "9MA0/01", "1MA1/2H", "9701/22")
     * from a user or dropdown paper string, normalized via `normalizeFullPaperCode`.
     */
    public static extractExplicitPaperCode(input: string): string | null {
        const upper = String(input || '').toUpperCase();
        if (!upper.trim()) return null;
        const patterns = [
            /\b([A-Z]\d{3}\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
            /\b([A-Z]{3}\d{2}\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
            /\b(\d[A-Z]{2}\d\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
            /\b(\d{4}\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
        ];
        for (const re of patterns) {
            const m = upper.match(re);
            if (!m) continue;
            const candidate = m[1].replace(/\s+/g, '').replace(/-/g, '/');
            if (/^(19|20)\d{2}\//.test(candidate)) continue;
            return normalizeFullPaperCode(candidate) || candidate;
        }
        return null;
    }

    /**
     * Scores a normalized exam metadata entry against search variations.
     * Shared by `findPaper` and `findMarkingSchemeByPaper`.
     * Hard-rejects (score 0) when `rawInput` specifies a conflicting paper code or sitting.
     */
    private static scoreMetadataMatch(meta: {
        exam_board?: string;
        exam_code?: string;
        exam_series?: string;
        subject?: string;
        qualification?: string;
        tier?: string;
    }, searchVariations: string[], rawInput?: string): number {
        if (!meta || !meta.exam_code || !meta.exam_series) return 0;

        if (rawInput && rawInput.trim()) {
            const explicitInputCode = this.extractExplicitPaperCode(rawInput);
            const normalizedMetaCode = normalizeFullPaperCode(meta.exam_code);
            if (explicitInputCode && normalizedMetaCode && explicitInputCode !== normalizedMetaCode) {
                return 0;
            }
            if (hasSeriesConflict(rawInput, meta.exam_series, meta.exam_board)) {
                return 0;
            }
        }

        // Common "fluff" words that users type but aren't strictly in the database metadata
        const stopWords = new Set(['gcse', 'igcse', 'alevel', 'a-level', 'ial', 'as', 'olevel', 'o-level', 'ib', 'ap', 'national', 'level', 'tier', 'paper', 'exam', 'the', 'for']);
        const normalize = (t: string) => t.toLowerCase()
            .replace(/\bmathematics\b/g, 'maths')
            .replace(/\benglish language\b/g, 'englang')
            .replace(/\beng lang\b/g, 'englang')
            .replace(/\benglish literature\b/g, 'englit')
            .replace(/\beng lit\b/g, 'englit')
            .replace(/[-,/]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const pCode = normalize(meta.exam_board || '') + ' ' +
            normalize(meta.subject || meta.qualification || '') + ' ' +
            normalize(meta.exam_code || '') + ' ' +
            normalize(meta.exam_series || '') +
            (meta.tier ? ' ' + normalize(meta.tier) : '');
        const pTokens = pCode.split(/\s+/);

        // Clean exam code for exact substring matching (e.g., "8300/1f" -> "83001f")
        const exactCode = (meta.exam_code || '').toLowerCase().replace(/[\s\-\/]/g, '');
        const exactYearMatch = (meta.exam_series || '').match(/(?:19|20)\d{2}/);
        const exactYear = exactYearMatch ? exactYearMatch[0] : null;

        let paperBestScore = 0;

        searchVariations.forEach(v => {
            const nv = normalize(v);
            const rawInputTokens = nv.split(/\s+/).filter(t => t.length > 0 && /[a-z0-9]/i.test(t));
            if (rawInputTokens.length === 0) return;

            // Remove fluff words before scoring
            const inputTokens = rawInputTokens.filter(t => !stopWords.has(t));

            let matchScore = 0;
            let matchedTokens = 0;

            // 1. Calculate Token Overlap
            inputTokens.forEach(it => {
                const matched = pTokens.some(pt => {
                    if (pt === it) return true;
                    if (/^\d+$/.test(pt) && /^\d+$/.test(it)) return parseInt(pt) === parseInt(it);
                    // Allow partial overlap only for longer strings to avoid false positives
                    return (pt.length > 3 && it.length > 3) && (pt.includes(it) || it.includes(pt));
                });

                if (matched) {
                    matchedTokens++;
                    matchScore += 1;
                }
            });

            // 2. Heavy Bonus for Exact Exam Code Match (Crucial for disambiguation)
            const rawInputNoSpaces = v.toLowerCase().replace(/[\s\-\/]/g, '');
            if (exactCode && exactCode.length > 2 && rawInputNoSpaces.includes(exactCode)) {
                matchScore += 10;
            }

            // 3. Heavy Bonus for Exact Year Match
            if (exactYear && rawInputNoSpaces.includes(exactYear)) {
                matchScore += 5;
            }

            // 4. Heavy Penalty for Year Contradiction (Prevents grabbing 2024 when asking for 2025)
            const inputYearMatch = v.match(/(?:19|20)\d{2}/);
            if (inputYearMatch && exactYear && inputYearMatch[0] !== exactYear) {
                matchScore -= 20;
            }

            // Only consider it a valid candidate if it matched the exam code OR matched at least 2 strong tokens
            if (matchScore > 0 && (matchScore >= 10 || matchedTokens >= 2)) {
                paperBestScore = Math.max(paperBestScore, matchScore);
            }
        });

        return paperBestScore;
    }

    /**
     * Direct Firestore doc lookup for a `fullExamPapers` document by ID (no fuzzy search).
     */
    public static async getPaperById(docId: string): Promise<any | null> {
        const trimmed = String(docId || '').trim();
        if (!trimmed || trimmed.includes('/')) return null;
        try {
            const doc = await this.db.collection('fullExamPapers').doc(trimmed).get();
            if (doc.exists) {
                return { id: doc.id, ...doc.data() };
            }
        } catch (err) {
            console.warn(`[EXAM-REF] getPaperById("${trimmed}") failed:`, err instanceof Error ? err.message : String(err));
        }
        return null;
    }

    /**
     * Direct Firestore doc lookup for a `markingSchemes` document by ID (no fuzzy search).
     */
    public static async getMarkingSchemeById(docId: string): Promise<{ id: string; data: any } | null> {
        const trimmed = String(docId || '').trim();
        if (!trimmed || trimmed.includes('/')) return null;
        try {
            const doc = await this.db.collection('markingSchemes').doc(trimmed).get();
            if (doc.exists) {
                return { id: doc.id, data: doc.data() };
            }
        } catch (err) {
            console.warn(`[EXAM-REF] getMarkingSchemeById("${trimmed}") failed:`, err instanceof Error ? err.message : String(err));
        }
        return null;
    }

    /**
     * Finds an exam paper by ID or by searching with simplified fallbacks
     */
    public static async findPaper(paperInput: string): Promise<any | null> {
        // 1. Try direct ID lookup first (Catches Main Page links)
        try {
            const directDoc = await this.db.collection('fullExamPapers').doc(paperInput).get();
            if (directDoc.exists) {
                return { id: directDoc.id, ...directDoc.data() };
            }
        } catch (err) {
            console.log(`[EXAM-REF] Input "${paperInput}" is not a valid doc ID, proceeding to search.`);
        }

        console.log(`ℹ️ [EXAM-REF] Looking for paper via search: ${paperInput}`);
        const paperSnapshot = await this.db.collection('fullExamPapers').get();
        const papers = paperSnapshot.docs.map(d => ({ id: d.id, ...d.data() }));

        const normalizedInput = paperInput.toLowerCase().trim();
        const searchVariations = this.generateFallbacks(normalizedInput);
        console.log(`ℹ️ [EXAM-REF] Searching papers with variations: ${JSON.stringify(searchVariations)}`);

        let bestPaper: any = null;
        let bestScore = 0;

        papers.forEach((p: any) => {
            const score = this.scoreMetadataMatch(p.metadata, searchVariations, paperInput);
            if (score > bestScore) {
                bestScore = score;
                bestPaper = p;
            }
        });

        const paperDoc = bestPaper;
        if (!paperDoc) {
            console.log(`❌ [EXAM-REF] No paper found for request: "${paperInput}"`);
            const sampleIds = papers.slice(0, 5).map((p: any) => `${p.metadata?.exam_code} (${p.metadata?.exam_series})`);
            console.log(`ℹ️ [EXAM-REF] Sample DB Patterns: ${sampleIds.join(', ')}`);
        } else {
            console.log(`✅ [EXAM-REF] Best match: ${paperDoc.metadata?.exam_code} (${paperDoc.metadata?.exam_series}) with score ${bestScore}`);
        }

        return paperDoc || null;
    }

    /**
     * Finds a marking scheme in `markingSchemes` by document ID or by searching with the same
     * fallback + scoring rules as `findPaper` (handles mark-scheme-only DB entries missing from `fullExamPapers`).
     */
    public static async findMarkingSchemeByPaper(paperInput: string): Promise<{ id: string; data: any } | null> {
        const trimmed = String(paperInput || '').trim();
        if (!trimmed) return null;

        // 1. Try direct doc ID lookup first
        try {
            const directDoc = await this.db.collection('markingSchemes').doc(trimmed).get();
            if (directDoc.exists) {
                return { id: directDoc.id, data: directDoc.data() };
            }
        } catch (err) {
            console.log(`[EXAM-REF] Scheme input "${trimmed}" is not a valid doc ID, proceeding to search.`);
        }

        console.log(`ℹ️ [EXAM-REF] Looking for marking scheme via paper search: ${trimmed}`);
        const schemeSnapshot = await this.db.collection('markingSchemes').get();
        const schemes = schemeSnapshot.docs.map(d => ({ id: d.id, ...d.data() }));

        const normalizedInput = trimmed.toLowerCase();
        const searchVariations = this.generateFallbacks(normalizedInput);

        let bestScheme: any = null;
        let bestScore = 0;

        schemes.forEach((doc: any) => {
            const meta = doc.examDetails || doc.metadata || {};
            const normalizedMeta = {
                exam_board: meta.exam_board || meta.board || '',
                exam_code: meta.exam_code || meta.paperCode || meta.code || '',
                exam_series: meta.exam_series || meta.series || meta.date || '',
                subject: meta.subject || '',
                qualification: meta.qualification || '',
                tier: meta.tier || '',
            };
            const score = this.scoreMetadataMatch(normalizedMeta, searchVariations, trimmed);
            if (score > bestScore) {
                bestScore = score;
                bestScheme = doc;
            }
        });

        if (!bestScheme) {
            console.log(`❌ [EXAM-REF] No marking scheme found for request: "${trimmed}"`);
            return null;
        }

        const bestMeta = bestScheme.examDetails || bestScheme.metadata || {};
        console.log(`✅ [EXAM-REF] Best marking scheme match: ${bestMeta.paperCode || bestMeta.exam_code} (${bestMeta.exam_series || bestMeta.series}) with score ${bestScore}`);
        return { id: bestScheme.id, data: bestScheme };
    }

    /**
     * Returns up to `limit` marking schemes sharing the same normalized paper code
     * (used by LLM sitting disambiguation for undated papers or sitting mismatches).
     */
    public static async findMarkingSchemesByCode(paperCode: string, limit = 8): Promise<Array<{ id: string; data: any }>> {
        const normTarget = normalizeFullPaperCode(paperCode);
        if (!normTarget) return [];
        const schemeSnapshot = await this.db.collection('markingSchemes').get();
        const matches: Array<{ id: string; data: any }> = [];
        for (const doc of schemeSnapshot.docs) {
            const data = doc.data();
            const meta = data?.examDetails || data?.metadata || {};
            const rawCode = String(meta.paperCode || meta.exam_code || meta.code || '').trim();
            if (normalizeFullPaperCode(rawCode) === normTarget) {
                matches.push({ id: doc.id, data });
            }
            if (matches.length >= limit) break;
        }
        return matches;
    }

    /**
     * Finds a marking scheme matching the paper metadata using simplified fallbacks
     */
    public static async findMarkingScheme(paperMetadata: any): Promise<{ id: string, data: any } | null> {
        if (!paperMetadata) return null;

        const paperCode = paperMetadata.exam_code || paperMetadata.code;
        const paperSeries = paperMetadata.exam_series;

        const schemeSearchVariations = this.generateFallbacks(paperSeries);
        console.log(`ℹ️ [EXAM-REF] Looking for scheme via Metadata: ${paperCode} / ${paperSeries} (Variations: ${JSON.stringify(schemeSearchVariations)})`);

        // Limit to 10 for Firestore 'in' query safety
        const queryVariations = schemeSearchVariations.slice(0, 10);

        let metaSnapshot = await this.db.collection('markingSchemes')
        .where('examDetails.paperCode', '==', paperCode)
        .where('examDetails.exam_series', 'in', queryVariations)
        .limit(1)
        .get();

        if (metaSnapshot.empty && paperCode?.includes('/')) {
            const altCode = paperCode.replace('/', '-');
            console.log(`ℹ️ [EXAM-REF] Retrying scheme search with alt code: ${altCode}`);
            metaSnapshot = await this.db.collection('markingSchemes')
            .where('examDetails.paperCode', '==', altCode)
            .where('examDetails.exam_series', 'in', queryVariations)
            .limit(1)
            .get();
        }

        if (!metaSnapshot.empty) {
            const doc = metaSnapshot.docs[0];
            const data = doc.data();
            console.log(`✅ [EXAM-REF] Found scheme via Metadata Match: ${doc.id} (${data?.examDetails?.exam_series})`);
            return { id: doc.id, data };
        }

        return null;
    }

    /**
     * Formats metadata for display (e.g. "JUN2023" -> "June 2023")
     */
    public static formatMetadataDisplay(meta: any): { series: string, tier: string, tierCode: string, qualification: string, isAlevel: boolean, isGcse: boolean } {
        let formattedSeries = meta.exam_series || meta.session || meta.series || '';
        if (formattedSeries && /^[A-Z]{3}\d{4}$/.test(formattedSeries)) {
            const monthMap: Record<string, string> = {
                'JAN': 'January', 'FEB': 'February', 'MAR': 'March', 'APR': 'April', 'MAY': 'May', 'JUN': 'June',
                'JUL': 'July', 'AUG': 'August', 'SEP': 'September', 'OCT': 'October', 'NOV': 'November', 'DEC': 'December'
            };
            const monthCode = formattedSeries.substring(0, 3).toUpperCase();
            const year = formattedSeries.substring(3);
            if (monthMap[monthCode]) formattedSeries = `${monthMap[monthCode]} ${year}`;
        }

        const board = String(meta.exam_board || meta.board || '').trim();
        const code = String(meta.exam_code || meta.paperCode || meta.code || '').trim().toLowerCase();
        const qualification = detectCanonicalQualification({
            rawQual: meta.qualification,
            rawSubject: meta.subject,
            board,
            paperCode: code
        });

        const isAlevel = qualification === 'A-Level' || qualification === 'IAL' || qualification === 'AS-Level' || qualification === 'International AS';
        const isGcse = qualification === 'GCSE';
        const isIgcse = qualification === 'IGCSE';
        const isCie = board.toLowerCase() === 'cie' || board.toLowerCase().includes('cambridge');

        let formattedTier = '';
        let tierCode = 'All';
        let rawTier = String(meta.tier || '').trim().toLowerCase();

        if (qualification === 'IB') {
            if (/\bhl\b|higher\s+level/i.test(rawTier) || /\bhl\b/i.test(code)) {
                formattedTier = 'HL';
                tierCode = 'HL';
            } else if (/\bsl\b|standard\s+level/i.test(rawTier) || /\bsl\b/i.test(code)) {
                formattedTier = 'SL';
                tierCode = 'SL';
            }
        } else if (qualification === 'AP') {
            if (/frq|free[- ]?response/i.test(rawTier) || /frq/i.test(code)) {
                formattedTier = 'FRQ';
                tierCode = 'FRQ';
            }
        } else if (isIgcse && isCie) {
            // Cambridge IGCSE uses Extended / Core (papers 2/4/6 are Extended, 1/3/5 are Core)
            if (/extended|higher|ext\b/i.test(rawTier)) {
                formattedTier = 'Extended';
                tierCode = 'Ext';
            } else if (/core|foundation/i.test(rawTier)) {
                formattedTier = 'Core';
                tierCode = 'Core';
            } else {
                const variantMatch = code.match(/\/(\d)\d$/);
                if (variantMatch) {
                    const comp = parseInt(variantMatch[1], 10);
                    if ([2, 4, 6].includes(comp)) {
                        formattedTier = 'Extended';
                        tierCode = 'Ext';
                    } else if ([1, 3, 5].includes(comp)) {
                        formattedTier = 'Core';
                        tierCode = 'Core';
                    }
                }
            }
        } else if (isGcse || isIgcse) {
            // UK GCSE & Edexcel IGCSE use Higher Tier / Foundation Tier
            if (!rawTier || (rawTier !== 'h' && rawTier !== 'f' && rawTier !== 'higher' && rawTier !== 'foundation')) {
                const codeMatch = code.match(/([fh])($|\s|\/)/);
                if (codeMatch) rawTier = codeMatch[1];
            }

            if (rawTier.includes('h') || rawTier.includes('higher')) {
                formattedTier = 'Higher Tier';
                tierCode = 'H';
            } else if (rawTier.includes('f') || rawTier.includes('foundation')) {
                formattedTier = 'Foundation Tier';
                tierCode = 'F';
            }
        }

        return {
            series: formattedSeries,
            tier: formattedTier,
            tierCode: tierCode,
            qualification,
            isAlevel,
            isGcse
        };
    }

    /**
     * Builds a canonical, human-readable paper title from Firestore paper metadata
     * (e.g. "Edexcel Economics WEC11/01 · January 2025 · Model Answer") instead of raw doc IDs.
     */
    public static formatCanonicalPaperTitle(
        meta: any,
        modeLabel?: 'Model Answer' | 'Marking Scheme'
    ): { paperLabel: string; sessionTitle: string; subject: string } {
        const isMeaningful = (v: any): boolean => {
            const s = String(v ?? '').trim();
            return Boolean(s) && !/^(n\/a|na|n\.a\.?|unknown|none|general|untiered|all)$/i.test(s);
        };

        const rawCode = meta?.exam_code || meta?.paperCode || meta?.code || '';
        const rawSubject = String(meta?.subject || '').trim();
        const subject = isMeaningful(rawSubject)
            ? rawSubject
            : (inferSubjectFromCode(rawCode) || 'Mathematics');

        const { series: formattedSeries, tier: formattedTier } = this.formatMetadataDisplay(meta || {});
        let compactTier = '';
        if (isMeaningful(formattedTier)) {
            if (/^higher\s+tier$/i.test(formattedTier)) compactTier = 'Higher';
            else if (/^foundation\s+tier$/i.test(formattedTier)) compactTier = 'Foundation';
            else compactTier = formattedTier.trim();
        }

        const rawBoard = meta?.exam_board || meta?.board || '';
        const boardShort = isMeaningful(rawBoard) ? getShortExamBoard(String(rawBoard)) : '';
        const subjectShort = isMeaningful(subject) ? getShortSubjectName(subject) : '';
        const cleanCode = isMeaningful(rawCode) ? sanitizePaperCodeForTitle(String(rawCode)) : '';
        const cleanSeries = isMeaningful(formattedSeries) ? String(formattedSeries).trim() : '';

        const primary = [boardShort, subjectShort, cleanCode].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        const secondary = [cleanSeries, compactTier].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        const paperLabel = primary && secondary
            ? `${primary} · ${secondary}`
            : (primary || secondary || '');
        const sessionTitle = modeLabel
            ? (paperLabel ? `${paperLabel} · ${modeLabel}` : modeLabel)
            : paperLabel;

        return { paperLabel, sessionTitle, subject };
    }
}