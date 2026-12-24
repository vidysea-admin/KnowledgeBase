/** Bind QA audit evidence to the exact transcript bytes committed by the producer. */
import { createHash } from "node:crypto";

export const transcriptBytesSha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const finite = n => typeof n === "number" && Number.isFinite(n);
const count = n => Number.isSafeInteger(n) && n >= 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = message => { throw new Error(`QA report: ${message}`); };

/** Validate audit counts/indices before they can authorize a transcript generation. */
export function assertQaReport(report) {
  if (!object(report) || report.durationValid !== true || !finite(report.durationSec) || report.durationSec <= 0) fail("audio duration invalid");
  for (const field of ["inputCount", "outputCount", "clampedCount"]) if (!count(report[field])) fail(`invalid ${field}`);
  for (const field of ["clampedIndices", "dropped", "nonMonotonicIndices"]) if (!Array.isArray(report[field])) fail(`invalid ${field}`);
  if (!object(report.hallucination) || !Array.isArray(report.hallucination.pastEndIndices) || !Array.isArray(report.hallucination.repeatedRuns) ||
      !count(report.hallucination.repeatThreshold) || report.hallucination.repeatThreshold < 2) fail("invalid hallucination evidence");
  const indices = (values, name) => {
    if (values.some(i => !count(i) || i >= report.inputCount) || new Set(values).size !== values.length) fail(`invalid ${name} indices`);
  };
  indices(report.clampedIndices, "clamped"); indices(report.nonMonotonicIndices, "non-monotonic");
  indices(report.hallucination.pastEndIndices, "past-end");
  const dropped = report.dropped.map(d => {
    if (!object(d) || !["invalid-duration", "invalid-timing", "start-at-or-beyond-duration"].includes(d.reason) || typeof d.suspectedHallucination !== "boolean") fail("invalid dropped evidence");
    if (d.suspectedHallucination !== (d.reason === "start-at-or-beyond-duration")) fail("contradictory dropped evidence");
    return d.index;
  });
  indices(dropped, "dropped");
  if (report.inputCount !== report.outputCount + dropped.length || report.clampedCount !== report.clampedIndices.length ||
      report.clampedIndices.some(i => dropped.includes(i)) || report.nonMonotonicIndices.some(i => dropped.includes(i))) fail("contradictory counts/indices");
  const expectedPast = report.dropped.filter(d => d.suspectedHallucination).map(d => d.index).sort((a, b) => a - b);
  if (JSON.stringify(expectedPast) !== JSON.stringify([...report.hallucination.pastEndIndices].sort((a, b) => a - b))) fail("contradictory past-end evidence");
  for (const run of report.hallucination.repeatedRuns) {
    if (!object(run) || typeof run.text !== "string" || !run.text.trim() || !count(run.startIndex) || !count(run.length) ||
        run.length < report.hallucination.repeatThreshold || run.startIndex + run.length > report.inputCount) fail("invalid repeated-run evidence");
  }
  for (const field of ["totalTurnSec", "overshootSec", "maxInputEndSec"]) if (!finite(report[field]) || report[field] < 0) fail(`invalid ${field}`);
  if (Math.abs(report.overshootSec - Math.max(0, report.totalTurnSec - report.durationSec)) > 1e-6) fail("contradictory overshoot evidence");
}

