export type GoldenSchemeSource = 'user_uploaded' | 'auto_db' | 'general';

export type GoldenPageOrderingMode = 'preserve_physical_pdf' | 'straighten_loose_images';

export type GoldenAutoCatalogPolicy =
  | 'eligible'
  | 'blocked_unofficial'
  | 'blocked_non_digital'
  | 'recovery_on_incomplete';

export interface GoldenFolderFileSpec {
  diskName: string;
  originalName?: string;
  mimetype: 'application/pdf' | 'image/jpeg' | 'image/png';
  roleHint?: 'student_paper' | 'mark_scheme' | 'question_paper';
}

export interface GoldenFolderSpec {
  id: string;
  dir: string;
  files: GoldenFolderFileSpec[];
  digestFile?: string;
  subject: string;
  board?: string;
  paperCode?: string;
  examSeries?: string;
  expectedSchemeSource: GoldenSchemeSource;
  expectedFullPaperTotalMarks?: number;
  expectedAttemptedOnlyTotalMarks?: number;
  expectedPageOrder?: number[];
  pageOrderingMode: GoldenPageOrderingMode;
  autoCatalogPolicy: GoldenAutoCatalogPolicy;
  expectedQuestions?: string[];
  forbiddenPhantomQuestions?: string[];
  liveCostCapUsd?: number;
  keyInvariants: string[];
}

/**
 * Canonical manifest for all 17 golden regression fixture folders under
 * `backend/tests/fixtures/golden/`. Binary PDFs/images may be gitignored in
 * minimal CI clones; tests check `fs.existsSync(...)` before reading media.
 */
