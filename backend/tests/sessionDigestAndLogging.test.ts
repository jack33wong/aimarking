import { test } from '@jest/globals';
import assert from 'node:assert/strict';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { logDetectionAudit } from '../services/marking/MarkingHelpers.js';
import { runWithLogCapture } from '../utils/RequestLogCapture.js';

function createMockTransporter() {
  const sentEmails: any[] = [];
  const transporter = {
    sendMail: async (mailOptions: any) => {
      sentEmails.push(mailOptions);
      return { messageId: `mock-${sentEmails.length}` };
    },
  } as any;
  return { transporter, sentEmails };
}

test('AdminAlertService aggregates multiple turns for the same sessionId into one idle-timeout digest email', async () => {
  const prevEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevMode = process.env.MARKING_LOG_EMAIL_MODE;
  const prevIdle = process.env.MARKING_LOG_IDLE_TIMEOUT_MS;
  const prevLogResp = process.env.LOG_AI_MARKING_RESPONSE;

  process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'bot@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.MARKING_LOG_EMAIL_MODE = 'all';
  process.env.MARKING_LOG_IDLE_TIMEOUT_MS = '80';
  process.env.LOG_AI_MARKING_RESPONSE = 'true';

  const { transporter, sentEmails } = createMockTransporter();
  AdminAlertService.setTransporterForTesting(transporter);

  try {
    await AdminAlertService.notifyMarkingLog({
      submissionId: 'sub-1',
      sessionId: 'sess-agg-1',
      userId: 'user-123',
      userEmail: 'student@example.com',
      model: 'FAST',
      result: {
        sessionId: 'sess-agg-1',
        studentScore: { awardedMarks: 7, totalMarks: 10, scoreText: '7/10' },
        unifiedSession: {
          title: 'Edexcel Maths 1MA1',
          messages: [
            {
              role: 'user',
              imageLink: 'https://storage.example.com/page1.jpg',
              pdfContexts: [{ url: 'https://storage.example.com/paper.pdf', originalFileName: 'exam.pdf' }],
            },
          ],
        },
        questionResults: [
          { questionNumber: '1', studentScore: { awardedMarks: 4, totalMarks: 5 } },
          { questionNumber: '2', studentScore: { awardedMarks: 3, totalMarks: 5 } },
        ],
      },
      aiResponse: '{"annotations":[]}',
      logsText: 'Marking turn log line 1',
      lineCount: 1,
      durationMs: 1200,
    });

    // Should NOT have sent immediately
    assert.equal(sentEmails.length, 0);
    assert.equal(AdminAlertService.getPendingSessionDigestCount(), 1);

    // Wait 40ms (< 80ms idle timeout) and record a follow-up chat turn — this resets the timer
    await new Promise((r) => setTimeout(r, 40));

    AdminAlertService.recordSessionTurn({
      sessionId: 'sess-agg-1',
      turnType: 'FOLLOW_UP_CHAT',
      userId: 'user-123',
      userEmail: 'student@example.com',
      model: 'FAST',
      userInput: 'Why did I lose 1 mark on Q2?',
      aiResponse: 'You forgot to simplify the fraction.',
      uploadedFiles: [
        { filename: 'page1.jpg', url: 'https://storage.example.com/page1.jpg' }, // duplicate URL should be deduped
        { filename: 'followup.jpg', url: 'https://storage.example.com/followup.jpg' },
      ],
      logsText: 'Follow-up chat log line 1',
      lineCount: 1,
      durationMs: 800,
    });

    assert.equal(sentEmails.length, 0);

    // Wait past the 80ms idle timeout after the second turn
    await new Promise((r) => setTimeout(r, 130));

    assert.equal(sentEmails.length, 1);
    assert.equal(AdminAlertService.getPendingSessionDigestCount(), 0);

    const mail = sentEmails[0];
    assert.equal(mail.subject, '[SESSION DIGEST] student@example.com | sess-agg-1');
    assert.equal(mail.inReplyTo, '<session-sess-agg-1@aimarking.ai>');
    assert.deepEqual(mail.references, ['<session-sess-agg-1@aimarking.ai>']);
    assert.match(mail.text, /7\/10/);
    assert.match(mail.text, /Edexcel Maths 1MA1/);
    assert.match(mail.text, /2 turns/);
    assert.match(mail.text, /OK/);

    // Point 2: uploaded file links present & deduplicated
    assert.match(mail.text, /https:\/\/storage\.example\.com\/page1\.jpg/);
    assert.match(mail.text, /https:\/\/storage\.example\.com\/paper\.pdf/);
    assert.match(mail.text, /https:\/\/storage\.example\.com\/followup\.jpg/);
    const page1Matches = mail.html.match(/https:\/\/storage\.example\.com\/page1\.jpg/g) || [];
    assert.equal(page1Matches.length, 1);

    // Point 1 & Point 4: student input and raw AI response present
    assert.match(mail.text, /Why did I lose 1 mark on Q2\?/);
    assert.match(mail.text, /You forgot to simplify the fraction\./);

    // Combined .txt attachment
    assert.equal(mail.attachments.length, 1);
    assert.equal(mail.attachments[0].filename, 'session-digest-sess-agg-1.txt');
    assert.match(mail.attachments[0].content, /TURN 1: MARKING/);
    assert.match(mail.attachments[0].content, /TURN 2: FOLLOW_UP_CHAT/);
    assert.match(mail.attachments[0].content, /Marking turn log line 1/);
    assert.match(mail.attachments[0].content, /Follow-up chat log line 1/);
  } finally {
    await AdminAlertService.flushAllSessionDigests();
    AdminAlertService.setTransporterForTesting(null);
    process.env.ADMIN_ALERT_EMAIL = prevEmail;
    process.env.SMTP_USER = prevSmtpUser;
    process.env.SMTP_PASS = prevSmtpPass;
    process.env.MARKING_LOG_EMAIL_MODE = prevMode;
    process.env.MARKING_LOG_IDLE_TIMEOUT_MS = prevIdle;
    process.env.LOG_AI_MARKING_RESPONSE = prevLogResp;
  }
});

