import { test } from "node:test";
import assert from "node:assert/strict";
import { clampAndValidateTurns } from "../../../packages/ai/src/stt/transcript-qa.ts";
import { assertQaGenerationShape, assertQaReport, buildTranscriptQaGeneration, excludeSilentTurns, providerFailureReasons, silentTranscriptReason, transcriptBytesSha256 } from "./transcript-qa-generation.mjs";

const turns = [{ speakerRef: "s", tStart: 0, tEnd: 9, text: "visa guidance" }];
const report = () => clampAndValidateTurns(turns, 10).report;
const args = () => ({ turnsBytes: Buffer.from(JSON.stringify(turns)), durationSec: 10,
  spans: [{ id: "chunk-0-attempt-1", accepted: true, offsetSeconds: 0, report: report() }], merged: report() });

test("producer proof hashes exact committed bytes and detaches mutable audit input", () => {
  const input = args(), proof = buildTranscriptQaGeneration(input);
  assert.equal(proof.version, 1);
  assert.equal(proof.turnsSha256, transcriptBytesSha256(input.turnsBytes));
  assert.notEqual(proof.turnsSha256, transcriptBytesSha256(Buffer.concat([input.turnsBytes, Buffer.from("\n")])));
  input.spans[0].accepted = false;
  input.merged.outputCount = 999;
  assert.equal(proof.spans[0].accepted, true);
  assert.equal(proof.merged.outputCount, 1);
});

test("invalid duration, legacy report and malformed counts refuse", () => {
  for (const durationSec of [0, -1, NaN, Infinity, "10"]) assert.throws(() => buildTranscriptQaGeneration({ ...args(), durationSec }), /QA report/);
  assert.throws(() => assertQaGenerationShape({ merged: report(), spans: [] }), /unbound/);
  for (const patch of [{ inputCount: -1 }, { outputCount: 2 }, { clampedCount: 1 }, { dropped: null }, { totalTurnSec: Infinity }, { overshootSec: 4 }]) {
    assert.throws(() => assertQaReport({ ...report(), ...patch }), /QA report/);
  }
});

test("attempt identities are unique including rejected retries, and retained evidence is required", () => {
  const input = args();
  assert.throws(() => buildTranscriptQaGeneration({ ...input, spans: [] }), /accepted span evidence missing/);
  assert.throws(() => buildTranscriptQaGeneration({ ...input, spans: [{ ...input.spans[0], accepted: false }] }), /accepted span evidence missing/);
  for (const patch of [{ id: "" }, { accepted: "true" }, { offsetSeconds: -1 }, { offsetSeconds: 11 }]) {
    assert.throws(() => buildTranscriptQaGeneration({ ...args(), spans: [{ ...input.spans[0], ...patch }] }), /QA report/);
  }
  assert.throws(() => buildTranscriptQaGeneration({ ...input, spans: [input.spans[0], { ...input.spans[0], accepted: false }] }), /identity/);
  assert.throws(() => buildTranscriptQaGeneration({ ...input, merged: { ...input.merged, inputCount: 2, outputCount: 2 } }), /accepted span count/);
});

test("index/count reconciliation rejects hidden dropped and fabricated clamp evidence", () => {
  const r = report();
  for (const patch of [{ clampedCount: 2, clampedIndices: [0, 0] }, { clampedCount: 1, clampedIndices: [1] },
    { hallucination: { ...r.hallucination, pastEndIndices: [0] } }, { dropped: [{ index: 0, reason: "invalid-timing", suspectedHallucination: true }] },
    { hallucination: { ...r.hallucination, repeatedRuns: [{ text: "visa", startIndex: 0, length: 3 }] } }]) {
    assert.throws(() => assertQaReport({ ...r, ...patch }), /QA report/);
  }
});

test("real repaired/past-end audit reports are retained without builder discarding their signals", () => {
  const inputTurns = [...turns, { speakerRef: "s", tStart: 10, tEnd: 12, text: "invented tail" }];
  const r = clampAndValidateTurns(inputTurns, 10).report;
  const input = args(); input.spans[0].report = r;
  assert.equal(buildTranscriptQaGeneration(input).spans[0].report.hallucination.pastEndIndices.length, 1);
});

