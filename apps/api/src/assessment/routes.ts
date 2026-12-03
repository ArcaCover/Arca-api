import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { CompleteRequest, IssuePolicyRequest, isUnderwritingResult, PolicyCheckoutResponse, PolicyConflictResponse, SaveAnswerRequest, StartedAssessmentResponse } from '@arca/contracts';
import { verifySessionToken } from '../auth/session-token.js';
import type { ScanRepository } from '../repositories/types.js';
import type { AssessmentRepository } from './repository.js';
import { AssessmentFailure, PolicyExists, type AssessmentService } from './service.js';
import { assessmentReportFilename, isCompleted, renderAssessmentHtml } from '../report/assessment.js';

export function assessmentRoutes(deps: { scans: ScanRepository; repository: AssessmentRepository; service: AssessmentService; sessionSecret: string;
  /** Turns the report's HTML into a PDF. Without it the report endpoint answers 503. */
  renderReport?: (html: string) => Promise<Uint8Array<ArrayBuffer>>;
  /** Debug modes only: whether the scan was started with an injected report failure. */
  reportFault?: (scanId: string) => boolean;
}) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.use('/assessment/*', bodyLimit({ maxSize: 16_384,
    onError: c => c.json({ error: 'invalid_request', message: 'Assessment request is too large' }, 413) }));
  app.onError((error, c) => {
    if (error instanceof AssessmentFailure) {
      if (error.status === 429) c.header('Retry-After', '60');
      return c.json({ error: error.code, message: error.message }, error.status);
    }
    if (error instanceof PolicyExists) {
      return c.json(PolicyConflictResponse.parse({ error: 'policy_exists', message: error.message, policy: error.policy }), 409);
    }
    console.error('[assessment] request failed', error.message);
    return c.json({ error: 'internal_error', message: 'Unable to save or load the assessment; try again' }, 500);
  });
  async function claims(authorization: string | undefined) {
    const token = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1];
    return token ? verifySessionToken(token, deps.sessionSecret) : null;
  }
  async function authorizeScan(authorization: string | undefined, scanId: string) {
    const session = await claims(authorization);
    if (!session || session.scanId !== scanId) return null;
    const scan = await deps.scans.get(scanId);
    return scan && scan.email === session.email ? scan : null;
  }
  async function authorizeAssessment(authorization: string | undefined, id: string) {
    const session = await claims(authorization);
    if (!session) return { ok: false as const, status: 401 as const, error: 'unauthorized' as const };
    const record = await deps.repository.get(id);
    if (!record) return { ok: false as const, status: 404 as const, error: 'not_found' as const };
    if (record.scan_id !== session.scanId) return { ok: false as const, status: 401 as const, error: 'unauthorized' as const };
    const scan = await deps.scans.get(record.scan_id);
    if (!scan || scan.email !== session.email) return { ok: false as const, status: 401 as const, error: 'unauthorized' as const };
    return { ok: true as const };
  }
  app.post('/scan/:scanId/assessment', async c => {
    const scan = await authorizeScan(c.req.header('Authorization'), c.req.param('scanId'));
    if (!scan) return c.json({ error: 'unauthorized', message: 'Invalid or missing scan session token' }, 401);
    const record = await deps.service.start(scan);
    return c.json(StartedAssessmentResponse.parse({ assessmentId: record.id, status: record.status }), record.status === 'PLANNING' ? 202 : 200);
  });
  app.use('/assessment/:assessmentId/*', async (c, next) => {
    const access = await authorizeAssessment(c.req.header('Authorization'), c.req.param('assessmentId')!);
    if (!access.ok) return c.json({ error: access.error, message: access.error === 'not_found' ? 'Assessment not found' : 'Invalid or missing scan session token' }, access.status);
    await next();
  });
  // Explicit base route guard: Hono's wildcard middleware intentionally does not include the bare path.
  app.get('/assessment/:assessmentId', async c => {
    const access = await authorizeAssessment(c.req.header('Authorization'), c.req.param('assessmentId'));
    if (!access.ok) return c.json({ error: access.error, message: access.error === 'not_found' ? 'Assessment not found' : 'Invalid or missing scan session token' }, access.status);
    return c.json(deps.service.view(await deps.service.get(c.req.param('assessmentId'))));
  });
  app.put('/assessment/:assessmentId/answers/:questionId', async c => {
    const body = SaveAnswerRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_answer', message: 'Provide a valid answer object' }, 400);
    const record = await deps.service.save(c.req.param('assessmentId'), c.req.param('questionId'), body.data.answer);
    return c.json(deps.service.view(record));
  });
  app.post('/assessment/:assessmentId/complete', async c => {
    const body = CompleteRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_request', message: 'An explicit attestation of truthfulness is required' }, 400);
    return c.json(await deps.service.complete(c.req.param('assessmentId')));
  });
  app.get('/assessment/:assessmentId/result', async c => c.json(await deps.service.result(c.req.param('assessmentId'))));
  // Opens the payment of a quote's policy (Prompt 21): 201 when the pending policy is created now, 200 for the same request again
  // (its open session, or the issued policy with no session), 409 pre_checkout_required before the pre-checkout, 409 policy_exists
  // when it was issued with another limit or plan. The policy is issued when the payment is confirmed, never here.
  app.post('/assessment/:assessmentId/policy', async c => {
    const body = IssuePolicyRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_request', message: 'Provide limitAmount and a paymentOption of annual or monthly' }, 400);
    // The payer is the person the scan belongs to: the email of its session, the one the pre-checkout's claim matched.
    const session = await claims(c.req.header('Authorization'));
    const { created, checkoutUrl, policy } = await deps.service.checkoutPolicy(c.req.param('assessmentId'), body.data, session!.email);
    return c.json(PolicyCheckoutResponse.parse({ policyId: policy.policyId, status: policy.status, checkoutUrl, policy }), created ? 201 : 200);
  });
  app.get('/assessment/:assessmentId/policy', async c => c.json(await deps.service.policy(c.req.param('assessmentId'))));
  app.get('/assessment/:assessmentId/report.pdf', async c => {
    const record = await deps.service.get(c.req.param('assessmentId'));
    if (deps.reportFault?.(record.scan_id)) return c.json({ error: 'report_unavailable', message: 'Injected report failure' }, 503);
    if (!isCompleted(record)) throw new AssessmentFailure('incomplete', 'Complete the assessment before requesting its report');
    // No report for a declined application: it would carry the score and tier the results screen no longer shows.
    if (isUnderwritingResult(record.result) && record.result.outcome.type === 'declined') {
      throw new AssessmentFailure('conflict', 'There is no report for this assessment');
    }
    if (!deps.renderReport) return c.json({ error: 'report_unavailable', message: 'Report rendering is not configured' }, 503);
    const html = renderAssessmentHtml(record);
    // Answered here: this sub-app's error handler would blame saving or loading the assessment, which worked.
    const pdf = await deps.renderReport(html).catch((error: unknown) => {
      console.error('[assessment] report rendering failed', record.id, error instanceof Error ? error.message : 'Unknown error');
      return null;
    });
    if (!pdf) return c.json({ error: 'report_unavailable', message: 'The report could not be prepared; try again' }, 503);
    return c.body(pdf, 200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${assessmentReportFilename(record)}"` });
  });
  return app;
}
