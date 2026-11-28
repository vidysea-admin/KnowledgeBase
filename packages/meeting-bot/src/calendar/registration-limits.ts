/**
 * D-268 (R1 fix cycle 1): bounds on browser registrations and the cross-mail owner lookup.
 * Counts come from the schedule state itself (operations[].registration.attemptedAt), so a restart keeps them.
 * Nothing here opens a browser; the caller writes the returned stop reason before any launch.
 */
import type { AutoRecordCandidateInput } from "@lkb/core";
import { registrationProviderFor } from "./registration-settings.js";

export interface RegistrationLimits { perTick: number; perSenderDomainPerDay: number; perProviderPerDay: number; launchesPerDay?: number }
/** launchesPerDay (cycle 2) bounds every browser launch, including stops before submit, which the other daily caps no longer count. */
export const REGISTRATION_LIMITS: Readonly<Required<RegistrationLimits>> = Object.freeze({perTick: 3, perSenderDomainPerDay: 2, perProviderPerDay: 2, launchesPerDay: 6});
const DAY = 24 * 3600000;
type Rows = Record<string, Record<string, any>>;

/** Second-level public suffixes kept whole (a small fixed rule, not the full public suffix list). */
const SUFFIX2 = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "co.in", "org.in", "ac.in", "net.in", "com.au", "net.au", "org.au", "edu.au"]);
/** D-268 cycle 2: the registrable domain of a sender (last two labels, or three under a listed suffix), so subdomains share a cap. */
export function registrableDomain(email: unknown): string | undefined {
  if (typeof email !== "string" || email.lastIndexOf("@") <= 0) return undefined;
  const labels = email.slice(email.lastIndexOf("@") + 1).toLowerCase().replace(/\.+$/, "").split(".");
  if (labels.length < 2 || labels.some(label => label === "")) return undefined;
  return labels.slice(SUFFIX2.has(labels.slice(-2).join(".")) && labels.length > 2 ? -3 : -2).join(".");
}
/** A stop before submit never reached the provider, so it uses only the total launch bound. */
const notAttempted = (attempt: Record<string, any>) => attempt.phase === "action_required" && attempt.preSubmitEvidence?.disposition === "not-attempted";

/** One key per registration page: Zoom by its register path, Zoho by sessionId, others by host, path and non-tracking query. */
export function normalizedRegistrationUrl(url: unknown): string | undefined {
  let parsed: URL; try { parsed = new URL(String(url)); } catch { return undefined; }
  const provider = registrationProviderFor(parsed.href), path = parsed.pathname.replace(/\/+$/, "");
  if (provider === "zoom") return `zoom|${path}`;
  if (provider === "zoho") return `zoho|${parsed.searchParams.get("sessionId")}`;
  for (const key of [...parsed.searchParams.keys()]) if (/^(utm_.+|tk|ref|source|fbclid|gclid|mc_[a-z]+)$/i.test(key)) parsed.searchParams.delete(key);
  parsed.searchParams.sort();
  return `${parsed.hostname.toLowerCase()}${path}?${parsed.searchParams.toString()}`;
}

/** Another mail's attempt for the same page or the same session, in any phase (reminders and forwards never register again). */
export function registrationOwner(operations: Rows, candidate: AutoRecordCandidateInput,
  identity?: {sourceIds: string[]; sessionKeys: string[]}): string | undefined {
  const page = normalizedRegistrationUrl(candidate.registrationUrl);
  for (const [key, row] of Object.entries(operations)) {
    const attempt = row.registration;
    if (!attempt || attempt.sourceId === candidate.id) continue;
    if ((page !== undefined && normalizedRegistrationUrl(attempt.registrationUrl) === page) ||
      identity?.sessionKeys.includes(key) || identity?.sourceIds.includes(attempt.sourceId)) return key;
  }
  return undefined;
}

/** True when one more browser launch would pass the per-tick bound, the daily launch bound, or a per-sender-domain or
 * per-provider daily bound (the last two count only attempts that reached submit or may have). */
export function registrationCapped(operations: Rows, candidate: AutoRecordCandidateInput, launchedThisTick: number,
  now: string, limits: RegistrationLimits = REGISTRATION_LIMITS): boolean {
  if (launchedThisTick >= limits.perTick) return true;
  const since = Date.parse(now) - DAY, domain = registrableDomain(candidate.senderEmail), provider = registrationProviderFor(candidate.registrationUrl);
  let byDomain = 0, byProvider = 0, launches = 0;
  for (const row of Object.values(operations)) {
    const attempt = row.registration, at = Date.parse(attempt?.attemptedAt);
    if (!attempt || !Number.isFinite(at) || at <= since) continue;
    launches++;
    if (attempt.sourceId === candidate.id || notAttempted(attempt)) continue;
    if (domain !== undefined && registrableDomain(attempt.organizerEmail) === domain) byDomain++;
    if (provider !== undefined && registrationProviderFor(attempt.registrationUrl) === provider) byProvider++;
  }
  return launches >= (limits.launchesPerDay ?? REGISTRATION_LIMITS.launchesPerDay) || byDomain >= limits.perSenderDomainPerDay || byProvider >= limits.perProviderPerDay;
}