test('MARKING_LOG_EMAIL_MODE=errors_only suppresses success-only sessions and sends sessions with errors', async () => {
  const prevEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevMode = process.env.MARKING_LOG_EMAIL_MODE;

  process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'bot@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.MARKING_LOG_EMAIL_MODE = 'errors_only';

  const { transporter, sentEmails } = createMockTransporter();
  AdminAlertService.setTransporterForTesting(transporter);

  try {
    AdminAlertService.recordSessionTurn({
      sessionId: 'sess-ok-only',
      turnType: 'QUESTION_MODE',
      model: 'FAST',
      logsText: 'ok log',
      lineCount: 1,
      durationMs: 500,
    });
    await AdminAlertService.flushSessionDigest('sess-ok-only');
    assert.equal(sentEmails.length, 0);

    AdminAlertService.recordSessionTurn({
      sessionId: 'sess-with-err',
      turnType: 'MARKING',
      model: 'FAST',
      logsText: 'initial ok',
      lineCount: 1,
      durationMs: 500,
    });
    AdminAlertService.recordSessionTurn({
      sessionId: 'sess-with-err',
      turnType: 'FOLLOW_UP_CHAT',
      model: 'FAST',
      error: new Error('LLM timeout'),
      logsText: 'error log',
      lineCount: 1,
      durationMs: 200,
    });
    await AdminAlertService.flushSessionDigest('sess-with-err');
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0].subject, /\[SESSION DIGEST\] .* \| sess-with-err/);
    assert.match(sentEmails[0].text, /HAS_ERRORS/);
    assert.match(sentEmails[0].text, /LLM timeout/);
  } finally {
    await AdminAlertService.flushAllSessionDigests();
    AdminAlertService.setTransporterForTesting(null);
    process.env.ADMIN_ALERT_EMAIL = prevEmail;
    process.env.SMTP_USER = prevSmtpUser;
    process.env.SMTP_PASS = prevSmtpPass;
    process.env.MARKING_LOG_EMAIL_MODE = prevMode;
  }
});

