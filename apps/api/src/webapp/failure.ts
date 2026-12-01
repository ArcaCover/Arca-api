import { MAX_CUSTOM_ACTIONS, WebappConflict, type WebappConflictReason } from './types.js';

/**
 * Why the webapp refused a request, in the domain's words. It carries no HTTP status: the routes translate each code into one, in a
 * single map (routes.ts), so the services never speak HTTP.
 */
export const FAILURE_CODES = ['invalid_request', 'unauthorized', 'payment_required', 'forbidden', 'not_found', 'conflict', 'gone',
  'rate_limited', 'billing_unavailable', 'auth_unavailable'] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export class WebappFailure extends Error {
  /** `retryAfter`, in seconds: when a `rate_limited` request may be tried again. */
  constructor(readonly code: FailureCode, message: string, readonly retryAfter?: number) {
    super(message);
    this.name = 'WebappFailure';
  }
}
export const fail = (code: FailureCode, message: string) => new WebappFailure(code, message);

export const CONFLICTS: Record<WebappConflictReason, string> = {
  scan_claimed: 'This analysis already belongs to an organization',
  last_owner: 'An organization always keeps at least one owner',
  already_member: 'This user already belongs to the organization',
  already_invited: 'This email already has a pending invitation',
  deletion_pending: 'A deletion request is already pending',
  action_limit: `An organization keeps at most ${MAX_CUSTOM_ACTIONS} actions of its own`,
  already_reviewed: 'This deletion request was already reviewed',
  invitation_closed: 'This invitation is no longer valid',
  sole_owner: 'You are the only owner of an organization: make someone else an owner or request its deletion first',
};

/** The rules the repository enforces atomically come back as a conflict. */
export async function orConflict<T>(write: Promise<T>): Promise<T> {
  try { return await write; } catch (error) {
    if (error instanceof WebappConflict) throw fail('conflict', CONFLICTS[error.reason]);
    throw error;
  }
}
