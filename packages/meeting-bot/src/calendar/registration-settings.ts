/**
 * D-266 R1: attendance-mode registration settings. The hosted bot cannot see the API's per-tenant policy store, so the
 * bot identity comes from LKB_REGISTRATION_IDENTITY and the form from a built-in provider profile (Zoom, Zoho). Values
 * are validated and bounded here and never logged: every refusal is a public code, never the value that failed.
 */
import { isAbsolute } from "node:path";
import type { AutoRecordCandidateInput } from "@lkb/core";

export type RegistrationProvider = "zoom" | "zoho";
export interface BotIdentity { firstName: string; lastName: string; email: string; organization?: string }
const refuse = (code: string): never => { throw Object.assign(new Error("Registration settings refused"), {code}); };
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 &&
  value.length <= max && value === value.trim() && !/[\x00-\x1f\x7f<>]/.test(value);
const EMAIL = /^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+$/;

/** Missing identity → code "unapproved" (profile-required); malformed → "invalid". Never echoes the value. */
export function parseRegistrationIdentity(raw: unknown): BotIdentity {
  if (raw === undefined || raw === "") return refuse("unapproved");
  if (typeof raw !== "string" || raw.length > 2048) return refuse("invalid");
  let value: unknown; try { value = JSON.parse(raw); } catch { return refuse("invalid"); }
  const keys = ["firstName", "lastName", "email", "organization"];
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) return refuse("invalid");
  const row = value as Record<string, unknown>;
  if (!text(row.firstName, 100) || !text(row.lastName, 100) || !text(row.email, 254) || !EMAIL.test(row.email) ||
    (row.organization !== undefined && !text(row.organization, 200))) return refuse("invalid");
  return {firstName: row.firstName, lastName: row.lastName, email: row.email, ...(row.organization !== undefined ? {organization: row.organization as string} : {})};
}

/** Fixed hosts per provider: the registration page and the authenticated confirmation-mail domains. */
const PROVIDERS: Record<RegistrationProvider, {page: (host: string, path: string, url: URL) => boolean; mail: (domain: string) => boolean}> = {
  zoom: {page: (host, path) => (host === "zoom.us" || /^[a-z0-9-]{1,63}\.zoom\.us$/.test(host)) && /^\/(?:webinar|meeting)\/register\/[A-Za-z0-9_-]{1,128}\/?$/.test(path),
    mail: domain => domain === "zoom.us" || domain.endsWith(".zoom.us")},
  zoho: {page: (host, path, url) => /^(?:meeting\.zoho\.(?:com|in|eu|com\.au)|(?:www\.)?zohowebinar\.com|webinar\.zoho\.(?:com|in|eu))$/.test(host) &&
    /\/register(?:\/|$)/.test(path) && /^\d{6,20}$/.test(url.searchParams.get("sessionId") ?? ""),
    mail: domain => /^(?:zoho\.(?:com|in|eu|com\.au)|zohowebinar\.com|zohomeeting\.com)$/.test(domain) || /\.zoho\.(?:com|in|eu|com\.au)$/.test(domain)},
};
const WATCH = /^(?:(?:www|m)\.)?(?:youtube\.com|youtu\.be|vimeo\.com)$/;

export function registrationProviderFor(url: unknown): RegistrationProvider | undefined {
  let parsed: URL; try { parsed = new URL(String(url)); } catch { return undefined; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return undefined;
  return (Object.keys(PROVIDERS) as RegistrationProvider[]).find(name => PROVIDERS[name].page(parsed.hostname, parsed.pathname, parsed));
}
/** A watch page (YouTube, Vimeo) is a stream to view, not a meeting the bot can register for or attend. */
export function isWatchLink(url: unknown): boolean {
  try { return WATCH.test(new URL(String(url)).hostname); } catch { return false; }
}
export function providerMailDomain(provider: unknown, senderEmail: unknown): boolean {
  if (provider !== "zoom" && provider !== "zoho" || typeof senderEmail !== "string") return false;
  const at = senderEmail.lastIndexOf("@"), domain = senderEmail.slice(at + 1).toLowerCase();
  return at > 0 && PROVIDERS[provider].mail(domain);
}
/** The provider's own webinar id carried by a join link (Zoom number) or registration URL (Zoho sessionId). */
export function providerMeetingId(provider: unknown, url: unknown): string | undefined {
  let parsed: URL; try { parsed = new URL(String(url)); } catch { return undefined; }
  if (parsed.protocol !== "https:") return undefined;
  if (provider === "zoom" && (parsed.hostname === "zoom.us" || parsed.hostname.endsWith(".zoom.us"))) return /^\/(?:j|w)\/(\d{9,12})\/?$/.exec(parsed.pathname)?.[1];
  if (provider === "zoho" && registrationProviderFor(url) === "zoho") return parsed.searchParams.get("sessionId") ?? undefined;
  return undefined;
}
/** D-268: a provider confirmation must carry its own start, within 3 h of the registered one (an undefined start never binds). */
export const providerStartMatches = (start: unknown, registered: string) => typeof start === "string" && Number.isFinite(Date.parse(start)) &&
  Math.abs(Date.parse(start) - Date.parse(registered)) <= 3 * 3600000;

export const validWebinarId = (provider: unknown, id: unknown) => typeof id === "string" &&
  (provider === "zoom" ? /^\d{9,12}$/.test(id) : provider === "zoho" ? /^\d{6,20}$/.test(id) : false);

export interface RegistrationRuntimeSettings { python: string; profileDir: string; browserExecutable?: string; timeoutMs?: number }
/** Build the per-candidate config from settings only. Unknown hosts are refused; watch links are not meetings. */
export function createAttendanceRegistrationConfig(options: {identity: unknown; runtime: () => unknown}) {
  return (candidate: AutoRecordCandidateInput) => {
    if (isWatchLink(candidate.registrationUrl)) return refuse("not-meeting");
    const provider = registrationProviderFor(candidate.registrationUrl);
    if (!provider) return refuse("unsupported");
    // D-268: held until the bot can join Zoho's personal links (isDirectWebinarJoin knows no Zoho shape): no browser opens.
    if (provider === "zoho") return refuse("held");
    const runtime = options.runtime() as Partial<RegistrationRuntimeSettings> | undefined;
    if (!runtime || typeof runtime !== "object") return refuse("unavailable");
    if (!text(runtime.python, 4096) || !text(runtime.profileDir, 4096) || !isAbsolute(runtime.python) || !isAbsolute(runtime.profileDir)) return refuse("invalid");
    const operator = parseRegistrationIdentity(options.identity);
    return {python: runtime.python, profileDir: runtime.profileDir,
      ...(runtime.browserExecutable !== undefined ? {browserExecutable: runtime.browserExecutable} : {}),
      ...(runtime.timeoutMs !== undefined ? {timeoutMs: runtime.timeoutMs} : {}),
      operator, allowedHosts: [new URL(candidate.registrationUrl!).hostname], form: {mode: "fill-and-click" as const, provider}};
  };
}