export function assertQaGenerationShape(proof) {
  if (!object(proof) || proof.version !== 1 || !/^[0-9a-f]{64}$/.test(proof.turnsSha256 ?? "") ||
      !finite(proof.durationSec) || proof.durationSec <= 0 || !Array.isArray(proof.spans)) fail("unbound or malformed transcript generation");
  assertQaReport(proof.merged);
  if (proof.merged.durationSec !== proof.durationSec) fail("merged duration mismatch");
  if (proof.privacy !== undefined) {
    const p = proof.privacy;
    if (!object(p) || !/^[0-9a-f]{64}$/.test(p.receiptSha256 ?? "") || !/^[0-9a-f]{64}$/.test(p.sanitizedAudioSha256 ?? "") ||
        !Array.isArray(p.publicIntervals) || !p.publicIntervals.length) fail("invalid privacy generation binding");
    let previousEnd = 0;
    for (const window of p.publicIntervals) {
      if (!object(window) || !finite(window.tStart) || !finite(window.tEnd) || window.tStart < previousEnd ||
          window.tEnd <= window.tStart || window.tEnd > proof.durationSec) fail("invalid public privacy intervals");
      previousEnd = window.tEnd;
    }
  }
  if (Object.hasOwn(proof, "silence")) {
    // Silence the producer excluded from expected speech; admission re-reads it under qaSha256 (private-recording.mjs).
    const s = proof.silence, keys = ["version", "detector", "noiseDb", "minSeconds", "audioSha256", "intervals"];
    if (!object(s) || Object.keys(s).length !== keys.length || Object.keys(s).some(k => !keys.includes(k)) || s.version !== 1 ||
        typeof s.detector !== "string" || !s.detector || !finite(s.noiseDb) || !finite(s.minSeconds) || s.minSeconds <= 0 ||
        !/^[0-9a-f]{64}$/.test(s.audioSha256 ?? "") || !Array.isArray(s.intervals) ||
        (proof.privacy && s.audioSha256 !== proof.privacy.sanitizedAudioSha256)) fail("invalid silence evidence");
    let previousEnd = 0;
    for (const w of s.intervals) {
      if (!object(w) || !finite(w.tStart) || !finite(w.tEnd) || w.tStart < previousEnd || w.tEnd <= w.tStart || w.tEnd > proof.durationSec) fail("invalid silence evidence");
      previousEnd = w.tEnd;
    }
  }
  const ids = new Set();
  let accepted = 0;
  let retainedOutputCount = 0;
  for (const span of proof.spans) {
    if (!object(span) || typeof span.id !== "string" || !span.id.trim() || ids.has(span.id) || typeof span.accepted !== "boolean" ||
        !finite(span.offsetSeconds) || span.offsetSeconds < 0) fail("invalid span attempt identity");
    ids.add(span.id);
    assertQaReport(span.report);
    if (proof.privacy && (!span.providerReport || !span.privacy)) fail("privacy span lacks raw provider/exclusion evidence");
    // Turns the producer excluded as invented over confirmed silence: provider -> privacy -> silence -> span report.
    let publicInputCount = span.report.inputCount;
    if (span.silence !== undefined) {
      const s = span.silence;
      if (!proof.silence || !span.providerReport || !object(s) || !count(s.inputCount) || !count(s.outputCount) || s.offsetSeconds !== span.offsetSeconds ||
          s.outputCount !== span.report.inputCount || !Array.isArray(s.excludedIndices) || !s.excludedIndices.length ||
          s.inputCount !== s.outputCount + s.excludedIndices.length || s.excludedIndices.some(i => !count(i) || i >= s.inputCount) ||
          new Set(s.excludedIndices).size !== s.excludedIndices.length) fail("contradictory silent-turn exclusion evidence");
      publicInputCount = s.inputCount;
    }
    if (span.providerReport !== undefined) {
      assertQaReport(span.providerReport);
      if (span.providerReport.durationSec !== span.report.durationSec) fail("raw/public span duration mismatch");
      if (span.privacy !== undefined && span.privacy !== null) {
        const p = span.privacy;
        if (!proof.privacy || !object(p) || p.receiptSha256 !== proof.privacy.receiptSha256 ||
            !count(p.inputCount) || !count(p.outputCount) || p.inputCount !== span.providerReport.inputCount ||
            p.outputCount !== publicInputCount || p.offsetSeconds !== span.offsetSeconds ||
            !Array.isArray(p.excludedIndices) || p.inputCount !== p.outputCount + p.excludedIndices.length ||
            p.excludedIndices.some(i => !count(i) || i >= p.inputCount) || new Set(p.excludedIndices).size !== p.excludedIndices.length ||
            p.excludedIndices.some(i => span.providerReport.dropped.some(d => d.index === i))) fail("contradictory privacy exclusion counts/indices");
      } else if (span.providerReport.inputCount !== publicInputCount) fail("raw/public input count changed without privacy evidence");
    } else if (span.privacy !== undefined && span.privacy !== null) fail("privacy exclusions lack raw provider report");
    if (span.accepted) {
      accepted++;
      retainedOutputCount += span.report.outputCount;
      if (span.offsetSeconds >= proof.durationSec || span.report.durationSec > proof.durationSec - span.offsetSeconds + 1e-6) fail("accepted span outside recording");
    }
  }
  if (proof.merged.outputCount > 0 && accepted === 0) fail("accepted span evidence missing");
  if (retainedOutputCount !== proof.merged.inputCount) fail("accepted span count does not reconcile with merged input");
}