test('logDetectionAudit logs full extracted question text without 45-char truncation (Point 3)', async () => {
  const longQuestionText =
    'A particle P moves along a straight line such that its acceleration at time t seconds is given by a = 6t - 4. Given that when t = 2, the velocity is 5 m/s and displacement is 10 m, find the exact displacement when t = 4.';

  let capturedText = '';
  await runWithLogCapture(
    'audit-test',
    async () => {
      logDetectionAudit([
        {
          question: {
            questionNumber: '7a',
            text: longQuestionText,
          },
          detectionResult: {
            found: true,
            match: {
              board: 'Pearson Edexcel',
              qualification: 'A-Level',
              paperCode: '9MA0',
              examSeries: 'June 2023',
              questionNumber: '7a',
              confidence: 0.94,
            },
          },
        },
      ]);
    },
    (captured) => {
      capturedText = captured.logsText;
    }
  );

  assert.match(capturedText, /\[DETECTION AUDIT REPORT\]/);
  assert.match(capturedText, /\[DETECTION FULL EXTRACTED TEXT\]/);
  assert.ok(capturedText.includes(longQuestionText), 'Expected full question text to be present in captured log');
});

test('LOG_AI_MARKING_RESPONSE=false omits raw AI response and REMARK result.results breakdown is extracted', async () => {
  const prevEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevMode = process.env.MARKING_LOG_EMAIL_MODE;
  const prevLogResp = process.env.LOG_AI_MARKING_RESPONSE;

  process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'bot@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.MARKING_LOG_EMAIL_MODE = 'all';
  process.env.LOG_AI_MARKING_RESPONSE = 'false';

  const { transporter, sentEmails } = createMockTransporter();
  AdminAlertService.setTransporterForTesting(transporter);

  try {
    AdminAlertService.recordSessionTurn({
      sessionId: 'sess-remark-1',
      turnType: 'REMARK',
      model: 'FAST',
      result: {
        sessionId: 'sess-remark-1',
        metadata: { totalScore: 8, maxScore: 10 },
        results: [
          { questionNumber: '3', studentScore: { awardedMarks: 8, totalMarks: 10 } },
        ],
      },
      aiResponse: 'SECRET_RAW_AI_OUTPUT',
      logsText: 'Remark log line',
      lineCount: 1,
      durationMs: 600,
    });

    await AdminAlertService.flushSessionDigest('sess-remark-1');
    assert.equal(sentEmails.length, 1);
    const mail = sentEmails[0];
    assert.match(mail.subject, /\[SESSION DIGEST\] .* \| sess-remark-1/);
    assert.match(mail.text, /8\/10/);
    assert.match(mail.text, /Q3: 8\/10/);
    assert.ok(!mail.text.includes('SECRET_RAW_AI_OUTPUT'), 'aiResponse should be omitted when LOG_AI_MARKING_RESPONSE=false');
    assert.ok(!mail.attachments[0].content.includes('SECRET_RAW_AI_OUTPUT'), 'aiResponse should be omitted from attachment when LOG_AI_MARKING_RESPONSE=false');
  } finally {
    await AdminAlertService.flushAllSessionDigests();
    AdminAlertService.setTransporterForTesting(null);
    process.env.ADMIN_ALERT_EMAIL = prevEmail;
    process.env.SMTP_USER = prevSmtpUser;
    process.env.SMTP_PASS = prevSmtpPass;
    process.env.MARKING_LOG_EMAIL_MODE = prevMode;
    process.env.LOG_AI_MARKING_RESPONSE = prevLogResp;
  }
});

