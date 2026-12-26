import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildRouting } from "./production.js";
import { createOutputVerifier, OUTPUT_GENERATION_CHAIN, OUTPUT_VERIFIER_CHAIN } from "./integrations/answers.js";
import { complete } from "@lkb/ai";

test("Ollama Cloud refusing every call (HTTP 403, payment due) is answered by Gemini Flash, then Flash-Lite", async t => {
  const saved = { fetch: globalThis.fetch, ollama: process.env.OLLAMA_API_KEY, gemini: process.env.GEMINI_API_KEY };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    for (const [key, value] of [["OLLAMA_API_KEY", saved.ollama], ["GEMINI_API_KEY", saved.gemini]] as const)
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  process.env.OLLAMA_API_KEY = "fixture-ollama"; process.env.GEMINI_API_KEY = "fixture-gemini";
  const { chains, providers } = buildRouting();
  let flashDown = false, ollamaStatus = 403;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input)); hosts.push(url.hostname);
    if (url.hostname === "ollama.com") return Response.json({ error: "your subscription payment is past due" }, { status: ollamaStatus });
    if (flashDown && !url.pathname.includes("flash-lite")) return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    return Response.json({ candidates: [{ content: { parts: [{ text: "answered" }] } }] });
  }) as typeof fetch;
  const ask = async (kind: string) => {
    const ledger: string[] = [];
    const result = await complete(kind, { kind, messages: [{ role: "user", content: "public" }] },
      { chains, providers, tenantId: "t", write: async row => { ledger.push(`${row.provider}:${row.status}`); } });
    return { result, ledger };
  };
  for (const kind of ["summarize", "claims", "ask"]) {
    const { result, ledger } = await ask(kind);
    assert.equal(result.text, "answered"); assert.equal(result.provider, "gemini-flash");
    assert.deepEqual(ledger, ["ollama-cloud:failed", "ollama-cloud-verifier:failed", "gemini-flash:done"]);
  }
  assert.equal((await ask("note-judge")).result.provider, "gemini-flash-lite", "in an outage the judge is not the model that wrote the note");
  flashDown = true;
  assert.equal((await ask("summarize")).result.provider, "gemini-flash-lite");
  flashDown = false; ollamaStatus = 429; hosts.length = 0;
  const started = Date.now();
  assert.equal((await ask("ask")).result.provider, "gemini-flash");
  assert.ok(Date.now() - started < 10_000, "a rate-limited Ollama must hand over inside the 20 s Ask limit, not after ~92 s of retries");
  assert.deepEqual(hosts, [...Array(4).fill("ollama.com"), "generativelanguage.googleapis.com"], "one retry per Ollama model, then Gemini");
  assert.ok(hosts.every(host => host === "ollama.com" || host === "generativelanguage.googleapis.com"));
});

test("production text routes bind distinct Cloud generators and verifiers without an embedding route", () => {
  const routing = buildRouting();
  assert.equal(routing.chains.embedding, undefined);
  for (const kind of ["ask", "answer", "claims", "summarize", "tree-summary", "topics", "decisions"]) {
    assert.deepEqual(routing.chains[kind], ["ollama-cloud", "ollama-cloud-verifier", "gemini-flash", "gemini-flash-lite"]);
  }
  for (const kind of ["evaluator", "note-judge"]) {
    assert.deepEqual(routing.chains[kind], ["ollama-cloud-verifier", "ollama-cloud", "gemini-flash-lite", "gemini-flash"]);
  }
  assert.equal(routing.providers["ollama-cloud"]!.name, "ollama-cloud");
  assert.equal(routing.providers["ollama-cloud-verifier"]!.name, "ollama-cloud-verifier");
  assert.notEqual(routing.providers.ollama, routing.providers["ollama-cloud"]);
  assert.equal(routing.providers["ollama-cloud"]!.embed, undefined);
  assert.deepEqual(routing.chains["output-verifier"], OUTPUT_VERIFIER_CHAIN);
  assert.deepEqual(routing.chains["output-generation"], OUTPUT_GENERATION_CHAIN);
  assert.equal(OUTPUT_GENERATION_CHAIN.some(name => OUTPUT_VERIFIER_CHAIN.includes(name)), false, "no provider may both write and check an output");
  for (const [kind, chain] of Object.entries(routing.chains)) for (const name of chain)
    assert.ok(routing.providers[name], `${kind} lists ${name}, which is not registered: route() would throw before trying any provider`);
  assert.deepEqual(routing.chains.transcribe, ["gemini"]);
});

