/**
 * GradeBoundaryService
 * Calculates student grades based on grade boundaries and exam data
 */

import { getFirestore } from '../../config/firebase.js';
import { NormalizationService } from './NormalizationService.js';
import type { UnifiedSession } from '../../types/index.js';

export interface GradeBoundaryEntry {
  id: string;
  exam_board: string;
  qualification: string;
  exam_series: string;
  subjects: Array<{
    name: string;
    code: string;
    max_mark: number;
    tiers: Array<{
      tier_level: string;
      paper_codes: string[];
      boundaries_type: 'Paper-Specific' | 'Overall-Total';
      papers?: Array<{
        code: string;
        max_mark: number;
        boundaries: { [grade: string]: number };
      }>;
      overall_total_boundaries?: { [grade: string]: number };
    }>;
  }>;
}

export interface GradeResult {
  grade: string | null;
  predictedGrade?: string | null;
  boundaryType: 'Paper-Specific' | 'Overall-Total' | null;
  matchedBoundary: GradeBoundaryEntry | null;
  boundaries?: { [grade: string]: number }; // Store the actual boundaries used for calculation
  error?: string;
}

export class GradeBoundaryService {
  /**
   * Calculate grade for a specific exam paper
   */
  static async calculateGradeForExamPaper(
    examBoard: string,
    examSeries: string,
    subject: string,
    examCode: string,
    tier: string,
    studentScore: number,
    totalMarks: number,
    qualification?: string,
    options?: { isScopedPartial?: boolean }
  ): Promise<GradeResult> {
    try {
      // Find matching grade boundary entry
      const boundaryEntry = await this.findMatchingGradeBoundary(
        examBoard,
        examSeries,
        subject,
        examCode,
        tier,
        qualification
      );

      if (!boundaryEntry) {
        return {
          grade: null,
          boundaryType: null,
          matchedBoundary: null,
          error: 'No matching grade boundary found'
        };
      }

      // Find matching subject (prioritize exact specification code match e.g. "1MA1" over generic name "Mathematics")
      const extractedSubjectCode = this.extractSubjectCodeFromExamCode(examCode);
      const matchingSubject = boundaryEntry.subjects.find(s =>
        Boolean(extractedSubjectCode && s.code && s.code.toUpperCase() === extractedSubjectCode.toUpperCase())
      ) || boundaryEntry.subjects.find(s =>
        this.normalizeSubjectName(s.name) === this.normalizeSubjectName(subject) ||
        Boolean(extractedSubjectCode && s.code && s.code.toUpperCase() === extractedSubjectCode.toUpperCase())
      );

      if (!matchingSubject) {

        return {
          grade: null,
          boundaryType: null,
          matchedBoundary: boundaryEntry,
          error: 'Subject not found in grade boundary'
        };
      }



      // Find matching tier (with fallback for untiered subjects like GCSE English 8700/8702 or A-Level)
      const isUntieredValue = (val?: string | null): boolean => {
        if (!val) return true;
        const n = this.normalizeTier(val);
        return (
          n === '' ||
          n === 'n/a' ||
          n === 'na' ||
          n === 'none' ||
          n === 'unknown' ||
          n === 'single' ||
          n === 'untiered' ||
          n === 'all' ||
          n === 'not applicable'
        );
      };

      const normalizedTier = this.normalizeTier(tier);
      const availableTiers = matchingSubject.tiers.map(t => t.tier_level || 'Untiered');

      let matchingTier = matchingSubject.tiers.find(t =>
        this.normalizeTier(t.tier_level) === normalizedTier
      );

      // Fallback 1: Both requested tier and DB tier represent untiered (e.g., paper has "N/A" and DB has "" / undefined / "Unknown")
      if (!matchingTier && isUntieredValue(tier)) {
        matchingTier = matchingSubject.tiers.find(t => isUntieredValue(t.tier_level));
      }

      // Fallback 2: Subject only has 1 tier entry in the database (untiered qualification)
      if (!matchingTier && matchingSubject.tiers.length === 1) {
        matchingTier = matchingSubject.tiers[0];
      }

      if (!matchingTier) {
        return {
          grade: null,
          boundaryType: null,
          matchedBoundary: boundaryEntry,
          error: `Tier not found in grade boundary. Looking for: "${tier}", Available: ${availableTiers.join(', ')}`
        };
      }

      // Resolve overall total boundaries across schema variants
      const overallTotalBoundaries: { [grade: string]: number } | undefined =
        matchingTier.overall_total_boundaries ||
        (matchingTier as any).papers_combined_boundaries?.total_raw_mark_required ||
        (matchingTier as any).boundaries;

      // Smart boundary type selection:
      // - Prefer Paper-Specific if available for single paper scores (< 100 total marks)
      // - Fall back to Overall-Total (scaled to single paper max marks if totalMarks < subject.max_mark)
      const hasPaperSpecific = Boolean(matchingTier.papers && matchingTier.papers.length > 0);
      const hasOverallTotal = Boolean(overallTotalBoundaries && Object.keys(overallTotalBoundaries).length > 0);
      const isSinglePaper = totalMarks <= 100;

      if (hasPaperSpecific && (matchingTier.boundaries_type === 'Paper-Specific' || isSinglePaper || !hasOverallTotal)) {
        const paperSpecificResult = this.calculatePaperSpecificGrade(
          matchingTier,
          examCode,
          studentScore,
          totalMarks,
          boundaryEntry,
          options
        );
        if (paperSpecificResult.boundaries && Object.keys(paperSpecificResult.boundaries).length > 0) {
          return paperSpecificResult;
        }
        // If Paper-Specific lookup failed (e.g. paper array lacks boundaries) and Overall-Total is available, fall through to Overall-Total
        if (!hasOverallTotal) {
          return paperSpecificResult;
        }
      }

      if (hasOverallTotal && overallTotalBoundaries) {
        // Normalize onto matchingTier so calculateOverallTotalGrade has direct access
        matchingTier.overall_total_boundaries = overallTotalBoundaries;

        // If this is a single paper upload (e.g. 80 marks out of 160 total for English 8700, or 80 out of 240 for Maths)
        // and only combined Overall-Total boundaries exist in DB, proportionally scale the boundaries to this paper's max mark
        const subjectMaxMark = Number(matchingSubject.max_mark) || 0;
        if (totalMarks > 0 && subjectMaxMark > 0 && totalMarks < subjectMaxMark * 0.9) {
          const scaleRatio = totalMarks / subjectMaxMark;
          const scaledBoundaries: { [grade: string]: number } = {};
          for (const [g, mark] of Object.entries(overallTotalBoundaries)) {
            scaledBoundaries[g] = Math.round(Number(mark) * scaleRatio);
          }
          if (options?.isScopedPartial) {
            const proratedGrade = this.findGradeFromBoundaries(studentScore, scaledBoundaries);
            return {
              grade: null,
              predictedGrade: proratedGrade ? `~Grade ${proratedGrade}` : null,
              boundaryType: 'Paper-Specific',
              matchedBoundary: boundaryEntry,
              boundaries: scaledBoundaries
            };
          }
          const grade = this.findGradeFromBoundaries(studentScore, scaledBoundaries) ?? 'U';
          return {
            grade,
            predictedGrade: grade,
            boundaryType: 'Paper-Specific',
            matchedBoundary: boundaryEntry,
            boundaries: scaledBoundaries
          };
        }

        const result = this.calculateOverallTotalGrade(
          matchingTier,
          matchingSubject,
          studentScore,
          totalMarks,
          boundaryEntry,
          options
        );
        return result;
      }

      return {
        grade: null,
        boundaryType: null,
        matchedBoundary: boundaryEntry,
        error: 'Unknown boundary type'
      };
    } catch (error) {
      return {
        grade: null,
        boundaryType: null,
        matchedBoundary: null,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
    }
  }

  /**
   * Find matching grade boundary entry from Firestore
   * Public method for use by AnalysisService
   */
  static async findMatchingGradeBoundary(
    examBoard: string,
    examSeries: string,
    subject: string,
    examCode: string,
    tier: string,
    qualification?: string
  ): Promise<GradeBoundaryEntry | null> {
    try {
      const db = getFirestore();
      if (!db) {
        return null;
      }

      // Query grade boundaries collection using variations to catch "June", "May", or "Summer"
      const seriesVariations = NormalizationService.getExamSeriesVariations(examSeries, examBoard);

      let snapshot;
      if (seriesVariations.length > 0) {
        snapshot = await db.collection('gradeBoundaries')
          .where('exam_board', '==', examBoard)
          .where('exam_series', 'in', seriesVariations)
          .get();
      } else {
        snapshot = await db.collection('gradeBoundaries')
          .where('exam_board', '==', examBoard)
          .where('exam_series', '==', examSeries)
          .get();
      }

      if (snapshot.empty) {
        return null;
      }

      const extractedSubjectCode = this.extractSubjectCodeFromExamCode(examCode);
      const extractedPaperCode = this.extractPaperCodeFromExamCode(examCode);
      const targetQualNorm = qualification ? this.normalizeQualification(qualification) : '';

      let bestEntry: GradeBoundaryEntry | null = null;
      let highestScore = -1;

      // Find the best matching entry using weighted specificity
      for (const doc of snapshot.docs) {
        const entry = { id: doc.id, ...doc.data() } as GradeBoundaryEntry;
        const entryQualNorm = this.normalizeQualification(entry.qualification);

        for (const s of entry.subjects || []) {
          let score = 0;
          const sNameMatch = this.normalizeSubjectName(s.name) === this.normalizeSubjectName(subject);
          const sCodeMatch = Boolean(
            extractedSubjectCode && (
              s.code.toUpperCase() === extractedSubjectCode.toUpperCase() ||
              examCode.toUpperCase().includes(s.code.toUpperCase())
            )
          );

          // If neither subject name nor code matches, skip this subject
          if (!sNameMatch && !sCodeMatch) continue;

          // 1. Exact specification/subject code match (e.g. "1MA1" === "1MA1") gives highest priority
          if (sCodeMatch) {
            score += 100;
          }
          if (sNameMatch) {
            score += 20;
          }

          // 2. Qualification matching (GCSE vs A-Level vs IGCSE)
          if (targetQualNorm && entryQualNorm) {
            if (targetQualNorm === entryQualNorm) {
              score += 50;
            } else {
              score -= 80; // Penalize mismatch (e.g. looking for GCSE but document is A-Level)
            }
          }

          // 3. Tier & Paper code matching
          if (tier && s.tiers) {
            const normTier = this.normalizeTier(tier);
            const matchingTier = s.tiers.find(t => this.normalizeTier(t.tier_level) === normTier);
            if (matchingTier) {
              score += 15;
              if (extractedPaperCode && matchingTier.papers) {
                const normPaperCode = extractedPaperCode.toLowerCase();
                const hasPaper = matchingTier.papers.some(p => {
                  const pCodeNorm = String(p.code || '').trim().toLowerCase();
                  const pShortNorm = String(this.extractPaperCodeFromExamCode(p.code) || '').trim().toLowerCase();
                  return pCodeNorm === normPaperCode || pShortNorm === normPaperCode;
                });
                if (hasPaper) {
                  score += 40; // Exact paper code found (e.g. "1H")
                }
              }
            }
          }

          if (score > highestScore) {
            highestScore = score;
            bestEntry = entry;
          }
        }
      }

      return bestEntry;
    } catch (error) {
      return null;
    }
  }

  /**
   * Calculate grade for Paper-Specific boundaries
   */
  private static calculatePaperSpecificGrade(
    tier: GradeBoundaryEntry['subjects'][0]['tiers'][0],
    examCode: string,
    studentScore: number,
    currentPossibleScore: number,
    boundaryEntry: GradeBoundaryEntry,
    options?: { isScopedPartial?: boolean }
  ): GradeResult {
    if (!tier.papers || tier.papers.length === 0) {
      return {
        grade: null,
        boundaryType: 'Paper-Specific',
        matchedBoundary: boundaryEntry,
        error: 'No paper-specific boundaries found'
      };
    }

    // Extract paper code from examCode (e.g., "1MA1/2H" -> "2H", "8700/2" -> "2")
    const paperCode = this.extractPaperCodeFromExamCode(examCode);
    const fullExamCodeNorm = String(examCode || '').trim().toLowerCase();
    const shortPaperCodeNorm = String(paperCode || '').trim().toLowerCase();

    // Find matching paper (supports both short code like "2H" / "2" AND full code like "8700/2")
    const matchingPaper = tier.papers?.find(p => {
      const pCodeNorm = String(p.code || '').trim().toLowerCase();
      const pShortNorm = String(this.extractPaperCodeFromExamCode(p.code) || '').trim().toLowerCase();
      return (
        (shortPaperCodeNorm && pCodeNorm === shortPaperCodeNorm) ||
        (fullExamCodeNorm && pCodeNorm === fullExamCodeNorm) ||
        (shortPaperCodeNorm && pShortNorm && pShortNorm === shortPaperCodeNorm)
      );
    });
    if (!matchingPaper) {
      return {
        grade: null,
        boundaryType: 'Paper-Specific',
        matchedBoundary: boundaryEntry,
        error: `Paper code ${paperCode || examCode} not found in boundaries`
      };
    }

    const paperBoundaries =
      matchingPaper.boundaries ||
      (matchingPaper as any).raw_mark_boundaries ||
      (matchingPaper as any).grade_boundaries;

    if (!paperBoundaries || Object.keys(paperBoundaries).length === 0) {
      return {
        grade: null,
        boundaryType: 'Paper-Specific',
        matchedBoundary: boundaryEntry,
        error: `No boundaries defined for paper ${matchingPaper.code}`
      };
    }

    const highestBoundary = Math.max(...Object.values(paperBoundaries).map(v => Number(v) || 0));
    const fullPaperMaxMark = Number(matchingPaper.max_mark) || (highestBoundary > 45 ? 80 : 100);
    const isPartialPaperUpload =
      currentPossibleScore > 0 &&
      (currentPossibleScore < fullPaperMaxMark * 0.65 ||
        (Boolean(options?.isScopedPartial) && currentPossibleScore < fullPaperMaxMark));

    if (isPartialPaperUpload) {
      const proratedScore = Math.round((studentScore / currentPossibleScore) * fullPaperMaxMark);
      const proratedGrade = this.findGradeFromBoundaries(proratedScore, paperBoundaries);
      const predictedGrade = proratedGrade ? `~Grade ${proratedGrade}` : null;
      return {
        grade: null,
        predictedGrade,
        boundaryType: 'Paper-Specific',
        matchedBoundary: boundaryEntry,
        boundaries: paperBoundaries
      };
    }

    // Calculate grade from boundaries (full paper below lowest boundary is official 'U')
    const grade = this.findGradeFromBoundaries(studentScore, paperBoundaries) ?? 'U';

    let predictedGrade = grade;

    return {
      grade,
      predictedGrade,
      boundaryType: 'Paper-Specific',
      matchedBoundary: boundaryEntry,
      boundaries: paperBoundaries // Store boundaries for persistence
    };
  }

  /**
   * Calculate grade for Overall-Total boundaries
   */
  private static calculateOverallTotalGrade(
    tier: GradeBoundaryEntry['subjects'][0]['tiers'][0],
    subject: GradeBoundaryEntry['subjects'][0],
    studentScore: number,
    currentPossibleScore: number,
    boundaryEntry: GradeBoundaryEntry,
    options?: { isScopedPartial?: boolean }
  ): GradeResult {
    if (!tier.overall_total_boundaries) {
      return {
        grade: null,
        boundaryType: 'Overall-Total',
        matchedBoundary: boundaryEntry,
        error: 'No overall-total boundaries found'
      };
    }

    const highestBoundary = Math.max(...Object.values(tier.overall_total_boundaries).map(v => Number(v) || 0));
    const fullMaxMark = Number(subject.max_mark) || (highestBoundary > 100 ? 160 : (highestBoundary > 45 ? 80 : 100));
    const isPartialUpload =
      currentPossibleScore > 0 &&
      (currentPossibleScore < fullMaxMark * 0.65 ||
        (Boolean(options?.isScopedPartial) && currentPossibleScore < fullMaxMark));

    if (isPartialUpload) {
      const proratedScore = Math.round((studentScore / currentPossibleScore) * fullMaxMark);
      const proratedGrade = this.findGradeFromBoundaries(proratedScore, tier.overall_total_boundaries);
      const predictedGrade = proratedGrade ? `~Grade ${proratedGrade}` : null;
      return {
        grade: null,
        predictedGrade,
        boundaryType: 'Overall-Total',
        matchedBoundary: boundaryEntry,
        boundaries: tier.overall_total_boundaries
      };
    }

    // Calculate grade from boundaries (full paper below lowest boundary is official 'U')
    const grade = this.findGradeFromBoundaries(studentScore, tier.overall_total_boundaries) ?? 'U';

    let predictedGrade = grade;

    return {
      grade,
      predictedGrade,
      boundaryType: 'Overall-Total',
      matchedBoundary: boundaryEntry,
      boundaries: tier.overall_total_boundaries // Store boundaries for persistence
    };
  }

  /**
   * Find grade from boundaries object
   * Returns the highest grade where studentScore >= boundary
   */
  private static findGradeFromBoundaries(
    studentScore: number,
    boundaries: { [grade: string]: number }
  ): string | null {
    // Convert boundaries to array and sort by boundary mark descending (supports both GCSE 9..1 and A-Level A*..E)
    const gradeEntries = Object.entries(boundaries)
      .map(([grade, boundary]) => ({ grade, boundary: Number(boundary) }))
      .filter(entry => !isNaN(entry.boundary))
      .sort((a, b) => b.boundary - a.boundary);

    // Find highest grade where student score >= boundary
    for (const entry of gradeEntries) {
      if (studentScore >= entry.boundary) {
        return entry.grade;
      }
    }

    // If score is below all boundaries, return null (unclassified)
    return null;
  }

  /**
   * Extract paper code from examCode
   * Examples: "1MA1/2H" -> "2H", "8300/1H" -> "1H"
   */
  private static extractPaperCodeFromExamCode(examCode: string): string | null {
    if (!examCode || !examCode.includes('/')) {
      return null;
    }

    const parts = examCode.split('/');
    if (parts.length < 2) {
      return null;
    }

    return parts[parts.length - 1].trim();
  }

  /**
   * Extract subject code from examCode
   * Examples: "1MA1/2H" -> "1MA1", "8300/1H" -> "8300"
   */
  private static extractSubjectCodeFromExamCode(examCode: string): string | null {
    if (!examCode || !examCode.includes('/')) {
      return null;
    }

    const parts = examCode.split('/');
    if (parts.length < 2) {
      return null;
    }

    return parts[0].trim();
  }

  /**
   * Normalize subject name for matching
   */
  private static normalizeSubjectName(subject: string): string {
    return subject.toLowerCase()
      .replace(/\b(gcse|a-level|alevel|as-level|a2-level|igcse|ial|o-level|olevel|national\s*5|level\s*3|ib|ibdp|ap|international|advanced)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Normalize tier for matching
   * Handles variations like "Higher Tier", "Extended", "Core", "HL", "SL", "FRQ"
   */
  private static normalizeTier(tier: string): string {
    if (!tier) return '';

    let normalized = tier.toLowerCase().trim();

    // Remove "tier" suffix if present (e.g., "higher tier" -> "higher")
    if (normalized.endsWith(' tier')) {
      normalized = normalized.slice(0, -5).trim();
    }

    if (normalized === 'ext' || normalized === 'extended') return 'extended';
    if (normalized === 'core') return 'core';
    if (normalized === 'hl' || normalized === 'higher level') return 'hl';
    if (normalized === 'sl' || normalized === 'standard level') return 'sl';
    if (normalized === 'frq' || normalized === 'free response' || normalized === 'free-response') return 'frq';

    return normalized;
  }

  /**
   * Normalize qualification for matching across UK & International handwritten exams
   */
  private static normalizeQualification(q?: string | null): string {
    if (!q) return '';
    const s = q.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (s === 'ial' || s.includes('internationalalevel')) return 'ial';
    if (s === 'ias' || s.includes('internationalas')) return 'international-as';
    if (s.includes('aslevel')) return 'as-level';
    if (s.includes('alevel') || s.includes('advanced')) return 'a-level';
    if (s.includes('igcse') || s.includes('internationalgcse')) return 'igcse';
    if (s.includes('olevel')) return 'o-level';
    if (s.includes('national5') || s === 'nat5') return 'national-5';
    if (s.includes('level3') || s.includes('coremaths')) return 'level-3';
    if (s === 'ib' || s === 'ibdp' || s.includes('internationalbaccalaureate')) return 'ib';
    if (s === 'ap' || s.includes('advancedplacement')) return 'ap';
    if (s.includes('gcse')) return 'gcse';
    return s;
  }

  /**
   * Infer subject from exam code (e.g., "1MA1" -> "MATHEMATICS", "8700" -> "ENGLISH LANGUAGE")
   */
  static inferSubjectFromExamCode(examCode: string): string {
    if (examCode.includes('1MA1') || examCode.includes('MA1') || examCode.includes('8300') || examCode.includes('J560')) {
      return 'MATHEMATICS';
    } else if (examCode.includes('8700') || examCode.includes('1EN0') || examCode.includes('J351')) {
      return 'ENGLISH LANGUAGE';
    } else if (examCode.includes('8702') || examCode.includes('1ET0') || examCode.includes('J352')) {
      return 'ENGLISH LITERATURE';
    } else if (examCode.includes('1PH0') || examCode.includes('PH0')) {
      return 'PHYSICS';
    } else if (examCode.includes('1CH0') || examCode.includes('CH0')) {
      return 'CHEMISTRY';
    }
    return '';
  }

  /**
   * Extract exam data from marking schemes map (for marking mode)
   */
  static extractExamDataFromMarkingSchemes(
    markingSchemesMap: Map<string, any>
  ): any | null {
    if (!markingSchemesMap || markingSchemesMap.size === 0) {
      return null;
    }

    const allSchemes = Array.from(markingSchemesMap.values());
    const firstScheme =
      allSchemes.find(s => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match) ||
      allSchemes[0];
    const firstDetection = firstScheme?.questionDetection;

    if (firstDetection && firstDetection.found && firstDetection.match) {
      const match = firstDetection.match;
      // Get subject from match or marking scheme if available, otherwise infer from exam code
      let subject = '';
      if (match.subject && match.subject !== 'General') {
        subject = match.subject;
      } else if (match.markingScheme?.examDetails?.subject) {
        subject = match.markingScheme.examDetails.subject;
      } else if (firstDetection.markingScheme?.examDetails?.subject) {
        subject = firstDetection.markingScheme.examDetails.subject;
      } else {
        const examCode = match.paperCode || '';
        subject = this.inferSubjectFromExamCode(examCode);
        if (!subject) {
          subject = match.qualification || '';
        }
      }

      return {
        found: true,
        examPapers: [{
          examBoard: match.board || '',
          examCode: match.paperCode || '',
          examSeries: match.examSeries || (match as any).year || '',
          tier: match.tier || '',
          subject: subject,
          qualification: match.qualification || match.level || ''
        }]
      };
    }

    return null;
  }

  /**
   * Calculate grade with orchestration (handles both question mode and marking mode)
   * Tries questionDetection first, then falls back to markingSchemesMap
   */
  static async calculateGradeWithOrchestration(
    overallScore: number,
    totalPossibleScore: number,
    questionDetection?: any,
    markingSchemesMap?: Map<string, any>,
    options?: { isScopedPartial?: boolean }
  ): Promise<{ grade: string | null; predictedGrade: string | null; boundaryType: 'Paper-Specific' | 'Overall-Total' | null; boundaries?: { [grade: string]: number } }> {
    let calculatedGrade: string | null = null;
    let predictedGrade: string | null = null;
    let gradeBoundaryType: 'Paper-Specific' | 'Overall-Total' | null = null;
    let gradeBoundaries: { [grade: string]: number } | undefined = undefined;

    // Try to get exam data from questionDetection (question mode) or markingSchemesMap (marking mode)
    let examDataForGrade: any = null;

    // First, try questionDetection (available in question mode)
    if (questionDetection && questionDetection.found && questionDetection.examPapers && questionDetection.examPapers.length > 0) {
      examDataForGrade = questionDetection;
    } else if (markingSchemesMap) {
      // Fallback: extract exam data from markingSchemesMap (marking mode)
      examDataForGrade = this.extractExamDataFromMarkingSchemes(markingSchemesMap);
    }

    // Only attempt grade calculation if we have exam data and scores
    if (examDataForGrade && examDataForGrade.found && examDataForGrade.examPapers && examDataForGrade.examPapers.length > 0) {
      try {
        const firstExamPaper = examDataForGrade.examPapers[0];

        const gradeResult = await this.calculateGradeForExamPaper(
          firstExamPaper.examBoard,
          firstExamPaper.examSeries || (firstExamPaper as any).year, // Migration support
          firstExamPaper.subject,
          firstExamPaper.examCode,
          firstExamPaper.tier,
          overallScore,
          totalPossibleScore,
          firstExamPaper.qualification || (firstExamPaper as any).level,
          options
        );

        // Always store boundaries if available
        if (gradeResult.boundaries) {
          gradeBoundaryType = gradeResult.boundaryType;
          gradeBoundaries = gradeResult.boundaries;
        }
        if (gradeResult.grade) {
          calculatedGrade = gradeResult.grade;
        }
        if (gradeResult.predictedGrade) {
          predictedGrade = gradeResult.predictedGrade;
        } else if (gradeResult.error) {
        }
      } catch (gradeError) {
        // Don't fail the marking pipeline if grade calculation fails
      }
    } else {
      // Log why grade calculation is skipped
      if (!examDataForGrade) {
      } else if (!examDataForGrade.found) {
      } else if (!examDataForGrade.examPapers || examDataForGrade.examPapers.length === 0) {
      }
    }

    return {
      grade: calculatedGrade,
      predictedGrade: predictedGrade,
      boundaryType: gradeBoundaryType,
      boundaries: gradeBoundaries
    };
  }

  /**
   * Infers exam board, subject, paper code, and qualification clues from a follow-up chat
   * grade query and the session's markingContext so historical DB boundaries can be looked up
   * when exact series detection was unavailable.
   */
  static inferExamCluesForGradeLookup(params: {
    userMessage: string;
    markingContext: any;
  }): {
    isGradeQuery: boolean;
    examBoard?: string;
    subject?: string;
    examCode?: string;
    qualification?: string;
    tier?: string;
  } {
    const userMessage = String(params.userMessage || '').trim();
    const markingContext = params.markingContext || {};
    const isGradeQuery = /\b(grade|grades|grade\s*boundar|predicted\s*grade|indicative\s*grade|pass\s*mark|boundary)\b/i.test(userMessage);
    if (!isGradeQuery) {
      return { isGradeQuery: false };
    }

    const msgLower = userMessage.toLowerCase();
    const examInfo = markingContext.examInfo || {};
    const rawBoardFromInfo = String(examInfo.examBoard || '').trim();
    const isMeaningful = (v?: string) => Boolean(v && !/^(unknown|n\/a|none|generic|generic question)$/i.test(v.trim()));

    const canonicalizeBoard = (raw: string, allowRawFallback = false): string | undefined => {
      const l = raw.toLowerCase();
      if (/\b(edex[cs]?e?ll?|pearson)\b/.test(l)) return 'Pearson Edexcel';
      if (/\baqa\b/.test(l)) return 'AQA';
      if (/\bocr\b/.test(l)) return 'OCR';
      if (/\beduqas\b/.test(l)) return 'Eduqas';
      if (/\bwjec\b/.test(l)) return 'WJEC';
      if (/\b(cambridge|cie|caie)\b/.test(l)) return 'Cambridge';
      if (/\bsqa\b/.test(l)) return 'SQA';
      return allowRawFallback && isMeaningful(raw) ? raw.trim() : undefined;
    };

    const examBoard = canonicalizeBoard(msgLower, false) || (isMeaningful(rawBoardFromInfo) ? canonicalizeBoard(rawBoardFromInfo, true) : undefined);

    const detectedSubjectKey = String(markingContext.detectedSubject || '').toUpperCase();
    let subject: string | undefined = isMeaningful(examInfo.subject) ? String(examInfo.subject).trim() : undefined;
    if (!subject) {
      if (detectedSubjectKey === 'ENGLISH_LANGUAGE' || /\benglish\s+lang/i.test(msgLower)) {
        subject = 'English Language';
      } else if (detectedSubjectKey === 'ENGLISH_LITERATURE' || /\benglish\s+lit/i.test(msgLower)) {
        subject = 'English Literature';
      } else if (detectedSubjectKey === 'MATHS' || /\bmath/i.test(msgLower)) {
        subject = 'Mathematics';
      } else if (detectedSubjectKey === 'COMPUTER_SCIENCE' || /\bcomputer\s+science\b/i.test(msgLower)) {
        subject = 'Computer Science';
      } else if (detectedSubjectKey === 'ECONOMICS' || /\beconomics\b/i.test(msgLower)) {
        subject = 'Economics';
      } else if (detectedSubjectKey === 'BIOLOGY' || /\bbiology\b/i.test(msgLower)) {
        subject = 'Biology';
      } else if (detectedSubjectKey === 'CHEMISTRY' || /\bchemistry\b/i.test(msgLower)) {
        subject = 'Chemistry';
      } else if (detectedSubjectKey === 'PHYSICS' || /\bphysics\b/i.test(msgLower)) {
        subject = 'Physics';
      } else if (detectedSubjectKey === 'GEOGRAPHY' || /\bgeography\b/i.test(msgLower)) {
        subject = 'Geography';
      } else if (detectedSubjectKey === 'HISTORY' || /\bhistory\b/i.test(msgLower)) {
        subject = 'History';
      }
    }

    const totalMarks = Number(markingContext.overallScore?.total || 0);
    let examCode: string | undefined = isMeaningful(examInfo.examCode) ? String(examInfo.examCode).trim() : undefined;
    let qualification: string | undefined = isMeaningful(examInfo.qualification) ? String(examInfo.qualification).trim() : undefined;
    const tier: string | undefined = isMeaningful(examInfo.tier) ? String(examInfo.tier).trim() : undefined;

    if (!examCode && subject === 'English Language') {
      if (examBoard === 'Pearson Edexcel') {
        if (totalMarks === 64) {
          examCode = '1EN0/01';
          qualification = qualification || 'GCSE';
        } else if (totalMarks === 96) {
          examCode = '1EN0/02';
          qualification = qualification || 'GCSE';
        }
      } else if (examBoard === 'AQA' && totalMarks === 80) {
        examCode = '8700/1';
        qualification = qualification || 'GCSE';
      } else if (examBoard === 'OCR' && totalMarks === 80) {
        examCode = 'J351/01';
        qualification = qualification || 'GCSE';
      }
    }

    if (!qualification && !/\ba[- ]?level\b/i.test(msgLower) && !/\bigcse\b/i.test(msgLower)) {
      if (/^(1EN0|1MA1|8700|8702|8300|J351|J560)\b/i.test(examCode || '')) {
        qualification = 'GCSE';
      }
    } else if (!qualification) {
      if (/\ba[- ]?level\b/i.test(msgLower)) qualification = 'A-Level';
      else if (/\bigcse\b/i.test(msgLower)) qualification = 'IGCSE';
    }

    return {
      isGradeQuery: true,
      ...(examBoard ? { examBoard } : {}),
      ...(subject ? { subject } : {}),
      ...(examCode ? { examCode } : {}),
      ...(qualification ? { qualification } : {}),
      ...(tier ? { tier } : {}),
    };
  }

  /**
   * Finds the most recent official grade boundary entry in Firestore matching the inferred
   * exam board, subject, and paper code so follow-up chat can give an indicative predicted grade.
   */
  static async findLatestHistoricalGradeBoundary(params: {
    examBoard?: string;
    subject?: string;
    examCode?: string;
    qualification?: string;
    tier?: string;
    totalMarks: number;
    studentScore: number;
  }): Promise<{
    examBoard: string;
    examSeries: string;
    examCode: string;
    qualification: string;
    boundaryType: 'Paper-Specific' | 'Overall-Total';
    boundaries: { [grade: string]: number };
    predictedGrade: string | null;
    referenceLabel: string;
  } | null> {
    try {
      const db = getFirestore();
      if (!db || !params.examBoard) return null;

      const boardVariants = params.examBoard === 'Pearson Edexcel'
        ? ['Pearson Edexcel', 'Edexcel']
        : [params.examBoard];

      const snapshot = await db.collection('gradeBoundaries')
        .where('exam_board', 'in', boardVariants)
        .get();

      if (snapshot.empty) return null;

      const seriesRecency = (series?: string): number => {
        const s = String(series || '');
        const yearMatch = s.match(/\b(20\d{2})\b/);
        const year = yearMatch ? parseInt(yearMatch[1], 10) : 0;
        let month = 6;
        if (/nov|oct|autumn/i.test(s)) month = 11;
        else if (/jan|feb|winter/i.test(s)) month = 1;
        else if (/mar|apr|spring/i.test(s)) month = 3;
        else if (/may|jun|summer/i.test(s)) month = 6;
        return year * 100 + month;
      };

      const targetSubjectCode = params.examCode ? this.extractSubjectCodeFromExamCode(params.examCode) : '';
      const targetPaperCode = params.examCode ? this.extractPaperCodeFromExamCode(params.examCode) : '';
      const targetQualNorm = params.qualification ? this.normalizeQualification(params.qualification) : '';
      const targetSubjNorm = params.subject ? this.normalizeSubjectName(params.subject) : '';

      let best: {
        entry: GradeBoundaryEntry;
        subjectObj: GradeBoundaryEntry['subjects'][0];
        tierObj: GradeBoundaryEntry['subjects'][0]['tiers'][0];
        specificity: number;
        recency: number;
      } | null = null;

      for (const doc of snapshot.docs) {
        const entry = { id: doc.id, ...doc.data() } as GradeBoundaryEntry;
        const entryQualNorm = this.normalizeQualification(entry.qualification);
        const recency = seriesRecency(entry.exam_series);

        for (const s of entry.subjects || []) {
          const sCodeMatch = Boolean(
            targetSubjectCode &&
            s.code &&
            (s.code.toUpperCase() === targetSubjectCode.toUpperCase() ||
              String(params.examCode || '').toUpperCase().includes(s.code.toUpperCase()))
          );
          const sNameMatch = Boolean(targetSubjNorm && this.normalizeSubjectName(s.name) === targetSubjNorm);
          if (!sCodeMatch && !sNameMatch) continue;

          let baseScore = (sCodeMatch ? 100 : 0) + (sNameMatch ? 20 : 0);
          if (targetQualNorm && entryQualNorm) {
            baseScore += targetQualNorm === entryQualNorm ? 50 : -80;
          }

          for (const t of s.tiers || []) {
            let specificity = baseScore;
            if (params.tier && this.normalizeTier(t.tier_level) === this.normalizeTier(params.tier)) {
              specificity += 15;
            }
            if (targetPaperCode && Array.isArray(t.papers)) {
              const pNorm = targetPaperCode.toLowerCase();
              const fullNorm = String(params.examCode || '').trim().toLowerCase();
              const hasPaper = t.papers.some(p => {
                const pc = String(p.code || '').trim().toLowerCase();
                const ps = String(this.extractPaperCodeFromExamCode(p.code) || '').trim().toLowerCase();
                return pc === pNorm || pc === fullNorm || (ps && ps === pNorm);
              });
              if (hasPaper) specificity += 40;
            }

            if (
              !best ||
              specificity > best.specificity ||
              (specificity === best.specificity && recency > best.recency)
            ) {
              best = { entry, subjectObj: s, tierObj: t, specificity, recency };
            }
          }
        }
      }

      if (!best || best.specificity < 20) return null;

      const { entry, subjectObj, tierObj } = best;
      const effectiveCode = params.examCode || subjectObj.code || '';
      const hasPaperSpecific = Array.isArray(tierObj.papers) && tierObj.papers.length > 0;
      const overallTotalBoundaries: { [grade: string]: number } | undefined =
        tierObj.overall_total_boundaries ||
        (tierObj as any).papers_combined_boundaries?.total_raw_mark_required ||
        (tierObj as any).boundaries;

      if (hasPaperSpecific) {
        const paperRes = this.calculatePaperSpecificGrade(
          tierObj,
          effectiveCode,
          params.studentScore,
          params.totalMarks,
          entry
        );
        if (paperRes.boundaries && Object.keys(paperRes.boundaries).length > 0) {
          const grade = paperRes.predictedGrade || paperRes.grade || null;
          return {
            examBoard: entry.exam_board,
            examSeries: entry.exam_series,
            examCode: effectiveCode,
            qualification: entry.qualification,
            boundaryType: 'Paper-Specific',
            boundaries: paperRes.boundaries,
            predictedGrade: grade,
            referenceLabel: `${entry.exam_board} ${effectiveCode} (${entry.exam_series})`.replace(/\s+/g, ' ').trim(),
          };
        }
      }

      if (overallTotalBoundaries && Object.keys(overallTotalBoundaries).length > 0) {
        const subjectMaxMark = Number(subjectObj.max_mark) || 0;
        let resolvedBoundaries = overallTotalBoundaries;
        if (params.totalMarks > 0 && subjectMaxMark > 0 && params.totalMarks < subjectMaxMark * 0.9) {
          const scaleRatio = params.totalMarks / subjectMaxMark;
          resolvedBoundaries = {};
          for (const [g, mark] of Object.entries(overallTotalBoundaries)) {
            resolvedBoundaries[g] = Math.round(Number(mark) * scaleRatio);
          }
        }
        const predicted = this.findGradeFromBoundaries(params.studentScore, resolvedBoundaries) ?? 'U';
        return {
          examBoard: entry.exam_board,
          examSeries: entry.exam_series,
          examCode: effectiveCode,
          qualification: entry.qualification,
          boundaryType: 'Paper-Specific',
          boundaries: resolvedBoundaries,
          predictedGrade: predicted,
          referenceLabel: `${entry.exam_board} ${effectiveCode} (${entry.exam_series})`.replace(/\s+/g, ' ').trim(),
        };
      }

      return null;
    } catch {
      return null;
    }
  }
}

