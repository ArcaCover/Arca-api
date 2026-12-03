import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { DirectorySource, Layer1Pipeline, Layer1Result, WebsiteSource } from '@arca/contracts';
import { DEBUG_REQUEST_HEADER, DebugModeResponse, DebugScanState, DebugScenario, isInjected,
  type DebugSeedResponse } from '@arca/contracts/debug';
import { verifySessionToken } from '../auth/session-token.js';
import type { AssessmentAgent } from '../assessment/service.js';
import type { ScanLimiter, WindowLimiter } from '../http/rate-limit.js';
import { InProcessPipeline } from '../pipeline/in-process-pipeline.js';
import type { MockAppAuth } from '../webapp/auth.js';
import type { MockBillingProvider } from '../webapp/billing.js';
import type { InMemoryWebappRepository } from '../webapp/in-memory.js';
import type { MemoryMailer } from '../webapp/mailer.js';
import type { InMemoryAuthAdmin } from '../webapp/auth-admin.js';
import type { WebappServices } from '../webapp/services.js';
import type { RoutingAssessmentRepository, RoutingScanRepository } from './isolation.js';
import { describeDemo, seedDemo, type SeedDeps, type SeededDemo } from './seed.js';
import { injectDirectory, injectWebsite } from './sources.js';

/** What createApp needs from the debug modes. Production never builds one, so none of it is reachable there (DN-09 5.1). */
export type DebugTools = {
  /** `null` when the header is absent or injects nothing; `ok: false` when it is not a valid scenario. */
  parseScenario(header: string | undefined): { ok: true; scenario: DebugScenario | null } | { ok: false };
  /** Moves the scan to in-memory storage before its first write and remembers its scenario. */
  beginScan(scanId: string, scenario: DebugScenario): void;
  pipelineFor(scenario: DebugScenario): Layer1Pipeline;
  /** A FAILED scan is stored without its result, so the debug view keeps the per-source diagnostics here (DN-09 5.2). */
  keepFailedSources(scanId: string, sources: Layer1Result['sources']): void;
  takePollFault(scanId: string): 'unauthorized' | 'server_error' | 'hang' | null;
  reportFault(scanId: string): boolean;
  assessmentAgentFor(scanId: string): AssessmentAgent | undefined;
  /**
   * True only in mock, with the simulated webapp: only then does the demo seed exist (DN-11 §4.6), and only then does createApp
   * build the scan runner it needs, which skips the scan limiter. In live-debug that runner would scan a real site and write
   * to the shared database, so the webapp runs there without a seed.
   */
  readonly seeds: boolean;
  /** `seed` carries the app's own scan runner and assessments, exactly when `seeds` is true. */
  routes(context: { limiter: ScanLimiter; webappLimiter?: WindowLimiter; sessionSecret: string;
    seed?: Pick<SeedDeps, 'runScan' | 'assessments'> }): Hono;
};

// A server error or a hang spoils this many polls, then the scan answers again, so the front can be seen recovering.
const FAULTY_POLLS = 2;