test('AdminAlertService auto-merges orphaned PRE_INSPECT into same user MARKING session and threads multi-flush emails', async () => {
  const prevEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevMode = process.env.MARKING_LOG_EMAIL_MODE;

  process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'bot@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.MARKING_LOG_EMAIL_MODE = 'all';

  const { transporter, sentEmails } = createMockTransporter();
  AdminAlertService.setTransporterForTesting(transporter);

  try {
    // 1. Orphaned PRE_INSPECT (no preInspectToken consumed because user clicked Send quickly)
    AdminAlertService.recordSessionTurn({
      sessionId: 'pre-inspect-12345-abc',
      turnType: 'PRE_INSPECT',
      userId: 'uid-shayaan',
      userEmail: 'shayaan@example.com',
      model: 'lite',
      logsText: 'pre-inspect log line',
      lineCount: 1,
      durationMs: 1200,
    });

    // 2. MARKING turn arrives for the same user under real sessionId
    AdminAlertService.recordSessionTurn({
      sessionId: 'sub-999-xyz',
      turnType: 'MARKING',
      userId: 'uid-shayaan',
      userEmail: 'shayaan@example.com',
      model: 'fast',
      logsText: 'marking log line',
      lineCount: 1,
      durationMs: 5000,
    });

    // 3. FOLLOW_UP_CHAT in same session
    AdminAlertService.recordSessionTurn({
      sessionId: 'sub-999-xyz',
      turnType: 'FOLLOW_UP_CHAT',
      userId: 'uid-shayaan',
      userEmail: 'shayaan@example.com',
      model: 'fast',
      userInput: 'Explain Q1',
      logsText: 'chat log line',
      lineCount: 1,
      durationMs: 800,
    });

    // Only 1 pending digest (pre-inspect was merged into sub-999-xyz)
    assert.equal(AdminAlertService.getPendingSessionDigestCount(), 1);
    await AdminAlertService.flushSessionDigest('sub-999-xyz');
    assert.equal(sentEmails.length, 1);

    const firstMail = sentEmails[0];
    assert.equal(firstMail.subject, '[SESSION DIGEST] shayaan@example.com | sub-999-xyz');
    assert.equal(firstMail.inReplyTo, '<session-sub-999-xyz@aimarking.ai>');
    assert.deepEqual(firstMail.references, ['<session-sub-999-xyz@aimarking.ai>']);
    assert.match(firstMail.attachments[0].content, /TURN 1: PRE_INSPECT/);
    assert.match(firstMail.attachments[0].content, /TURN 2: MARKING/);
    assert.match(firstMail.attachments[0].content, /TURN 3: FOLLOW_UP_CHAT/);

    // 4. Later REMARK flush for the same session produces identical Subject & thread headers for Gmail grouping
    AdminAlertService.recordSessionTurn({
      sessionId: 'sub-999-xyz',
      turnType: 'REMARK',
      userId: 'uid-shayaan',
      userEmail: 'shayaan@example.com',
      model: 'fast',
      error: new Error('UNSUPPORTED_SCHEME_FORMAT: bad file'),
      uploadedFiles: [{ filename: 'bad.heic', url: 'https://storage.example.com/bad.heic' }],
      logsText: 'remark log line',
      lineCount: 1,
      durationMs: 300,
    });
    await AdminAlertService.flushSessionDigest('sub-999-xyz');
    assert.equal(sentEmails.length, 2);

    const secondMail = sentEmails[1];
    assert.equal(secondMail.subject, firstMail.subject);
    assert.equal(secondMail.inReplyTo, firstMail.inReplyTo);
    assert.deepEqual(secondMail.references, firstMail.references);
    assert.match(secondMail.text, /https:\/\/storage\.example\.com\/bad\.heic/);
  } finally {
    await AdminAlertService.flushAllSessionDigests();
    AdminAlertService.setTransporterForTesting(null);
    process.env.ADMIN_ALERT_EMAIL = prevEmail;
    process.env.SMTP_USER = prevSmtpUser;
    process.env.SMTP_PASS = prevSmtpPass;
    process.env.MARKING_LOG_EMAIL_MODE = prevMode;
  }
});

