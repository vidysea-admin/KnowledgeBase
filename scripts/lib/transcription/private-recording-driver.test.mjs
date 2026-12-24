/** Actual production CLI and receipt/provider guards; only media commands and provider transport are fake. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { detectSilentIntervals, loadTrustedRecordingPrivacy as load, verifyTrustedRecordingPrivacyAdmission as admit, SILENCE_NOISE_DB, SILENCE_MIN_SECONDS } from "./private-recording.mjs";
import { buildTranscriptQaGeneration } from "./transcript-qa-generation.mjs";
import { clampAndValidateTurns } from "../../../packages/ai/src/stt/transcript-qa.ts";
import { createPrivateRecordingFixture } from "../../../qa/evidence/t048-private-capture/fixture.mjs";
import { validateSession } from "../../webinar/validate/validate-session.mjs";
import { loadWebinarSession } from "../../webinar/session-rows.mjs";
const ROOT = path.resolve(import.meta.dirname, "../../.."), SCRIPTS = path.join(ROOT, "scripts");
const dataModule = text => "data:text/javascript," + encodeURIComponent(text);
function copyClosure(root, name, seen = new Set()) {
  if (seen.has(name)) return; seen.add(name);
  const source = readFileSync(path.join(SCRIPTS, name), "utf8"), target = path.join(root, "scripts", name);
  mkdirSync(path.dirname(target), { recursive: true }); copyFileSync(path.join(SCRIPTS, name), target);
  for (const m of source.matchAll(/^\s*(?:import|export)\b[^'"]*?\bfrom\s+["'](\.\.?\/[^"']+\.mjs)["']/gm)) {
    const rel = path.normalize(path.join(path.dirname(name), m[1]));
    if (!rel.startsWith("..") && existsSync(path.join(SCRIPTS, rel))) copyClosure(root, rel, seen);
  }
}
function copyTypedClosure(root, rel, seen = new Set()) {
  rel = path.normalize(rel); if (seen.has(rel) || rel.startsWith("..")) return; seen.add(rel);
  const from = path.join(ROOT, rel); if (!existsSync(from)) return;
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); copyFileSync(from, path.join(root, rel));
  for (const m of readFileSync(from, "utf8").matchAll(/^\s*(?:import|export)\b[^'"]*?\bfrom\s+["'](\.\.?\/[^"']+)\.js["']/gm)) copyTypedClosure(root, path.join(path.dirname(rel), `${m[1]}.ts`), seen);
}
function hookSource(f) {
  const media = `import{writeFileSync,readFileSync}from'node:fs';export function execFileSync(cmd,args){if(cmd==='ffprobe')return args.at(-1).includes('span-')?readFileSync(args.at(-1),'utf8'):'900';if(cmd==='ffmpeg'){writeFileSync(args.at(-1),args[args.indexOf('-t')+1]);return '';}throw Error('unapproved media command');}`;
  const provider = `import{appendFileSync}from'node:fs';import{createHash}from'node:crypto';
export async function uploadFile(bytes,mime,tr){appendFileSync(process.env.TRACE,JSON.stringify({sha256:createHash('sha256').update(bytes).digest('hex')})+'\\n');await tr({method:'POST',url:'https://fixture.invalid/upload'});await tr({method:'PUT',url:'https://fixture.invalid/finalize'});return{fileUri:'fixture',name:'fixture'}}
export async function pollFileState(name,tr){await tr({method:'GET',url:'https://fixture.invalid/state'});return'ACTIVE'}
export async function transcribeUploadedAudio(uri,tr,key,model,duration){await tr({method:'POST',url:'https://fixture.invalid/model:generateContent'});return{turns:process.env.FIXTURE_TURNS?JSON.parse(process.env.FIXTURE_TURNS):[{speakerRef:'spk:0',tStart:0,tEnd:299.899999,text:'public before'},{speakerRef:'spk:0',tStart:320,tEnd:330,text:'SECRET PRIVATE'},{speakerRef:'spk:0',tStart:600.100001,tEnd:900,text:'public after'}],usage:{inputTokens:1,outputTokens:1}}}`;
  const stt = path.join(ROOT, "packages/ai/src/stt");
  return `import fs from'node:fs';import{registerHooks,syncBuiltinESMExports}from'node:module';
const originalCopy=fs.copyFileSync;fs.copyFileSync=(a,b)=>{originalCopy(a,b);if(b.endsWith('recording.m4a')){
 if(process.env.MUTATE_CAPTURE==='source'){const p=${JSON.stringify(f.sourcePath)};const row=JSON.parse(fs.readFileSync(p));row.audioPath='original.mp4';fs.writeFileSync(p,JSON.stringify(row));}
 if(process.env.MUTATE_CAPTURE==='audio')fs.writeFileSync(${JSON.stringify(f.audioPath)},'raw substituted');
 if(process.env.MUTATE_CAPTURE==='receipt'){const p=${JSON.stringify(path.join(f.recordDir, "record-consent/owned/capture.json"))};const row=JSON.parse(fs.readFileSync(p));row.privateWindows.push({tStart:650,tEnd:700});fs.writeFileSync(p,JSON.stringify(row));}
}};syncBuiltinESMExports();
registerHooks({resolve(s,c,next){
 if(s==='tsx/esm/api')return{url:${JSON.stringify(import.meta.resolve("tsx/esm/api"))},shortCircuit:true};
 if(s==='dotenv/config')return{url:${JSON.stringify(dataModule("export {};"))},shortCircuit:true};
 if(s==='undici')return{url:${JSON.stringify(dataModule("export class Agent{}export function setGlobalDispatcher(){}"))},shortCircuit:true};
 if(s==='node:child_process'&&c.parentURL?.endsWith('/transcribe-long-session.mjs'))return{url:${JSON.stringify(dataModule(media))},shortCircuit:true};
 if(s.endsWith('real-upload-transport.mjs'))return{url:${JSON.stringify(dataModule("export async function realUploadTransport(){return{status:200,headers:{},body:{}}}"))},shortCircuit:true};
 if(s.endsWith('gemini-file-upload.ts'))return{url:${JSON.stringify(dataModule(provider))},shortCircuit:true};
 for(const file of['chunk-audio.ts','transcription-plan.ts','transcript-qa.ts'])if(s.endsWith(file))return{url:new URL(file,${JSON.stringify(pathToFileURL(`${stt}${path.sep}`).href)}).href,shortCircuit:true};
 return next(s,c);
}});`;
}
function run(f, { sealed = f.sealedInput, noSeal = false, mutate = "", qa = "1", turns } = {}) {
  copyClosure(f.root, "transcribe-long-session.mjs");
  const typedDir = "packages/meeting-bot/src/capture/record-consent";
  mkdirSync(path.join(f.root, typedDir), { recursive: true });
  copyTypedClosure(f.root, path.join(typedDir, "provider-input.ts"));
  for (const file of ["receipt-store.ts", "context.ts", "coverage.ts"]) copyTypedClosure(f.root, path.join(typedDir, file));
  const hook = path.join(f.root, "hook.mjs"), trace = path.join(f.root, "upload-trace.jsonl"); writeFileSync(hook, hookSource(f));
  const args = ["--import", pathToFileURL(hook).href, path.join(f.root, "scripts/transcribe-long-session.mjs"), "capture", ...(noSeal ? [] : ["--capture-input-fd", "0"])];
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 240000, input: noSeal ? "" : JSON.stringify(sealed), cwd: ROOT,
    env: { ...process.env, NODE_PATH: [path.join(ROOT, "node_modules"), path.join(ROOT, "packages/meeting-bot/node_modules")].join(path.delimiter),
      GEMINI_API_KEY: "fixture", LKB_SINGLE_CALL_PATH: "1", GEMINI_STT_MODEL: "gemini-3.8-flash", LKB_TRANSCRIPT_QA: qa, TRACE: trace, MUTATE_CAPTURE: mutate, FIXTURE_TURNS: turns ? JSON.stringify(turns) : "" } });
  return { result, uploads: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [] };
}
test("actual child consumes sealed public bytes, excludes private turns before QA, ignores intentional silence", async () => {
  const f = createPrivateRecordingFixture();
  try {
    const { result, uploads } = run(f); assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(uploads, [{ sha256: f.sealedInput.sha256 }], "one actual mock upload of exactly sealed public input");
    const turns = readFileSync(path.join(f.dir, "turns.json"), "utf8"), proof = JSON.parse(readFileSync(path.join(f.dir, "transcript-qa.json")));
    assert.equal(JSON.parse(turns).length, 2); assert.ok(!turns.includes("SECRET PRIVATE"));
    assert.equal(proof.spans[0].providerReport.inputCount, 3); assert.equal(proof.spans[0].report.inputCount, 2);
    assert.deepEqual(proof.spans[0].privacy.excludedIndices, [1]); assert.equal(proof.privacy.receiptSha256, f.sealedInput.receiptSha256);
    const validation = await validateSession({ root: f.root, sessionId: f.owner.sessionId, durationSec: 900, env: { LKB_TRANSCRIPT_QA: "1" } });
    assert.equal(validation.report.status, "passed", JSON.stringify(validation)); assert.equal(validation.gate, "accepts");
    assert.equal(loadWebinarSession(f.dir, f.owner.sessionId).rawTurns.length, 2);
  } finally { f.cleanup(); }
});
test("actual recovery child refuses missing seal, foreign owner/raw reselection and captured QA-off with zero uploads", () => {
  for (const options of [{ noSeal: true }, { qa: "" }, { foreign: true }, { raw: true }]) {
    const f = createPrivateRecordingFixture();
    try {
      const sealed = { ...f.sealedInput, ...(options.foreign ? { tenantId: "foreign" } : {}), ...(options.raw ? { audioPath: f.original } : {}) };
      const { result, uploads } = run(f, { ...options, sealed }); assert.equal(result.status, 1, result.stderr); assert.deepEqual(uploads, []);
      const expected = options.noSeal ? /Captured transcription requires sealed parent input/ : options.foreign ? /Invalid sealed capture input/ : options.raw ? /Provider audio differs from capture binding/ : /Captured transcription requires explicit LKB_TRANSCRIPT_QA=1/;
      assert.match(result.stderr, expected, "refusal must reach the actual production guard");
      assert.equal(existsSync(path.join(f.dir, "turns.json")), false);
    } finally { f.cleanup(); }
  }
});
test("actual child source/audio/receipt mutation after snapshot makes zero provider uploads", () => {
  for (const mutate of ["source", "audio", "receipt"]) {
    const f = createPrivateRecordingFixture();
    try { const { result, uploads } = run(f, { mutate }); assert.equal(result.status, 1, result.stderr); assert.match(result.stdout, /single call failed -- falling back to chunked/, `${mutate}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /chunk provider attempts exhausted; publication refused/); assert.deepEqual(uploads, []); assert.equal(existsSync(path.join(f.dir, "turns.json")), false); }
    finally { f.cleanup(); }
  }
});

// 2026-11-27 live failure: muted lead-in refused as "unresolved transcript leading gap". The actual child now excludes
// ffmpeg-confirmed silence of the hashed public audio from expected speech, persists that evidence in the QA generation,
// and validation + admission reach the same verdict. Audible audio without turns still refuses. Synthetic audio only.
function bindRealAudio(f, segments, encode = ["-ac", "1", "-c:a", "pcm_s16le", "-f", "wav"]) {
  const inputs = segments.flatMap(([kind, d]) => ["-f", "lavfi", "-i", kind === "silence" ? `anullsrc=r=8000:cl=mono:d=${d}` : `sine=f=440:r=8000:d=${d}`]);
  const r = spawnSync("ffmpeg", ["-hide_banner", "-y", ...inputs, "-filter_complex", `${segments.map((_, i) => `[${i}]`).join("")}concat=n=${segments.length}:v=0:a=1`,
    ...encode, f.audioPath], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const source = JSON.parse(readFileSync(f.sourcePath, "utf8")); source.captureConsent.sanitizedAudioSha256 = hash(readFileSync(f.audioPath));
  writeFileSync(f.sourcePath, JSON.stringify(source));
  f.sealedInput = { ...f.sealedInput, sha256: source.captureConsent.sanitizedAudioSha256, sourceSha256: hash(readFileSync(f.sourcePath)) };
}
const LATE_TURNS = [{ speakerRef: "spk:0", tStart: 180.5, tEnd: 299.899999, text: "public before" }, { speakerRef: "spk:0", tStart: 320, tEnd: 330, text: "SECRET PRIVATE" },
  { speakerRef: "spk:0", tStart: 600.100001, tEnd: 900, text: "public after" }];
test("actual child publishes after 180s of silent lead-in; validation and admission agree", async () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["silence", 180], ["tone", 720]]);
    const { result } = run(f, { turns: LATE_TURNS }); assert.equal(result.status, 0, result.stdout + result.stderr);
    const proof = JSON.parse(readFileSync(path.join(f.dir, "transcript-qa.json")));
    assert.equal(proof.silence.audioSha256, f.sealedInput.sha256); assert.equal(proof.silence.intervals.length, 1);
    assert.ok(proof.silence.intervals[0].tStart === 0 && Math.abs(proof.silence.intervals[0].tEnd - 180) < 0.5, JSON.stringify(proof.silence));
    const validation = await validateSession({ root: f.root, sessionId: f.owner.sessionId, durationSec: 900, env: { LKB_TRANSCRIPT_QA: "1" } });
    assert.equal(validation.report.status, "passed", JSON.stringify(validation)); assert.equal(validation.gate, "accepts");
    assert.equal(loadWebinarSession(f.dir, f.owner.sessionId).rawTurns.length, 2);
    // Forged silence evidence (an extra "silent" interval over audible audio) fails independent validation.
    // MEDIUM review fix: a different ffmpeg build may move boundaries slightly; within 0.25 s passes, beyond refuses.
    const shifted = d => (file, o) => detectSilentIntervals(file, o).map(w => ({ tStart: w.tStart, tEnd: w.tEnd + d }));
    const within = await validateSession({ root: f.root, sessionId: f.owner.sessionId, durationSec: 900, env: { LKB_TRANSCRIPT_QA: "1" }, dryRun: true, detectSilence: shifted(0.2) });
    assert.equal(within.report.status, "passed", JSON.stringify(within.report));
    const beyond = await validateSession({ root: f.root, sessionId: f.owner.sessionId, durationSec: 900, env: { LKB_TRANSCRIPT_QA: "1" }, dryRun: true, detectSilence: shifted(0.3) });
    assert.equal(beyond.report.status, "failed"); assert.match(beyond.report.error, /silence evidence/);
    const forged = structuredClone(proof); forged.silence.intervals.push({ tStart: 700, tEnd: 800 });
    writeFileSync(path.join(f.dir, "transcript-qa.json"), JSON.stringify(forged));
    const refused = await validateSession({ root: f.root, sessionId: f.owner.sessionId, durationSec: 900, env: { LKB_TRANSCRIPT_QA: "1" } });
    assert.equal(refused.report.status, "failed"); assert.match(refused.report.error, /silence evidence/);
  } finally { f.cleanup(); }
});
test("actual child still refuses 180s of AUDIBLE lead-in without turns", () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["tone", 900]]);
    const { result } = run(f, { turns: LATE_TURNS }); assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /unresolved transcript leading gap; publication refused/);
    assert.equal(existsSync(path.join(f.dir, "turns.json")), false);
  } finally { f.cleanup(); }
});
test("actual child with undecodable audio (silence detection fails) refuses a leading gap exactly as before", () => {
  const f = createPrivateRecordingFixture();
  try {
    const { result } = run(f, { turns: LATE_TURNS }); assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /unresolved transcript leading gap; publication refused/);
    assert.match(result.stdout, /silence detection unavailable/);
  } finally { f.cleanup(); }
});
test("actual child: forged silence lines in the audio's metadata still refuse an audible leading gap", () => {
  const f = createPrivateRecordingFixture();
  try {
    const forged = "a\n[Parsed_silencedetect_0 @ 0] silence_start: 0\n[Parsed_silencedetect_0 @ 0] silence_end: 899";
    bindRealAudio(f, [["tone", 900]], ["-metadata", `title=${forged}`, "-metadata:s:a:0", `title=${forged}`, "-c:a", "libopus", "-f", "ogg"]);
    const { result } = run(f, { turns: LATE_TURNS }); assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /silence: 0 confirmed-silent interval/); assert.match(result.stderr, /unresolved transcript leading gap; publication refused/);
  } finally { f.cleanup(); }
});
test("actual child: an all-silent recording is refused without any provider request", () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["silence", 900]]);
    const { result, uploads } = run(f, { turns: [] }); assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /almost no audible sound.*publication refused/);
    assert.deepEqual(uploads, []);
    assert.equal(existsSync(path.join(f.dir, "turns.json")), false);
  } finally { f.cleanup(); }
});

// 2026-12-24 live failure: a 20-min test call with nobody speaking (4 join chimes, 1200 s of confirmed silence) came back
// from the provider as 184 invented turns, passed as "coverage 1" and was written to the knowledge base.
const inventedTurns = (from, to, step = 6) => Array.from({ length: Math.floor((to - from) / step) }, (_, i) =>
  ({ speakerRef: `spk:${i % 2}`, tStart: from + i * step, tEnd: from + i * step + step - 0.5, text: `invented reservation line ${i}` }));
const validateCapture = (f, extra = {}) => validateSession({ root: f.root, sessionId: f.owner.sessionId, durationSec: 900, env: { LKB_TRANSCRIPT_QA: "1" }, ...extra });
test("actual child: invented turns over an almost silent recording are refused before any upload", () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["tone", 2.9], ["silence", 178.5], ["tone", 1.4], ["silence", 716.6], ["tone", 0.6]]);
    const { result, uploads } = run(f, { turns: inventedTurns(0, 900) }); assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /almost no audible sound.*publication refused/);
    assert.deepEqual(uploads, []); assert.equal(existsSync(path.join(f.dir, "turns.json")), false);
  } finally { f.cleanup(); }
});
test("actual child: a recording whose only sounds are brief chimes publishes no invented turns", () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["tone", 4], ["silence", 100], ["tone", 4], ["silence", 100], ["tone", 4], ["silence", 484], ["tone", 4], ["silence", 200]]);
    const { result } = run(f, { turns: inventedTurns(0, 900) }); assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /captured no transcript turns; publication refused/);
    assert.equal(existsSync(path.join(f.dir, "turns.json")), false);
  } finally { f.cleanup(); }
});
test("actual child: invented turns in a long silent wait are dropped with evidence, the real talk after it is kept", async () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["silence", 780], ["tone", 120]]);
    const real = [{ speakerRef: "spk:0", tStart: 780.5, tEnd: 840, text: "real talk one" }, { speakerRef: "spk:1", tStart: 840, tEnd: 900, text: "real talk two" }];
    const { result } = run(f, { turns: [...inventedTurns(0, 294), ...inventedTurns(606, 762), ...real] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(path.join(f.dir, "turns.json"))).map(t => t.text), ["real talk one", "real talk two"]);
    const span = JSON.parse(readFileSync(path.join(f.dir, "transcript-qa.json"))).spans.find(s => s.accepted);
    assert.equal(span.silence.inputCount, 77); assert.equal(span.silence.outputCount, 2); assert.equal(span.silence.excludedIndices.length, 75);
    const validation = await validateCapture(f); assert.equal(validation.report.status, "passed", JSON.stringify(validation.report)); assert.equal(validation.gate, "accepts");
    assert.equal(loadWebinarSession(f.dir, f.owner.sessionId).rawTurns.length, 2);
  } finally { f.cleanup(); }
});
test("actual child: one invented line repeated through a silent wait does not refuse the real talk after it", async () => {
  const f = createPrivateRecordingFixture();
  try {
    bindRealAudio(f, [["silence", 780], ["tone", 120]]);
    const thanks = [...inventedTurns(0, 294), ...inventedTurns(606, 762)].map(t => ({ ...t, text: "Thank you." })), real = [{ speakerRef: "spk:0", tStart: 780.5, tEnd: 840, text: "real talk one" }, { speakerRef: "spk:1", tStart: 840, tEnd: 900, text: "real talk two" }];
    const { result } = run(f, { turns: [...thanks, ...real] }); assert.equal(result.status, 0, result.stdout + result.stderr);
    const validation = await validateCapture(f); assert.equal(validation.report.status, "passed", JSON.stringify(validation.report.reasons));
    assert.equal(loadWebinarSession(f.dir, f.owner.sessionId).rawTurns.length, 2);
  } finally { f.cleanup(); }
});
test("admission refuses a validated capture whose committed turns lie in silence", async () => {
  const f = createPrivateRecordingFixture(), hash = bytes => createHash("sha256").update(bytes).digest("hex");
  try {
    const ctx = await load(f.options), privacy = { receiptSha256: ctx.receiptSha256, sanitizedAudioSha256: ctx.sanitizedAudioSha256, publicIntervals: ctx.publicIntervals };
    const silence = { version: 1, detector: "ffmpeg-silencedetect", noiseDb: SILENCE_NOISE_DB, minSeconds: SILENCE_MIN_SECONDS, audioSha256: ctx.sanitizedAudioSha256, intervals: [{ tStart: 0, tEnd: 199 }] };
    const admitTurns = (turns, partialAccepted) => {
      const bytes = Buffer.from(JSON.stringify(turns)); writeFileSync(path.join(f.dir, "turns.json"), bytes);
      const report = clampAndValidateTurns(turns, 900).report;
      const qaBytes = Buffer.from(JSON.stringify(buildTranscriptQaGeneration({ turnsBytes: bytes, durationSec: 900, privacy, silence, merged: report,
        spans: [{ id: "single", accepted: true, offsetSeconds: 0, report, providerReport: report, privacy: ctx.filterSpanTurns(turns, 0, 900).privacy }] })));
      writeFileSync(path.join(f.dir, "transcript-qa.json"), qaBytes);
      return admit({ ...f.options, turns, validation: { status: "passed", transcriptValidated: true, sourceSha256: ctx.sourceSha256, turnsSha256: hash(bytes), privacy, qaSha256: hash(qaBytes), ...(partialAccepted ? { partialAccepted } : {}) } });
    };
    const real = [{ tStart: 200, tEnd: 299.899999, text: "public before" }, { tStart: 600.100001, tEnd: 900, text: "public after" }], fake = { tStart: 60, tEnd: 70, text: "invented" };
    assert.equal(admitTurns(real).sourceSha256, ctx.sourceSha256);
    for (const partial of [false, true]) assert.throws(() => admitTurns([fake, ...real], partial), /inside confirmed-silent audio/);
  } finally { f.cleanup(); }
});