// A planner that never answers, so the assessment falls back to its rules. It stops as soon as it is aborted:
// the planning deadline ends the job instead of leaving it pending.
const stalledPlanner: NonNullable<AssessmentAgent> = { model: 'debug-stalled-planner', plan: (_input, signal) =>
  new Promise((_resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) };

// The custom header forces a CORS preflight, which only the allowed origins pass: without it any page open in the
// browser could fire a debug write as a simple request.
const withoutDebugHeader = (c: Context, what: string) => c.req.header(DEBUG_REQUEST_HEADER) === '1' ? null
  : c.json({ error: 'invalid_request', message: `${what} needs the ${DEBUG_REQUEST_HEADER}: 1 header` }, 400);
const MockLogin = z.object({ email: z.string().trim().email().max(320), platformAdmin: z.boolean().optional() }).strict();
const MockPayment = z.object({ sessionId: z.string().min(1) }).strict();
const SEED_TIMEOUT_MS = 60_000;

export function createDebugTools(options: {
  mode: 'mock' | 'live-debug'; describe: DebugModeResponse;
  sources: { website: WebsiteSource; bar: DirectorySource; avvo: DirectorySource };
  scans: RoutingScanRepository; assessments: RoutingAssessmentRepository; pipelineTimeoutMs: number;
  clearDurableMemory?: () => void;
  /**
   * The simulated login and payment of the webapp (DN-10 §4.1, §4.4), in both debug modes: in live-debug the scans are real
   * and the accounts, organizations and billing are these in-memory pieces (DN-12 §7). The demo seed (DN-11 §4.6) runs on
   * them in mock only. With the real providers (DN-13 §3.2) there is none, so those routes do not exist. `mailer` holds the
   * invitations the simulated webapp sent; a reset forgets them with the rest of its memory.
   */
  webapp?: { auth: MockAppAuth; billing: MockBillingProvider; services: WebappServices; repository: InMemoryWebappRepository;
    mailer?: MemoryMailer; authAdmin?: InMemoryAuthAdmin };
  /** How long a seed request waits before it answers 504; the run itself goes on. */
  seedTimeoutMs?: number;
}): DebugTools {
  const { scans, assessments, sources, webapp } = options;
  const seeds = webapp !== undefined && options.mode === 'mock';
  // Checked once, here: the mode route can only ever serve enums and booleans, never a key or a URL (DN-09 7).
  const description = DebugModeResponse.parse(options.describe);
  const scenarios = new Map<string, DebugScenario>();
  const polls = new Map<string, number>();
  const failedSources = new Map<string, Layer1Result['sources']>();
  // The demo organization last seeded, and the run in flight, which every request meanwhile shares. A reset forgets both, and a
  // run it overtook is not remembered when it ends.
  let seeded: SeededDemo | null = null;
  let seeding: Promise<DebugSeedResponse> | null = null;
  let resets = 0;
  function seed(deps: SeedDeps): Promise<DebugSeedResponse> {
    if (seeding) return seeding;
    const epoch = resets;
    const run = (async () => {
      const current = seeded && await describeDemo(deps.repository, seeded);
      if (current) return current;
      const fresh = await seedDemo(deps);
      if (epoch === resets) seeded = fresh;
      const described = await describeDemo(deps.repository, fresh);
      if (!described) throw new Error('The demo organization was gone as soon as it was seeded');
      return described;
    })();
    seeding = run;
    const settle = () => { if (seeding === run) seeding = null; };
    // Logged here, so a run that fails after its requests gave up with a 504 still says why.
    void run.then(settle, (error: unknown) => {
      settle();
      console.error('[debug] demo seed failed', error instanceof Error ? error.message : 'Unknown error');
    });
    return run;
  }
  return {
    parseScenario(header) {
      if (header === undefined) return { ok: true, scenario: null };
      let value: unknown;
      try { value = JSON.parse(header); } catch { return { ok: false }; }
      const parsed = DebugScenario.safeParse(value);
      if (!parsed.success) return { ok: false };
      // Latency only exists in mock (DN-09 5.3). Elsewhere it is dropped before it can count as an injection: a value left
      // over from a mock session in the same tab would otherwise move a clean live-debug scan to memory, off the cache.
      const scenario = options.mode === 'mock' ? parsed.data : { ...parsed.data, latency: 'instant' as const };
      // A scenario that injects nothing is a normal scan: it keeps the domain cache and durable storage.
      return { ok: true, scenario: isInjected(scenario) ? scenario : null };
    },
    beginScan(scanId, scenario) {
      scans.isolate(scanId);
      scenarios.set(scanId, scenario);
    },
    pipelineFor(scenario) {
      // The configured budget, not the pipeline's 55 s default, which would cut the slow latency (70 s) short.
      return new InProcessPipeline({ website: injectWebsite(sources.website, scenario, { latency: options.mode === 'mock' }),
        bar: injectDirectory('bar', sources.bar, scenario), avvo: injectDirectory('avvo', sources.avvo, scenario),
        repository: scans, timeoutMs: options.pipelineTimeoutMs });
    },
    keepFailedSources(scanId, sources) { failedSources.set(scanId, sources); },
    takePollFault(scanId) {
      const fault = scenarios.get(scanId)?.http.poll ?? 'none';
      if (fault === 'none') return null;
      // An expired session stays expired.
      if (fault === 'unauthorized') return fault;
      const count = (polls.get(scanId) ?? 0) + 1;
      polls.set(scanId, count);
      return count <= FAULTY_POLLS ? fault : null;
    },
    reportFault: scanId => scenarios.get(scanId)?.http.report === 'unavailable',
    assessmentAgentFor: scanId => scenarios.get(scanId)?.planner === 'timeout' ? stalledPlanner : undefined,
    seeds,
    routes({ limiter, webappLimiter, sessionSecret, seed: seedPieces }) {
      // Both ways round: no seed without its scan runner, and no scan runner where there is no seed to hand it to.
      if (seeds !== (seedPieces !== undefined)) throw new Error('The demo seed and its scan runner exist only in mock, and only together');
      const app = new Hono();
      app.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
      app.get('/mode', c => c.json(description));
      // The same capability as the poll: the token issued for this scan, held by the email it was issued to.
      app.get('/scan/:scanId', async c => {
        const scanId = c.req.param('scanId');
        const token = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
        const claims = token ? await verifySessionToken(token, sessionSecret) : null;
        if (!claims || claims.scanId !== scanId) return c.json({ error: 'unauthorized', message: 'Invalid or missing session token' }, 401);
        const scan = await scans.get(scanId);
        if (!scan) return c.json({ error: 'not_found', message: 'Scan not found' }, 404);
        if (scan.email !== claims.email) return c.json({ error: 'unauthorized', message: 'Invalid session token' }, 401);
        const scenario = scenarios.get(scanId) ?? null;
        // Parsed against the strict contract, which has no field for the email.
        return c.json(DebugScanState.parse({ scanId, status: scan.status, canonicalDomain: scan.canonical_domain,
          domainResolution: scan.domain_resolution, createdAt: scan.created_at, completedAt: scan.completed_at,
          durationMs: scan.duration_ms, cached: scan.cached,
          storage: scans.isIsolated(scanId) ? 'memory' : description.storageBackend, injected: scenario !== null, scenario,
          // Null while the scan runs, and for a failure no source reported on: a thrown pipeline, or one this process did not run.
          sources: scan.result?.sources ?? failedSources.get(scanId) ?? null }));
      });
      // The limiter always, and the simulated webapp, which only ever lives in this process: forgetting it in live-debug lets
      // the same real scan be claimed again instead of paying for another. The scans and assessments held in memory only in
      // mock (DN-09 5.2). Supabase is never touched. The isolated ids are never forgotten, so a wiped injected scan answers
      // 404 and never falls through to durable storage.
      app.post('/reset', c => {
        const refused = withoutDebugHeader(c, 'A debug reset');
        if (refused) return refused;
        limiter.clear();
        webappLimiter?.clear();
        webapp?.repository.clear();
        webapp?.mailer?.clear();
        webapp?.authAdmin?.clear();
        if (options.mode === 'mock') {
          scans.overlay.clear();
          assessments.overlay.clear();
          options.clearDurableMemory?.();
          seeded = null;
          seeding = null;
          resets++;
        }
        return c.json({ ok: true });
      });
      if (!webapp) return app;
      // A token in the shape of a Supabase one, for any email; platformAdmin also makes that user an ARCA platform admin.
      app.post('/auth/login', async c => {
        const refused = withoutDebugHeader(c, 'A mock login');
        if (refused) return refused;
        const body = MockLogin.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: 'invalid_request', message: 'A valid email is required' }, 400);
        const session = await webapp.auth.issue(body.data.email);
        // The simulated login names a user by their email, so a closed account (DELETE /me) would come back as itself and be
        // refused everywhere. Say so here instead; a reset forgets it.
        if ((await webapp.repository.getProfile(session.user.userId))?.deleted_at) {
          return c.json({ error: 'conflict', message: 'This simulated account was deleted; a debug reset forgets it' }, 409);
        }
        if (body.data.platformAdmin) await webapp.repository.grantPlatformAdmin(session.user.userId, session.user.userId);
        return c.json(session);
      });
      // Stands in for Stripe's checkout.session.completed webhook: the event goes through the same BillingService method.
      app.post('/billing/pay', async c => {
        const refused = withoutDebugHeader(c, 'A mock payment');
        if (refused) return refused;
        const body = MockPayment.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: 'invalid_request', message: 'A checkout session id is required' }, 400);
        // The payment of a policy (Prompt 21): the session completes and the policy is issued, as Stripe's webhook would.
        if (webapp.billing.isPolicySession(body.data.sessionId)) {
          const paid = webapp.billing.payPolicy(body.data.sessionId);
          if (!paid) return c.json({ error: 'conflict', message: 'Unknown or already paid checkout session' }, 409);
          await webapp.services.policies.settle(paid.policyId, { sessionId: paid.sessionId, subscriptionId: paid.subscriptionId });
          return c.json({ ok: true });
        }
        const event = webapp.billing.pay(body.data.sessionId);
        // After a reset the session may name an organization that no longer exists.
        if (!event || await webapp.services.billing.applySimulatedEvent(event) !== 'applied') {
          return c.json({ error: 'conflict', message: 'Unknown or already paid checkout session' }, 409);
        }
        return c.json({ ok: true });
      });
      if (!seedPieces) return app;
      // The demo organization (DN-11 §4.6): a paid one with a user of each role, built through the real flow. Asking again
      // returns it as the demo left it; a new one is built only when there is none, it was deleted or a reset forgot it.
      app.post('/seed', async c => {
        const refused = withoutDebugHeader(c, 'A demo seed');
        if (refused) return refused;
        const run = seed({ ...webapp, ...seedPieces });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.seedTimeoutMs ?? SEED_TIMEOUT_MS); });
        try {
          // On a timeout the run goes on: asking again joins it, or returns what it built.
          const demo = await Promise.race([run, late]);
          return demo ? c.json(demo) : c.json({ error: 'timeout', message: 'The demo seed did not finish in time' }, 504);
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'unknown error';
          return c.json({ error: 'internal_error', message: `The demo seed failed: ${reason}` }, 500);
        } finally {
          clearTimeout(timer);
        }
      });
      return app;
    },
  };
}
