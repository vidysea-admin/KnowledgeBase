/**
 * packages/meeting-bot/src/calendar/state/skip-describe.ts — T-037 unit `t037-veto-skip-reasons-and-optout-identity`.
 * Operator-facing text for a skipped item. `describeSkip` moved here verbatim from schedule-tick.ts (that file is
 * at its 300-line budget). SKIP_REASON_MEANING is a TOTAL record over SkipReason: adding a reason without
 * deciding what it means to an operator no longer compiles.
 */
import type { SkippedItem, SkipReason } from "@lkb/core";

export const SKIP_REASON_MEANING: Record<SkipReason, string> = {
  "no-join-link": "no join link on the invite",
  "past": "the meeting already ended",
  "untrusted-sender": "the sender is not trusted, or the invite was rejected",
  "needs-registration": "registration is required first",
  "duplicate-session": "the same meeting is already scheduled",
  "overlap-lost": "another meeting overlaps and wins",
  "not-webinar": "not classified as a webinar",
  "needs-review": "needs a human review",
  "cancelled": "the meeting was cancelled",
  "invalid-time": "the start or end time is invalid",
  "unsafe-join-link": "the join link is not safe to open",
  "opted-out": "the owner opted out of this meeting, so the bot will not join it",
  "rule-denied": "a join rule denies this meeting, so the bot will not join it",
  "rules-unevaluable": "the join rules could not be read or evaluated, so the bot did not join (failing closed)",
  "unverified-link-source": "link found in the invite text, not verified, so the bot will not join it automatically; if you trust the invite, send the bot to it manually (send-now)",
};

/** Reasons produced by the join-rules veto layer; only these get the explanatory sentence (older log lines unchanged). */
export const VETO_SKIP_REASONS: readonly SkipReason[] = ["opted-out", "rule-denied", "rules-unevaluable"];
/** Reasons whose log line also carries the operator sentence: the veto reasons plus the T-036 link-provenance reason. */
const EXPLAINED_SKIP_REASONS: readonly SkipReason[] = [...VETO_SKIP_REASONS, "unverified-link-source"];

export function describeSkip(s: SkippedItem): string {
  const detail = s.detail ? ` (${s.detail})` : "";
  const meaning = EXPLAINED_SKIP_REASONS.includes(s.reason) ? ` — ${SKIP_REASON_MEANING[s.reason]}` : "";
  return `  skip [${s.reason}]${detail} — ${s.source}:${s.sourceId} "${s.title}"${meaning}`;
}

/** D-266 R1: the public label and operator sentence for a registration stop (row reason stays "needs-registration", and
 * every older registrationReason value stays readable). Only these values carry a precise label. */
export const REGISTRATION_SKIP_LABEL: Readonly<Record<string, string>> = {
  "payment-required": "registration-needs-payment", "challenge-payment-login": "registration-needs-payment",
  "captcha-required": "registration-needs-captcha", "phone-required": "registration-needs-phone",
  "login-required": "registration-needs-login", "unknown-field": "registration-needs-unknown-field",
  "missing-required-data": "registration-identity-invalid", "consent-required": "registration-needs-consent",
  "registration-closed": "registration-closed", "registration-unconfirmed": "registration-unconfirmed", "not-a-meeting": "not-a-meeting",
  // D-268
  "captcha-challenge": "registration-needs-human-check", "unknown-frame": "registration-needs-human-check",
  "provider-not-supported": "registration-provider-held", "registered-awaiting-confirmation-mail": "registered-awaiting-confirmation-mail",
  // D-268 cycle 2
  "invalid-profile-values": "registration-identity-invalid", "registration-capped-missed": "registration-capped-missed",
};
export const REGISTRATION_SKIP_MEANING: Readonly<Record<string, string>> = {
  "registration-needs-payment": "the registration page asks for payment, a card or a sign-in, so the bot did not register",
  "registration-needs-captcha": "the registration page has a captcha, so the bot did not register",
  "registration-needs-phone": "the registration page requires a phone number, so the bot did not register",
  "registration-needs-login": "the registration page requires signing in, so the bot did not register",
  "registration-needs-unknown-field": "the registration page requires a field other than name, email and organisation, so the bot did not register",
  "registration-needs-consent": "the registration page requires ticking a consent box, so the bot did not register",
  "registration-closed": "registration for this meeting is closed",
  "registration-unconfirmed": "the bot registered but no confirmation mail with a join link arrived in time",
  "not-a-meeting": "the link is a watch page (for example YouTube), not a meeting the bot can join",
  "registration-needs-human-check": "the registration page showed a captcha challenge or an unknown embedded frame, so it needs a human check; register by hand",
  "registration-provider-held": "registration on this provider (Zoho) is held until the bot can join its personal links; register by hand",
  "registered-awaiting-confirmation-mail": "the bot registered, but the page showed no webinar id, so the confirmation mail cannot be matched automatically; check the bot mailbox",
  "registration-identity-invalid": "the registration page needs a value the bot's registration identity does not supply or the page refused it; fix the registration identity, then clear this row to retry",
  "registration-capped-missed": "not registered: daily registration limit reached",
};
export function describeRegistrationReason(reason: unknown): string | undefined {
  const label = typeof reason === "string" && Object.hasOwn(REGISTRATION_SKIP_LABEL, reason) ? REGISTRATION_SKIP_LABEL[reason]! : undefined;
  return label ? `${label} — ${REGISTRATION_SKIP_MEANING[label]}` : undefined;
}