export const GOLDEN_FOLDER_MANIFEST: GoldenFolderSpec[] = [
  {
    id: 'aqa-2019-geo',
    dir: 'aqa-2019-geo',
    files: [
      { diskName: 'pdf-1798304761240-v52oji4am.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'AQA-GCSE-Geography-Paper-1-MS.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Geography',
    board: 'AQA',
    paperCode: '8035/1',
    examSeries: 'June 2019',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 88,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    keyInvariants: [
      'Optional section totals must not double-count',
      'Composite Q1 with 1.10 (9 + 3 SPaG = 12m) sorts 1.2 before 1.10',
      'GEOGRAPHY subject gate blocks non-Geography DB matches',
    ],
  },
  {
    id: 'aqa-2025-bio',
    dir: 'aqa-2025-bio',
    files: [
      { diskName: 'pdf-1794495355007-xc8cqbczi.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'June 2025 MS.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Biology',
    board: 'AQA',
    paperCode: '8461/1H',
    examSeries: 'June 2025',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 100,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    keyInvariants: [
      'BIOLOGY subject gate active',
      'Calculation/table/LoR primitives composed cleanly',
      'User-uploaded June 2025 MS respected',
    ],
  },
  {
    id: 'aqa-2025-chem',
    dir: 'aqa-2025-chem',
    files: [
      { diskName: 'pdf-1796072410413-qoaj4opg2.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'pdf-1796072409858-bpl5a5da4.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Chemistry',
    board: 'AQA',
    paperCode: '8462/1H',
    examSeries: 'June 2025',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 100,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    keyInvariants: [
      'Standalone Figure 4 stimulus page attached read-only',
      'MCQ, shell diagram, and calculation primitives active',
    ],
  },
  {
    id: 'computer',
    dir: 'computer',
    files: [
      { diskName: 'pdf-1796158108531-lihg83g56.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
    ],
    digestFile: 'session-digest-sub-1796158098705-7dhhfg.txt',
    subject: 'Computer Science',
    board: 'CIE',
    paperCode: '2210/12',
    examSeries: 'Oct/Nov 2023',
    expectedSchemeSource: 'auto_db',
    expectedFullPaperTotalMarks: 75,
    expectedAttemptedOnlyTotalMarks: 68,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    expectedQuestions: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13'],
    keyInvariants: [
      'Full unscoped paper totals 75m (including blank Q13: 7m)',
      'Attempted-only scope excludes blank Q13 (denominator = 68m, zero not_attempted pills)',
      'VISION_VERBATIM OCR strategy for UNIVERSAL_BYOMS Computer Science',
    ],
  },
  {
    id: 'econ',
    dir: 'econ',
    files: [
      { diskName: 'pdf-1797093076677-km5g4gn23.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'pdf-1797093076641-wwrllgg05.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Economics',
    board: 'Pearson Edexcel',
    paperCode: 'WEC11/01',
    examSeries: 'January 2024',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 80,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    keyInvariants: [
      'Exact January 2024 sitting enforced (zero cross-sitting collision with Oct 2022 / May 2024)',
      'Optional Q13/Q14 choice keeps full paper total at 80m',
    ],
  },
  {
    id: 'edexcel-2020-bio',
    dir: 'edexcel-2020-bio',
    files: [
      { diskName: 'January 2020 QP - Unit 1 Edexcel Biology A-level.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'Unit-1-Jan-2020-MS.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Biology',
    board: 'Pearson Edexcel',
    paperCode: 'WBI11/01',
    examSeries: 'January 2020',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 80,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    keyInvariants: [
      'Hybrid scanned-QP PDF must reject text-only FAST-DIGITAL-MAPPER',
      'Digital MS PDF extracted cleanly or reused via Tier 0/1/1.5',
    ],
  },
  {
    id: 'edexcel-econ-ms-screenshots',
    dir: 'edexcel-econ-ms-screenshots',
    files: [
      { diskName: 'IMG_7075_p27_student_q13.jpg', originalName: 'IMG_7075_page_4.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7076_mark_scheme_p1.jpg', originalName: 'IMG_7076_page_5.png', mimetype: 'image/png', roleHint: 'mark_scheme' },
      { diskName: 'IMG_7077_mark_scheme_p2.jpg', originalName: 'IMG_7077_page_6.png', mimetype: 'image/png', roleHint: 'mark_scheme' },
      { diskName: 'IMG_7072_p24_student_q13.jpg', originalName: 'IMG_7072_page_1.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7073_p25_student_q13.jpg', originalName: 'IMG_7073_page_2.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7074_p26_student_q13.jpg', originalName: 'IMG_7074_page_3.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
    ],
    digestFile: 'session-digest-sub-1798395009627-l9oolh.txt',
    subject: 'Economics',
    board: 'Pearson Edexcel',
    paperCode: 'WEC11/01',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 20,
    expectedPageOrder: [24, 25, 26, 27],
    pageOrderingMode: 'straighten_loose_images',
    autoCatalogPolicy: 'blocked_non_digital',
    expectedQuestions: ['13'],
    liveCostCapUsd: 0.2,
    keyInvariants: [
      'Both PNG mark-scheme screenshots intercepted & ejected from student pages',
      'Student pages straighten strictly to 24 -> 25 -> 26 -> 27',
      'Q13 DUAL_AO_LOR graded out of 20 marks (12 KAA + 8 EV)',
      'Zero (0,0) annotations',
    ],
  },
  {
    id: 'edexcel-wec11-econ',
    dir: 'edexcel-wec11-econ',
    files: [
      { diskName: 'pdf-1798360043377-xb4srz7tr.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'pdf-1798360043628-91l40xcj3.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    digestFile: 'session-digest-sub-1798359983034-220u1s.txt',
    subject: 'Economics',
    board: 'Pearson Edexcel',
    paperCode: 'WEC11/01',
    examSeries: 'October 2022',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 80,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    expectedQuestions: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13'],
    forbiddenPhantomQuestions: ['15', '21', '22', '23', '24'],
    keyInvariants: [
      'Trailing Source Booklet never flagged as displaced front cover',
      'Choice-box Q13 + contiguous lined continuation pages bind to Q13 with zero phantoms',
      'Composite Q12 (34m) chunks cleanly and preserves sub-question marks',
    ],
  },
  {
    id: 'edexcel-wec13-econ-multi-pdf',
    dir: 'edexcel-wec13-econ-multi-pdf',
    files: [
      { diskName: 'Untitled document-6.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'October 2024 (IAL) QP.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'October 2024 (IAL) MS.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    digestFile: 'session-digest-sub-1798599724720-v3hjea-turn1.txt',
    subject: 'Economics',
    board: 'Pearson Edexcel',
    paperCode: 'WEC13/01',
    examSeries: 'October 2024',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 80,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    expectedQuestions: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
    keyInvariants: [
      '3-file upload (coded QP + uncoded continuation PDF + official MS) merges into 1 exam bucket without AMBIGUOUS_MARK_SCHEME_PAIRING',
      'Redundant partial MS screenshot inside continuation PDF is dropped in favour of full official MS PDF',
      'All MCQs Q1-Q6 grade out of 1 mark (Q6 visual diagram MCQ never text-short-circuited; Q3 not dropped)',
      'Section C choose-2-of-3 optional essays (Q8, Q9, Q10) keep full paper total at 80m (real printed Q10 retained when student only attempted Q9 on Oct 2024; Lexon/King Pharma essay on p35 is Q8 from a different past paper)',
      'Composite LoR Q7 (34m) preserves 7e LoR marks and Economics Calibration Pack applies without "Rubric" copy',
    ],
  },
  {
    id: 'eng',
    dir: 'eng',
    files: [
      { diskName: 'original-1795986364587-5fhqb2lz4.jpg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'original-1795986364589-vx7iq90b0.jpg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'pdf-1796035615088-jha5424a7.pdf', mimetype: 'application/pdf', roleHint: 'question_paper' },
    ],
    digestFile: 'session-digest-sub-1796035600119-w7a61h.txt',
    subject: 'English Language',
    board: 'Pearson Edexcel',
    paperCode: '4EA1/01',
    examSeries: 'May 2025',
    expectedSchemeSource: 'auto_db',
    expectedFullPaperTotalMarks: 45,
    pageOrderingMode: 'straighten_loose_images',
    autoCatalogPolicy: 'blocked_non_digital',
    expectedQuestions: ['7'],
    keyInvariants: [
      'VISION_VERBATIM OCR strategy for exact spelling circle preservation',
      'Dual-AO LoR Q7 reconciles to 30/45 (18/27 AO5 + 12/18 AO6)',
    ],
  },
  {
    id: 'maths',
    dir: 'maths',
    files: [
      { diskName: 'pdf-1795390259929-3grie2pud.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'pdf-1795390260164-ej8easbea.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    digestFile: 'session-digest-sub-1795390231825-m9nhnf.txt',
    subject: 'Mathematics',
    board: 'Pearson Edexcel',
    paperCode: '9MA0/02',
    examSeries: 'June 2026',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 100,
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'eligible',
    keyInvariants: [
      'MATHPIX_LATEX OCR strategy',
      '15 questions reconcile cleanly to 98/100',
    ],
  },
  {
    id: 'same-page-duplicated',
    dir: 'same-page-duplicated',
    files: [
      { diskName: 'pdf-1795007673261-uzlkkxxbr.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'pdf-1795007673019-0guui38gb.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Chemistry',
    board: 'Pearson Edexcel',
    paperCode: '4CH1',
    expectedSchemeSource: 'user_uploaded',
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'blocked_unofficial',
    keyInvariants: [
      'Topic pack repeated Q2 blocks scoped P1-1..P6-2',
      'Never persisted to official single-paper Auto-Catalog DB',
      'Physical PDF order preserved',
    ],
  },
  {
    id: 'section-duplicated',
    dir: 'section-duplicated',
    files: [
      { diskName: 'pdf-1796479452838-fgrhwvpr5.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
    ],
    subject: 'Biology',
    board: 'CIE',
    paperCode: '9700',
    expectedSchemeSource: 'general',
    pageOrderingMode: 'preserve_physical_pdf',
    autoCatalogPolicy: 'blocked_unofficial',
    keyInvariants: [
      'Section 1 Q1-Q6 and Section 2 S2-1..S2-9 stay isolated',
      'Canonical sort places Q1-Q6 before S2-1..S2-9',
    ],
  },
  {
    id: 'teacher-maths',
    dir: 'teacher-maths',
    files: [
      { diskName: 'IMG_7592_page_1_page_5.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7593_page_2_page_1.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7594_page_3_page_2.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7595_page_4_page_3.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_7596_page_5_page_4.jpeg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
    ],
    subject: 'Mathematics',
    expectedSchemeSource: 'general',
    expectedPageOrder: [1, 2, 3, 4, 5],
    pageOrderingMode: 'straighten_loose_images',
    autoCatalogPolicy: 'blocked_non_digital',
    keyInvariants: [
      'Shuffled upload order [5,1,2,3,4] straightens to [1,2,3,4,5]',
      'Teacher red/green ink never misclassified as mark scheme',
    ],
  },
  {
    id: 'teacher-maths-9MA01',
    dir: 'teacher-maths-9MA01',
    files: Array.from({ length: 23 }, (_, i) => ({
      diskName: `IMG_${7647 + i}_page_${i + 1}.jpeg`,
      mimetype: 'image/jpeg' as const,
      roleHint: 'student_paper' as const,
    })),
    digestFile: 'session-digest-sub-1795261832196-b3imh8.txt',
    subject: 'Mathematics',
    board: 'Pearson Edexcel',
    paperCode: '9MA0/01',
    expectedSchemeSource: 'auto_db',
    expectedFullPaperTotalMarks: 100,
    pageOrderingMode: 'straighten_loose_images',
    autoCatalogPolicy: 'blocked_non_digital',
    keyInvariants: [
      'Teacher-marked script pages vetoed by MarkSchemePageDetector',
      'Loose images keep canonical page ordering',
    ],
  },
  {
    id: 'edexcel-wph11-physics-separate-answer',
    dir: 'edexcel-wph11-physics-separate-answer',
    files: [
      { diskName: 'IMG_20261231_160704_page_1.jpg', originalName: 'IMG_20261231_160704.jpg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_20261231_160722_page_2.jpg', originalName: 'IMG_20261231_160722.jpg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_20261231_160729_page_3.jpg', originalName: 'IMG_20261231_160729.jpg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'IMG_20261231_160739_page_4.jpg', originalName: 'IMG_20261231_160739.jpg', mimetype: 'image/jpeg', roleHint: 'student_paper' },
      { diskName: 'pdf-1798721750814-ffjsop989.pdf', originalName: 'January 2020 (IAL) QP.pdf', mimetype: 'application/pdf', roleHint: 'question_paper' },
      { diskName: 'pdf-1798721759082-ufhualnj1.pdf', originalName: 'January 2020 (IAL) MS.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
    ],
    subject: 'Physics',
    board: 'Pearson Edexcel',
    paperCode: 'WPH11/01',
    examSeries: 'January 2020',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 80,
    expectedAttemptedOnlyTotalMarks: 68,
    pageOrderingMode: 'straighten_loose_images',
    autoCatalogPolicy: 'eligible',
    expectedQuestions: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19'],
    keyInvariants: [
      'SEPARATE-ANSWER DEMUX ejects 24-page blank Reference QP PDF after harvesting stems for 4 loose handwritten pages',
      'Omitted compulsory Q13 (6m) and Q14 (6m) are synthesized at $0.00 so full paper totals 26/80 (zero BUDGET_MISMATCH) while Page 0 circle remains 14/21',
      'User-uploaded digital MS PDF parsed via selective diagram rasterization (4/18 pages) and locked with resolvedMarkingSource.type === user_uploaded',
      'Loose handwritten script anchoring prevents 6ηπvr from stealing [QT Q6] and prevents HEADER-DETACH from severing handwritten answers',
    ],
  },
  {
    id: 'edexcel-9ec0-econ-reverse-separate-pdf',
    dir: 'edexcel-9ec0-econ-reverse-separate-pdf',
    files: [
      { diskName: 'pdf-1798840027107-9gs42gunn.pdf', originalName: 'Economics paper 1 2020.pdf.pdf', mimetype: 'application/pdf', roleHint: 'student_paper' },
      { diskName: 'pdf-1798840027129-kvym1woa4.pdf', originalName: 'June 2020 MS - Paper 1 Edexcel (A) Economics A-level.pdf', mimetype: 'application/pdf', roleHint: 'mark_scheme' },
      { diskName: 'pdf-1798840027131-yxwtk8xzd.pdf', originalName: 'June 2020 QP - Paper 1 Edexcel (A) Economics A-level.pdf', mimetype: 'application/pdf', roleHint: 'question_paper' },
    ],
    subject: 'Economics',
    board: 'Pearson Edexcel',
    paperCode: '9EC0/01',
    examSeries: 'October 2020',
    expectedSchemeSource: 'user_uploaded',
    expectedFullPaperTotalMarks: 100,
    pageOrderingMode: 'straighten_loose_images',
    autoCatalogPolicy: 'eligible',
    expectedQuestions: ['1', '2', '3', '4', '5', '6', '7'],
    keyInvariants: [
      'Document-boundary-isolated Helium Mapper keeps 32p born-digital blank QP PDF separate from 17p scanned handwritten answer PDF (zero cross-PDF carry-forward leak)',
      'Early reverse-scan recovery detects Page 17 -> Page 1 handwritten PDF, reverses before scoping/classification, and re-maps forward so Q6e & Q7 essays align cleanly',
      'Noisy false-positive questionAnswer Page 10 on blank Reference QP is reconciled and zero-work downgraded so SEPARATE-ANSWER DEMUX ejects blank QP with zero S2-/S3-/S4- duplicates',
      'Section C optional choice (Q7 attempted, Q8 unattempted) keeps full paper total at 100 marks',
    ],
  },
];