/** Producer calls AFTER committing turns.json; bytes are read from that actual committed file. */
export function buildTranscriptQaGeneration({ turnsBytes, durationSec, spans, merged, privacy, silence }) {
  const proof = structuredClone({ version: 1, turnsSha256: transcriptBytesSha256(turnsBytes), durationSec, spans, merged,
    ...(privacy === undefined ? {} : { privacy }), ...(silence === undefined ? {} : { silence }) });
  assertQaGenerationShape(proof);
  return proof;
}

/** Retained attempts gate ingestion; rejected retry attempts remain visible audit metadata. */
export function qaReportFailureReasons(report, label) {
  const reasons = [];
  if (report.dropped.some(d => d.reason === "invalid-timing" || d.reason === "invalid-duration")) reasons.push(`${label}: invalid dropped timing`);
  if (report.hallucination.pastEndIndices.length) reasons.push(`${label}: turn(s) past the audio end (possible hallucination)`);
  if (report.hallucination.repeatedRuns.length) reasons.push(`${label}: repeated-turn run(s) (possible hallucination)`);
  if (report.nonMonotonicIndices.length) reasons.push(`${label}: non-monotonic turn(s)`);
  return reasons;
}

/** Raw provider anomalies of an accepted span. A repeated line counts only by its members NOT excluded over confirmed
 *  silence ("Thank you." through a silent wait must not refuse the real talk after it); survivors are also in span.report. */
export function providerFailureReasons(span, label) {
  const report = span.providerReport, hidden = new Set(span.privacy?.excludedIndices ?? []), silent = new Set(span.silence?.excludedIndices ?? []);
  if (!silent.size) return qaReportFailureReasons(report, label);
  const publicToRaw = Array.from({ length: report.inputCount }, (_, i) => i).filter(i => !hidden.has(i)), excluded = new Set([...silent].map(i => publicToRaw[i]));
  const survives = run => Array.from({ length: run.length }, (_, i) => run.startIndex + i).filter(i => !excluded.has(i)).length >= report.hallucination.repeatThreshold;
  return qaReportFailureReasons({ ...report, hallucination: { ...report.hallucination, repeatedRuns: report.hallucination.repeatedRuns.filter(survives) } }, label);
}

/** Audible parts of `intervals`. */
export function withoutSilence(intervals, silent) {
  const out = [];
  for (const w of intervals) {
    let cursor = w.tStart;
    for (const s of silent.filter(s => s.tEnd > w.tStart && s.tStart < w.tEnd)) {
      if (s.tStart > cursor) out.push({ tStart: cursor, tEnd: s.tStart });
      cursor = Math.max(cursor, s.tEnd);
    }
    if (w.tEnd > cursor) out.push({ tStart: cursor, tEnd: w.tEnd });
  }
  return out;
}
/**
 * Invented turns (2026-12-24). A 20-min call where nobody spoke (1200 s of confirmed silence, a few join chimes) came back
 * from the provider as 184 fluent invented turns; coverage read 1 because they also "covered" the chimes. Confirmed silence
 * now also proves what cannot have been said:
 * - A turn inside confirmed silence, more than SILENT_TURN_MARGIN_SECONDS from the nearest sound, is excluded. The margin is
 *   for provider timestamp drift; being half of the detector's 10 s minimum (private-recording.mjs), a 10 s pause inside a conversation never excludes a turn.
 *   The recording's own ends need no margin: there is no audio beyond them to drift from.
 * - If most turns of one provider answer are inside silence, that answer is inventing, so its turns resting only on sounds
 *   shorter than BRIEF_SOUND_SECONDS between silences (chimes, clicks) are excluded too. Longer audible stretches keep theirs.
 *   Known limit: a lone real word (< 5 s of sound) amid long silence in such an answer cannot be told from a chime and is
 *   excluded with it; it is counted in the log and the span evidence.
 * - A recording with under MIN_AUDIBLE_SECONDS and under MIN_AUDIBLE_SHARE of audible public time holds no conversation.
 */