test('AdminAlertService preserves valid client timestamps within +/-5m and falls back on skewed/invalid timestamps', () => {
  const prevPersist = (AdminAlertService as any).persistTelemetryEvent;
  (AdminAlertService as any).persistTelemetryEvent = async () => {};
  try {
    const anonId = `anon_ts_test_${Date.now()}`;
    const validClientTs = new Date(Date.now() - 8500).toISOString();
    const skewedClientTs = new Date(Date.now() - 20 * 60 * 1000).toISOString();

    AdminAlertService.recordTelemetryEvent(anonId, undefined, 'route_changed', '/', { navType: 'navigate' }, undefined, validClientTs);
    AdminAlertService.recordTelemetryEvent(anonId, undefined, 'route_changed', '/login', {}, undefined, skewedClientTs);

    const history = AdminAlertService.getRecentFunnelHistory(anonId);
    assert.equal(history.length, 2);
    assert.equal(history[0].timestamp, validClientTs);
    assert.notEqual(history[1].timestamp, skewedClientTs);
    assert.ok(Math.abs(Date.now() - Date.parse(history[1].timestamp)) < 5000);
  } finally {
    (AdminAlertService as any).persistTelemetryEvent = prevPersist;
  }
});

test('Guest-to-auth conversion promotes pre-inspect digests and flushImmediately sends marking digest right away', async () => {
  const prevEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevMode = process.env.MARKING_LOG_EMAIL_MODE;
  const prevIdle = process.env.MARKING_LOG_IDLE_TIMEOUT_MS;

  process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'bot@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.MARKING_LOG_EMAIL_MODE = 'all';
  process.env.MARKING_LOG_IDLE_TIMEOUT_MS = '60000'; // 60s idle timer (must not wait for it)

  const { transporter, sentEmails } = createMockTransporter();
  AdminAlertService.setTransporterForTesting(transporter);

  try {
    // 1. Two guest pre-inspect turns from the same IP before signing in
    AdminAlertService.recordSessionTurn({
      sessionId: 'pre-inspect-1001-egpc5',
      turnType: 'PRE_INSPECT',
      userId: 'guest:116.49.168.200',
      model: 'lite',
      userInput: 'MS.pdf, QP.pdf',
      logsText: 'pre-inspect-1 log',
      lineCount: 1,
      durationMs: 4700,
    });
    AdminAlertService.recordSessionTurn({
      sessionId: 'pre-inspect-1002-cnubv',
      turnType: 'PRE_INSPECT',
      userId: 'guest:116.49.168.200',
      model: 'lite',
      userInput: 'MS.pdf, QP.pdf, IMG_0748.jpeg',
      logsText: 'pre-inspect-2 log',
      lineCount: 1,
      durationMs: 2400,
    });

    // 2. Auth wall conversion telemetry arrives with authenticated UID
    AdminAlertService.appendFunnelEventToPreInspectDigest({
      actor: '8aIgGnMoFCY8qHV3XQRXKciwnm53',
      preInspectSessionId: 'pre-inspect-1002-cnubv',
      line: '📊 [FUNNEL] auth_wall_converted | 8aIgGnMoFCY8qHV3XQRXKciwnm53 | trigger=marking_submit | method=google',
    });

    // 3. Marking turn completes under authenticated UID with flushImmediately: true
    await AdminAlertService.notifyMarkingLog({
      submissionId: 'sub-econ-1',
      sessionId: 'sess-econ-q12',
      userId: '8aIgGnMoFCY8qHV3XQRXKciwnm53',
      guestUserId: 'guest:116.49.168.200',
      userEmail: 'reneecheunghiuchai@gmail.com',
      model: 'fast',
      result: {
        sessionId: 'sess-econ-q12',
        unifiedSession: { title: 'Edexcel Economics WEC11/01 · Summer 2022 Q12' },
        studentScore: { awardedMarks: 14, totalMarks: 20, scoreText: '14/20' },
      },
      logsText: 'marking pipeline completed Q12',
      lineCount: 1,
      durationMs: 12000,
      flushImmediately: true,
    });

    // Must have flushed immediately with both pre-inspect turns merged and zero orphaned digests
    assert.equal(sentEmails.length, 1);
    assert.equal(AdminAlertService.getPendingSessionDigestCount(), 0);
    const mail = sentEmails[0];
    assert.equal(mail.subject, '[SESSION DIGEST] reneecheunghiuchai@gmail.com | sess-econ-q12');
    assert.match(mail.text, /Edexcel Economics WEC11\/01/);
    assert.match(mail.attachments[0].content, /pre-inspect-1 log/);
    assert.match(mail.attachments[0].content, /pre-inspect-2 log/);
    assert.match(mail.attachments[0].content, /auth_wall_converted/);
    assert.match(mail.attachments[0].content, /marking pipeline completed Q12/);
  } finally {
    await AdminAlertService.flushAllSessionDigests();
    AdminAlertService.setTransporterForTesting(null);
    process.env.ADMIN_ALERT_EMAIL = prevEmail;
    process.env.SMTP_USER = prevSmtpUser;
    process.env.SMTP_PASS = prevSmtpPass;
    process.env.MARKING_LOG_EMAIL_MODE = prevMode;
    process.env.MARKING_LOG_IDLE_TIMEOUT_MS = prevIdle;
  }
});

