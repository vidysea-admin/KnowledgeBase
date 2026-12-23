import { expect, test } from "vitest";
import { coverageNote, sessionRef, sourceQuotes, spokenAnswer } from "./provenance.js";
test("malformed source evidence never invents a citation", () => {
  expect(sessionRef({ node_id: "n", evidence: { sessionRef: "  " } })).toBeNull();
  const valid = { id: "q", turnId: "t", speakerRef: "spk:1", tStart: 1, tEnd: 2, quote: "source", origin: "speech" };
  expect(sourceQuotes({ node_id: "n", evidence: { sourceQuotes: [null, {}, { ...valid, tStart: -1 }, { ...valid, tEnd: 0 }, { ...valid, turnId: "" }, valid] } })).toEqual([valid]);
});
test("D-191: a trimmed answer read aloud says that sentences were removed", () => {
  const base = { answer: "Fee is 100.", insufficient_coverage: false, web_used: false, auditLog: [] } as unknown as Parameters<typeof spokenAnswer>[0];
  expect(spokenAnswer(base)).toBe("Fee is 100.");
  expect(spokenAnswer({ ...base, removedSentences: 1 })).toBe("Fee is 100. 1 sentence that did not pass the answer check was removed from this answer.");
  expect(spokenAnswer({ ...base, removedSentences: 2 })).toContain("2 sentences that did not pass the answer check were removed");
  expect(spokenAnswer({ ...base, answer: "", removedSentences: 2 })).toBe("");
});
test("a timed-out answer is spoken as a time limit, never as missing knowledge", () => {
  const reason = "This question took too long to answer. Please try again.";
  const timedOut = { answer: "", reason, timedOut: true, insufficient_coverage: true, web_used: false, auditLog: [] } as unknown as Parameters<typeof spokenAnswer>[0];
  expect(coverageNote(timedOut)).toBe(reason);
  expect(spokenAnswer(timedOut)).toBe(reason);
});