export const SILENT_TURN_MARGIN_SECONDS = 5, BRIEF_SOUND_SECONDS = 5, MIN_AUDIBLE_SECONDS = 10, MIN_AUDIBLE_SHARE = 0.05;
const ms = seconds => Math.round(seconds * 1000) / 1000; // span-local + offset sums must compare equal to merged times
const insideSilence = (start, end, silent, durationSeconds) => silent.some(s =>
  start > (s.tStart <= 0 ? -1 : s.tStart + SILENT_TURN_MARGIN_SECONDS) && end < (s.tEnd >= durationSeconds - 0.001 ? Infinity : s.tEnd - SILENT_TURN_MARGIN_SECONDS));
function bridgeBriefSounds(silent, durationSeconds) {
  const out = [];
  for (const s of silent) {
    const last = out.at(-1), from = last ? last.tEnd : 0, tStart = s.tStart - from < BRIEF_SOUND_SECONDS ? from : s.tStart;
    if (last && tStart === from) last.tEnd = s.tEnd; else out.push({ tStart, tEnd: s.tEnd });
  }
  if (out.length && durationSeconds - out.at(-1).tEnd < BRIEF_SOUND_SECONDS) out.at(-1).tEnd = durationSeconds;
  return out;
}
/** Producer: one provider answer's turns (span-local times) without the invented ones; `silence` is the audit evidence, null when nothing changed. */
export function excludeSilentTurns(turns, silentIntervals, { offsetSeconds = 0, mediaDurationSeconds, durationSeconds, log = () => {} }) {
  if (!Array.isArray(turns) || !silentIntervals.length) return { turns, silence: null };
  const indicesIn = silent => turns.flatMap((turn, index) => {
    // Unusable or past-end timings stay visible to QA; the rest are judged at the times QA will clamp them to.
    if (!Number.isFinite(turn?.tStart) || !Number.isFinite(turn?.tEnd) || turn.tStart >= mediaDurationSeconds) return [];
    const start = Math.max(0, turn.tStart), end = Math.min(mediaDurationSeconds, Math.max(start, turn.tEnd));
    return insideSilence(ms(start + offsetSeconds), ms(end + offsetSeconds), silent, durationSeconds) ? [index] : [];
  });
  let excludedIndices = indicesIn(silentIntervals);
  const inSilence = excludedIndices.length;
  if (excludedIndices.length * 2 > turns.length) excludedIndices = indicesIn(bridgeBriefSounds(silentIntervals, durationSeconds));
  if (!excludedIndices.length) return { turns, silence: null };
  const excluded = new Set(excludedIndices), retained = turns.filter((_, index) => !excluded.has(index));
  log(`excluded ${excludedIndices.length}/${turns.length} turn(s) invented over confirmed silence (${excludedIndices.length - inSilence} of them on sounds under ${BRIEF_SOUND_SECONDS}s)`);
  return { turns: retained, silence: { inputCount: turns.length, outputCount: retained.length, excludedIndices, offsetSeconds } };
}
/** Why this recording must not publish (whole-recording times), or null. Shared by producer, validation and admission; no evidence -> null. */
export function silentTranscriptReason({ turns, silentIntervals, durationSeconds, publicIntervals = [{ tStart: 0, tEnd: durationSeconds }] }) {
  if (!silentIntervals.length) return null;
  const seconds = list => list.reduce((sum, w) => sum + w.tEnd - w.tStart, 0), audible = seconds(withoutSilence(publicIntervals, silentIntervals));
  if (audible < MIN_AUDIBLE_SECONDS && audible < seconds(publicIntervals) * MIN_AUDIBLE_SHARE) return `almost no audible sound in the recording (${audible.toFixed(1)}s)`;
  const invented = turns.filter(t => insideSilence(ms(t?.tStart), ms(t?.tEnd), silentIntervals, durationSeconds)).length;
  return invented ? `${invented} transcript turn(s) inside confirmed-silent audio (invented by the provider)` : null;
}
export function refuseSilentTranscript(input) {
  const reason = silentTranscriptReason(input);
  if (reason) throw new Error(`${reason}; publication refused`);
}