test("D-207: /route step B has its own chain on gemini-3.5-flash-lite with minimal thinking; the cloud text chains are unchanged", async () => {
  const routing = buildRouting();
  assert.deepEqual(routing.chains.route, ["gemini-flash-lite"]);
  const lite = routing.providers["gemini-flash-lite"]!;
  assert.equal(lite.name, "gemini-flash-lite");
  assert.notEqual(lite, routing.providers.gemini, "the default gemini (transcribe) provider is a separate, unchanged instance");
  assert.equal(routing.chains.ask![0], "ollama-cloud");
  const source = readFileSync(new URL("./production.ts", import.meta.url), "utf8");
  assert.match(source, /"gemini-flash-lite": new GeminiProvider\(realTransport, \{[^}]*model: "gemini-3\.5-flash-lite"[^}]*thinkingLevel: "minimal"/);
  assert.match(source, /createRouteDeps\(\{.*routeComplete\("route"/, "the live /route step B calls the route chain, not ask");
});

test("output verification cannot fall back to generation, even with an unsafe configured verifier chain", async () => {
  let generationCalls = 0;
  let verifierCalls = 0;
  const tenants: string[] = [];
  const verify = createOutputVerifier({
    chains: { "output-verifier": ["generator"] },
    providers: {
      generator: { name: "generator", listModels: async () => [], complete: async () => {
        generationCalls++; throw new Error("generator must not adjudicate its own output");
      } },
      "ollama-cloud-verifier": { name: "ollama-cloud-verifier", listModels: async () => [], complete: async () => {
        verifierCalls++; throw new Error("verifier unavailable");
      } },
      "gemini-flash-lite": { name: "gemini-flash-lite", listModels: async () => [], complete: async () => {
        throw new Error("fallback verifier unavailable");
      } },
    },
    jobWrite: async entry => { tenants.push(entry.tenantId); },
  });
  await assert.rejects(() => verify("tenant-a", { kind: "answer", messages: [] }), /all providers failed/);
  assert.equal(generationCalls, 0);
  assert.equal(verifierCalls, 1);
  assert.deepEqual(tenants, ["tenant-a", "tenant-a"], "one ledger row per verifier tried");
  await assert.rejects(async () => verify("", { kind: "answer", messages: [] }));
  assert.equal(verifierCalls, 1, "invalid tenant is refused before provider calls");
});

test("Compose requires an explicit database and does not bake provider secrets into web builds", () => {
  const source = readFileSync(new URL("../../../../docker-compose.yml", import.meta.url), "utf8");
  const api = source.slice(source.indexOf("  api:"), source.indexOf("  web:"));
  assert.match(api, /MONGODB_DB: \$\{MONGODB_DB:\?/);
  assert.doesNotMatch(api, /MONGODB_DB:\s+lkb\b/);
  assert.match(api, /OLLAMA_API_KEY: \$\{OLLAMA_API_KEY:\?/);
  const webStart = source.indexOf("  web:");
  const web = source.slice(webStart, source.indexOf("\n  bot:", webStart));
  assert.ok(web.length > 0 && !web.includes("  bot:"), "web service slice is bounded");
  assert.doesNotMatch(web, /OLLAMA_API_KEY|GEMINI_API_KEY/);
});
