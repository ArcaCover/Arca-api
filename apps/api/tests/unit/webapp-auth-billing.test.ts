import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SignJWT, UnsecuredJWT, decodeJwt, decodeProtectedHeader } from 'jose';
import { UpdateActionRequest } from '@arca/contracts';
import { issueSessionToken, verifySessionToken } from '../../src/auth/session-token.js';
import { MockAppAuth } from '../../src/webapp/auth.js';
import { MockBillingProvider } from '../../src/webapp/billing.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';

const secret = 'webapp-auth-test-secret-'.repeat(2);
const T0 = Date.parse('2026-10-25T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const APP = 'http://localhost:3000';
const [monthly, annual] = DEFAULT_PLANS as [typeof DEFAULT_PLANS[number], typeof DEFAULT_PLANS[number]];

// The mock signs with a key of its own, derived from the scan session secret, never with the secret itself.
const mockKey = createHmac('sha256', secret).update('arca-mock-auth').digest();

// Signs a token by hand, so each test changes exactly one of the things the verifier must insist on.
async function forge(claims: { iss?: string; aud?: string; alg?: string; key?: string | Uint8Array; exp?: boolean } = {}) {
  const jwt = new SignJWT({ email: 'a@x.co' }).setProtectedHeader({ alg: claims.alg ?? 'HS256' })
    .setSubject('00000000-0000-8000-8000-000000000000').setIssuer(claims.iss ?? 'arca-mock-auth')
    .setAudience(claims.aud ?? 'authenticated').setIssuedAt();
  if (claims.exp !== false) jwt.setExpirationTime('1h');
  const key = claims.key ?? mockKey;
  return jwt.sign(typeof key === 'string' ? new TextEncoder().encode(key) : key);
}

describe('mock app auth', () => {
  it('a mock token round-trips and is stable per email', async () => {
    const auth = new MockAppAuth(secret, () => T0);
    const upper = await auth.issue('A@x.co');
    const lower = await auth.issue('a@x.co');
    expect(upper.user).toEqual({ userId: lower.user.userId, email: 'a@x.co' });
    expect(upper.user.userId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect((await auth.issue('b@x.co')).user.userId).not.toBe(upper.user.userId);
    expect(upper.expiresAt).toBe('2026-10-26T00:00:00.000Z');
    expect(await auth.verify(upper.token)).toEqual(upper.user);
    expect(await auth.verify(lower.token)).toEqual(upper.user);

    expect(decodeProtectedHeader(upper.token).alg).toBe('HS256');
    const claims = decodeJwt(upper.token);
    expect(claims).toMatchObject({ iss: 'arca-mock-auth', aud: 'authenticated', sub: upper.user.userId, email: 'a@x.co' });
    expect(claims.exp! - claims.iat!).toBe(12 * 60 * 60);

    // A fresh verifier with the same secret accepts it: nothing lives in the issuing object.
    expect(await new MockAppAuth(secret, () => T0).verify(upper.token)).toEqual(upper.user);
  });

  it('a mock user id is a UUID the contracts take as an assignee, as they take a Supabase one', async () => {
    const auth = new MockAppAuth(secret, () => T0);
    const { userId } = (await auth.issue('member@firm.com')).user;
    // The contracts test pins this same id, so the two cannot drift apart unnoticed.
    expect(userId).toBe('2c294f0a-7fef-8432-994d-eb217db83c68');
    for (const email of ['member@firm.com', 'a@x.co', 'owner@robust.arca.example', 'viewer+demo@robust.arca.example']) {
      const assigneeUserId = (await auth.issue(email)).user.userId;
      expect(UpdateActionRequest.parse({ assigneeUserId }), email).toEqual({ assigneeUserId });
    }
  });

  it('a token with another issuer, audience or algorithm is rejected', async () => {
    const auth = new MockAppAuth(secret);
    expect(await auth.verify(await forge())).toEqual({ userId: '00000000-0000-8000-8000-000000000000', email: 'a@x.co' });

    expect(await auth.verify(await issueSessionToken('sc_1', 'a@x.co', secret))).toBeNull();
    expect(await auth.verify(await forge({ iss: 'arca-api' }))).toBeNull();
    expect(await auth.verify(await forge({ aud: 'arca-scan' }))).toBeNull();
    expect(await auth.verify(await forge({ alg: 'HS512' }))).toBeNull();
    expect(await auth.verify(await forge({ key: 'another-secret-'.repeat(3) }))).toBeNull();
    // Signed with the scan session secret itself, every claim right: still refused, the key is not the same.
    expect(await auth.verify(await forge({ key: secret }))).toBeNull();
    expect(await auth.verify(await forge({ exp: false }))).toBeNull();
    expect(await auth.verify(new UnsecuredJWT({ email: 'a@x.co' }).setSubject('u').setIssuer('arca-mock-auth')
      .setAudience('authenticated').setExpirationTime('1h').encode())).toBeNull();
    expect(await auth.verify('not-a-token')).toBeNull();
  });

  it('a mock app token is never a scan session token', async () => {
    const auth = new MockAppAuth(secret);
    expect(await verifySessionToken((await auth.issue('a@x.co')).token, secret)).toBeNull();
    // Even signed with the scan secret itself, the issuer and audience keep it out.
    expect(await verifySessionToken(await forge({ key: secret }), secret)).toBeNull();
    expect(await verifySessionToken(await issueSessionToken('sc_1', 'a@x.co', secret), secret)).toEqual({ scanId: 'sc_1', email: 'a@x.co' });
  });

  it('an expired token is rejected', async () => {
    let clock = T0;
    const auth = new MockAppAuth(secret, () => clock);
    const { token, user } = await auth.issue('a@x.co');
    clock = T0 + 12 * HOUR - 1000;
    expect(await auth.verify(token)).toEqual(user);
    clock = T0 + 12 * HOUR;
    expect(await auth.verify(token)).toBeNull();
  });
});

describe('mock billing', () => {
  const urls = { successUrl: `${APP}/app/billing/return?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${APP}/app/billing` };

  it('a checkout is paid once, and Stripe\'s reads of it answer like Stripe\'s would', async () => {
    const billing = new MockBillingProvider(APP, () => T0);
    expect([billing.mode, billing.webhooks, billing.needsCatalogPrice]).toEqual(['simulated', false, false]);
    const { customerId } = await billing.ensureCustomer({ orgId: 'org_1', name: 'Smith & Co', email: 'owner@firm.com' });
    const first = await billing.createCheckout({ orgId: 'org_1', customerId, plan: monthly, ...urls });
    const second = await billing.createCheckout({ orgId: 'org_2', customerId: 'cus_mock_2', plan: annual, ...urls });
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.url).toBe(`${APP}/app/billing/mock-checkout?session=${first.sessionId}`);
    expect(first.expiresAt).toBe('2026-10-25T13:00:00.000Z');
    expect(await billing.checkoutState(first.sessionId)).toEqual({ sessionId: first.sessionId, orgId: 'org_1', customerId, subscriptionId: null,
      status: 'open', livemode: false, uiMode: 'hosted', clientSecret: null, paid: false });
    // An embedded one (DN-13 §19) is read back with its client secret, as Stripe's is.
    const embedded = await billing.createEmbeddedCheckout({ orgId: 'org_4', customerId: 'cus_mock_4', plan: monthly, returnUrl: urls.successUrl });
    expect(await billing.checkoutState(embedded.sessionId)).toMatchObject({ uiMode: 'embedded', clientSecret: embedded.clientSecret, status: 'open' });

    const paid = billing.pay(first.sessionId);
    expect(paid).toEqual({ id: expect.any(String), type: 'checkout.completed', orgId: 'org_1', status: 'active', planCode: 'monthly',
      customerId, subscriptionId: expect.any(String), currentPeriodEnd: '2026-11-25T12:00:00.000Z', checkoutSessionId: first.sessionId });
    expect(billing.pay(first.sessionId)).toBeNull();
    expect(billing.pay('cs_unknown')).toBeNull();
    expect(await billing.checkoutState(first.sessionId)).toMatchObject({ status: 'complete', subscriptionId: paid!.subscriptionId });
    expect(await billing.subscriptionState(paid!.subscriptionId!)).toMatchObject({ status: 'active', orgId: 'org_1', planCode: 'monthly',
      currentPeriodEnd: '2026-11-25T12:00:00.000Z' });
    expect(await billing.expireCheckout(first.sessionId)).toBe('complete');

    const yearly = billing.pay(second.sessionId);
    expect(yearly).toMatchObject({ orgId: 'org_2', planCode: 'annual', currentPeriodEnd: '2027-10-25T12:00:00.000Z' });
    expect(yearly!.id).not.toBe(paid!.id);
    const third = await billing.createCheckout({ orgId: 'org_3', customerId: 'cus_mock_3', plan: monthly, ...urls });
    expect(await billing.expireCheckout(third.sessionId)).toBe('expired');
    expect(billing.pay(third.sessionId)).toBeNull();
  });

  it('the portal returns to billing, a cancellation is recorded, and no webhook is ever accepted', async () => {
    const billing = new MockBillingProvider(`${APP}/`, () => T0);
    expect(await billing.createPortal({ customerId: 'cus_mock_1', returnUrl: `${APP}/app/billing` })).toEqual({ url: `${APP}/app/billing` });
    expect(billing.canceled).toEqual([]);
    const { sessionId } = await billing.createCheckout({ orgId: 'org_1', customerId: 'cus_mock_1', plan: monthly, ...urls });
    const { subscriptionId } = billing.pay(sessionId)!;
    await billing.cancel({ orgId: 'org_1', subscriptionId: subscriptionId! });
    expect(billing.canceled).toEqual(['org_1']);
    expect(await billing.subscriptionState(subscriptionId!)).toMatchObject({ status: 'canceled' });
    expect(await billing.parseWebhook()).toBeNull();
    expect(await billing.recentSubscriptionIds()).toEqual([]);
    expect(await billing.createPrice({ plan: monthly, amountCents: 1, currency: 'usd', interval: 'month' }))
      .toEqual({ priceId: expect.stringMatching(/^price_mock_/), productId: 'prod_mock' });
  });
});
