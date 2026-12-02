import type { InvitationView } from '@arca/contracts';
import type { EmailMessage, Mailer } from './mailer.js';

type InvitableRole = InvitationView['role'];
const ROLE_PHRASE: Record<InvitableRole, string> = { admin: 'an admin', member: 'a member', viewer: 'a viewer' };

// An organization name is typed by a customer: it never reaches a header with a line break in it, nor the markup unescaped.
// eslint-disable-next-line no-control-regex -- control characters are what it strips.
const oneLine = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');
const longDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

/**
 * The invitation of DN-13 §4.6, in English like the whole interface. It carries only what the invitee needs: the organization,
 * who invites (their email: there is no name to show), the role, the link and when it expires.
 */
export function invitationEmail(input: { to: string; from: string; orgName: string; inviterEmail: string; role: InvitableRole;
  inviteUrl: string; expiresAt: string; invitationId: string }): EmailMessage {
  const org = oneLine(input.orgName), inviter = oneLine(input.inviterEmail), role = ROLE_PHRASE[input.role];
  const expires = longDate(input.expiresAt);
  const text = [
    `${inviter} invited you to join ${org} on ARCA as ${role}.`,
    '',
    'Accept the invitation:',
    input.inviteUrl,
    '',
    `The link expires on ${expires}. You will sign in with a code we send to this address.`,
    '',
    "If you weren't expecting this invitation, you can ignore this email.",
  ].join('\n');
  const html = [
    `<p>${escapeHtml(inviter)} invited you to join <strong>${escapeHtml(org)}</strong> on ARCA as ${role}.</p>`,
    `<p><a href="${escapeHtml(input.inviteUrl)}">Accept the invitation</a></p>`,
    `<p>The link expires on ${expires}. You will sign in with a code we send to this address.</p>`,
    "<p>If you weren't expecting this invitation, you can ignore this email.</p>",
  ].join('\n');
  // One invitation, one email: a reinvitation is a new invitation with its own id, and so its own email.
  return { from: input.from, to: input.to, subject: `You're invited to join ${org} on ARCA`, text, html,
    idempotencyKey: `invitation-${input.invitationId}` };
}

/** What an invitee is told: the invitation just written, with the link that exists in clear only now. */
export type InvitationNotice = { invitationId: string; to: string; orgName: string; inviterEmail: string; role: InvitableRole;
  inviteUrl: string; expiresAt: string };

/**
 * How an invitation reaches its invitee (DN-13 §4.6): a port MembershipService is given, so sending email is composed in, not
 * inherited. It throws when the notice was not delivered; the service logs that and keeps the invitation.
 */
export interface InvitationNotifier {
  notify(notice: InvitationNotice): Promise<void>;
}

/** Emails the invitation through a Mailer: Resend or SES in the real webapp, memory in the debug modes and the tests. */
export class MailInvitationNotifier implements InvitationNotifier {
  constructor(private readonly mail: { mailer: Mailer; from: string }) {}

  async notify(notice: InvitationNotice): Promise<void> {
    await this.mail.mailer.send(invitationEmail({ ...notice, from: this.mail.from }));
  }
}

/** Tells no one: the mock demo seed's invitations, which are accepted by the seed itself, and a service built without a mailer. */
export const NO_INVITATION_NOTIFIER: InvitationNotifier = { notify: async () => undefined };