test("privacy ledger conserves raw/public counts while keeping provider anomalies visible", () => {
  const input = args();
  input.privacy = { receiptSha256: "a".repeat(64), sanitizedAudioSha256: "b".repeat(64), publicIntervals: [{ tStart: 0, tEnd: 9 }] };
  input.spans[0].providerReport = clampAndValidateTurns([...turns, { speakerRef: "s", tStart: 9, tEnd: 10, text: "protected" }], 10).report;
  input.spans[0].privacy = { receiptSha256: input.privacy.receiptSha256, inputCount: 2, outputCount: 1, excludedIndices: [1], offsetSeconds: 0 };
  assert.equal(buildTranscriptQaGeneration(input).spans[0].providerReport.inputCount, 2);
  for (const patch of [{ inputCount: 3 }, { outputCount: 2 }, { excludedIndices: [0, 0] }, { offsetSeconds: 1 }, { receiptSha256: "c".repeat(64) }]) {
    assert.throws(() => buildTranscriptQaGeneration({ ...input, spans: [{ ...input.spans[0], privacy: { ...input.spans[0].privacy, ...patch } }] }), /privacy exclusion/);
  }
  const bad = structuredClone(input);
  bad.spans[0].providerReport = clampAndValidateTurns([...turns, { speakerRef: "s", tStart: 10, tEnd: 12, text: "past-end" }], 10).report;
  assert.throws(() => buildTranscriptQaGeneration(bad), /privacy exclusion/, "privacy cannot remove a raw dropped/past-end index");
});

test("privacy generation intervals must be finite, ordered and inside audio", () => {
  for (const publicIntervals of [[], [{ tStart: -1, tEnd: 9 }], [{ tStart: 0, tEnd: 11 }], [{ tStart: 0, tEnd: 5 }, { tStart: 4, tEnd: 9 }], [{ tStart: 0, tEnd: NaN }]]) {
    assert.throws(() => buildTranscriptQaGeneration({ ...args(), privacy: { receiptSha256: "a".repeat(64), sanitizedAudioSha256: "b".repeat(64), publicIntervals } }), /privacy/);
  }
});

test("silence evidence is optional, strictly shaped and bound to the recording duration", () => {
  const silence = { version: 1, detector: "ffmpeg-silencedetect", noiseDb: -50, minSeconds: 10, audioSha256: "a".repeat(64), intervals: [{ tStart: 0, tEnd: 4 }] };
  assert.equal(buildTranscriptQaGeneration(args()).silence, undefined);
  assert.deepEqual(buildTranscriptQaGeneration({ ...args(), silence }).silence, silence);
  for (const patch of [{ version: 2 }, { detector: "" }, { noiseDb: "x" }, { minSeconds: 0 }, { audioSha256: "z" }, { intervals: null },
    { intervals: [{ tStart: 4, tEnd: 1 }] }, { intervals: [{ tStart: 0, tEnd: 5 }, { tStart: 4, tEnd: 6 }] }, { intervals: [{ tStart: 0, tEnd: 11 }] }, { extra: true }]) {
    assert.throws(() => buildTranscriptQaGeneration({ ...args(), silence: { ...silence, ...patch } }), /QA report: invalid silence evidence/, JSON.stringify(patch));
  }
  assert.throws(() => buildTranscriptQaGeneration({ ...args(), silence: null }), /invalid silence evidence/);
});

test("silent-turn exclusion evidence must reconcile with provider and public counts and needs silence evidence", () => {
  const raw = [...turns, { speakerRef: "s", tStart: 9.2, tEnd: 9.6, text: "invented" }], full = () => clampAndValidateTurns(raw, 10).report;
  const silence = { version: 1, detector: "d", noiseDb: -50, minSeconds: 10, audioSha256: "a".repeat(64), intervals: [{ tStart: 9, tEnd: 10 }] };
  const good = { inputCount: 2, outputCount: 1, excludedIndices: [1], offsetSeconds: 0 };
  const build = (evidence, { bound = silence, provider = full() } = {}) => { const a = args();
    a.spans[0] = { ...a.spans[0], ...(provider ? { providerReport: provider } : {}), silence: evidence };
    return buildTranscriptQaGeneration({ ...a, ...(bound ? { silence: bound } : {}) }); };
  assert.equal(build(good).spans[0].silence.outputCount, 1);
  assert.throws(() => build(good, { bound: null }), /silent-turn/);
  assert.throws(() => build(good, { provider: null }), /silent-turn/);
  for (const bad of [{ inputCount: 3 }, { outputCount: 2 }, { excludedIndices: [] }, { excludedIndices: [2] }, { excludedIndices: [0, 1] }, { offsetSeconds: 5 }]) {
    assert.throws(() => build({ ...good, ...bad }), /QA report/, JSON.stringify(bad));
  }
});