test('Multiple guest PRE_INSPECT turns merge into one single digest email when guest drops off at auth wall', async () => {
  const prevEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevMode = process.env.MARKING_LOG_EMAIL_MODE;
  const prevIdle = process.env.MARKING_LOG_IDLE_TIMEOUT_MS;

  process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
  process.env.SMTP_USER = 'bot@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.MARKING_LOG_EMAIL_MODE = 'all';
  process.env.MARKING_LOG_IDLE_TIMEOUT_MS = '60000';

  const { transporter, sentEmails } = createMockTransporter();
  AdminAlertService.setTransporterForTesting(transporter);

  try {
    AdminAlertService.recordSessionTurn({
      sessionId: 'pre-inspect-2001-aaaa1',
      turnType: 'PRE_INSPECT',
      userId: 'guest:165.99.40.174',
      sessionTitle: 'Physics · Ready to mark',
      model: 'lite',
      userInput: 'photo1.jpg (95KB)',
      logsText: 'pre-inspect turn 1',
      lineCount: 1,
      durationMs: 1200,
    });
    AdminAlertService.recordSessionTurn({
      sessionId: 'pre-inspect-2002-bbbb2',
      turnType: 'PRE_INSPECT',
      userId: 'guest:165.99.40.174',
      sessionTitle: 'Pearson Edexcel · Physics · Ready to mark',
      model: 'lite',
      userInput: 'photo1.jpg (95KB), photo2.jpg (87KB), photo3.jpg (skipped)',
      logsText: 'pre-inspect turn 2',
      lineCount: 1,
      durationMs: 1500,
    });

    // Funnel event references the second (merged) pre-inspect session ID
    const appended = AdminAlertService.appendFunnelEventToPreInspectDigest({
      actor: 'guest:165.99.40.174',
      preInspectSessionId: 'pre-inspect-2002-bbbb2',
      line: '📊 [FUNNEL] auth_wall_google_error | guest:165.99.40.174 | code=auth/network-request-failed',
    });
    assert.equal(appended, true);
    assert.equal(AdminAlertService.getPendingSessionDigestCount(), 1);

    await AdminAlertService.flushAllSessionDigests();
    assert.equal(sentEmails.length, 1);
    const mail = sentEmails[0];
    assert.match(mail.attachments[0].content, /TURN 1: PRE_INSPECT[\s\S]*pre-inspect turn 1/);
    assert.match(mail.attachments[0].content, /TURN 2: PRE_INSPECT[\s\S]*pre-inspect turn 2/);
    assert.match(mail.attachments[0].content, /auth_wall_google_error/);
  } finally {
    await AdminAlertService.flushAllSessionDigests();
    AdminAlertService.setTransporterForTesting(null);
    process.env.ADMIN_ALERT_EMAIL = prevEmail;
    process.env.SMTP_USER = prevSmtpUser;
    process.env.SMTP_PASS = prevSmtpPass;
    process.env.MARKING_LOG_EMAIL_MODE = prevMode;
    process.env.MARKING_LOG_IDLE_TIMEOUT_MS = prevIdle;
  }
});