// 2026-12-24 live failure: 184 invented turns over 1200 s of confirmed silence were accepted. A turn lying inside
// confirmed silence is invented and never reaches turns.json; validation and admission enforce the same rule.
const t = (tStart, tEnd) => ({ tStart, tEnd });
const drop = (turns, silent, o = {}) => excludeSilentTurns(turns, silent, { mediaDurationSeconds: 900, durationSeconds: 900, ...o });
test("silent-turn exclusion: only turns well inside confirmed silence are dropped, with evidence", () => {
  const talk = [t(0, 50), t(55, 98), t(203, 250), t(250, 400), t(400, 900)], silent = [t(100, 200)];
  assert.deepEqual(drop(talk, silent), { turns: talk, silence: null }, "nothing in silence: same turns, no evidence");
  const r = drop([...talk.slice(0, 2), t(120, 130), ...talk.slice(2)], silent);
  assert.deepEqual(r.turns, talk); assert.deepEqual(r.silence, { inputCount: 6, outputCount: 5, excludedIndices: [2], offsetSeconds: 0 });
  // Provider timestamps drift by seconds: a turn near or across the edge of a silence is real speech.
  for (const near of [t(98, 104), t(101, 104), t(104, 110), t(190, 196), t(196, 199), t(95, 205)]) assert.equal(drop([...talk, near], silent).silence, null, JSON.stringify(near));
  assert.equal(drop([...talk, t(300, 304)], [t(297, 307)]).silence, null, "a 10 s pause inside a conversation never drops a turn");
  assert.equal(drop([...talk, t(302, 302)], [t(297, 307)]).silence, null, "not even a point timestamp at its centre");
  // No audio exists beyond the recording's own ends, so silence touching them needs no margin there.
  assert.deepEqual(drop([t(0, 3), t(101, 900)], [t(0, 100)]).silence.excludedIndices, [0]);
  assert.deepEqual(drop([t(0, 800), t(897, 900)], [t(800, 900)]).silence.excludedIndices, [1]);
});
test("silent-turn exclusion: no silence evidence changes nothing; unusable timings stay visible to QA", () => {
  const turns = [t(0, 5), t(NaN, 3), t(950, 960)];
  assert.deepEqual(drop(turns, []), { turns, silence: null });
  assert.deepEqual(drop([t(0, 100), t(100, 200), t(200, 300), ...turns.slice(1)], [t(400, 900)]).silence, null);
  assert.deepEqual(drop(undefined, [t(0, 900)]), { turns: undefined, silence: null });
});
test("silent-turn exclusion: when most turns are invented, turns resting on brief chimes go too, real talk stays", () => {
  const silent = [t(3, 181), t(183, 780)], invented = Array.from({ length: 128 }, (_, i) => t(i * 6, i * 6 + 5.5)), real = [t(781, 840), t(840, 900)];
  assert.deepEqual(drop([...invented, ...real], silent).turns, real);
  assert.deepEqual(drop([t(180, 184), ...real], silent).turns, [t(180, 184), ...real], "a brief real word is kept when the transcript is otherwise sound");
});
test("silent-turn exclusion uses recording time for later spans, and clamped ends", () => {
  assert.deepEqual(drop([t(10, 20), t(200, 290)], [t(900, 1000)], { offsetSeconds: 900, durationSeconds: 1800 }).silence.excludedIndices, [0]);
  assert.deepEqual(drop([t(0, 800), t(895, 2000)], [t(850, 1000)], { durationSeconds: 1800 }).silence.excludedIndices, [1], "judged as QA will clamp it");
});
test("silentTranscriptReason: invented turns and near-silent recordings refuse, ordinary ones do not", () => {
  const reason = (turns, silentIntervals, durationSeconds = 900) => silentTranscriptReason({ turns, silentIntervals, durationSeconds });
  assert.match(reason([t(0, 1206)], [t(2.9, 181.4), t(182.8, 997.7), t(998.1, 1118.5), t(1119, 1206)], 1206), /almost no audible sound/);
  assert.match(reason([t(300, 310)], [t(100, 800)]), /1 transcript turn\(s\) inside confirmed-silent audio/);
  assert.equal(reason([t(0, 100), t(800, 900)], [t(100, 800)]), null);
  assert.equal(reason([t(300, 310)], []), null, "no silence evidence: today's behaviour");
  assert.equal(reason([t(20, 28)], [t(0, 20)], 28), null, "a short recording with a few real seconds is not refused");
});
test("provider repeats excuse only silence-excluded members, mapped through the privacy ledger", () => {
  const say = (n, text) => Array.from({ length: n }, (_, i) => ({ speakerRef: "s", tStart: i, tEnd: i + 1, text }));
  const span = (list, silent, hidden) => ({ providerReport: clampAndValidateTurns(list, 900).report,
    ...(hidden ? { privacy: { excludedIndices: hidden } } : {}), ...(silent ? { silence: { excludedIndices: silent } } : {}) });
  assert.match(providerFailureReasons(span(say(4, "thanks")), "x").join(), /repeated-turn/, "no exclusion: refuses as before");
  assert.deepEqual(providerFailureReasons(span(say(4, "thanks"), [0, 1]), "x"), [], "two left over are not a run");
  assert.match(providerFailureReasons(span(say(5, "thanks"), [0, 1]), "x").join(), /repeated-turn/, "three left over still are");
  // Turn 0 is private, so silence index 0 means provider turn 1: provider turns 0, 2, 3 remain and still refuse.
  assert.match(providerFailureReasons(span(say(4, "thanks"), [0], [0]), "x").join(), /repeated-turn/);
  assert.deepEqual(providerFailureReasons(span(say(4, "thanks"), [0, 1], [0]), "x"), []);
});
