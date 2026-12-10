// The LLM client's failover rules, against stand-in Gemini and NVIDIA servers whose behaviour
// is set per model name: answer, answer slowly, rate-limit (429), fail (503), reject the key.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

type Behaviour = "ok" | "slow" | "429" | "503" | "401" | "flaky";
const calls: string[] = [];
const flakyCount = new Map<string, number>();

function behave(model: string, res: http.ServerResponse, answer: () => string) {
  calls.push(model);
  const kind = (model.split("-")[0] ?? "ok") as Behaviour;
  if (kind === "flaky") {
    const n = (flakyCount.get(model) ?? 0) + 1;
    flakyCount.set(model, n);
    if (n === 1) return void res.writeHead(503).end("{}");
    return void res.end(answer());
  }
  if (kind === "429") return void res.writeHead(429).end("{}");
  if (kind === "503") return void res.writeHead(503).end("{}");
  if (kind === "401") return void res.writeHead(401).end("{}");
  if (kind === "slow") {
    const timer = setTimeout(() => res.end(answer()), 3000);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  res.end(answer());
}

async function serve(handler: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, r));
  return server;
}
const readBody = (req: http.IncomingMessage) =>
  new Promise<string>((r) => {
    let b = "";
    req.on("data", (d: Buffer) => (b += d.toString()));
    req.on("end", () => r(b));
  });

const lastNvidiaBody: { value: unknown } = { value: null };
const gemini = await serve((req, res) => {
  void readBody(req).then(() => {
    const model = decodeURIComponent(/models\/([^:]+):/.exec(req.url ?? "")?.[1] ?? "");
    behave(model, res, () =>
      JSON.stringify({ candidates: [{ content: { parts: [{ text: `from ${model}` }] } }] }),
    );
  });
});
const nvidia = await serve((req, res) => {
  void readBody(req).then((body) => {
    const parsed = JSON.parse(body) as { model: string };
    lastNvidiaBody.value = parsed;
    behave(parsed.model, res, () =>
      JSON.stringify({
        choices: [{ message: { content: `<think>private reasoning</think>from ${parsed.model}` } }],
      }),
    );
  });
});
const port = (s: http.Server) => (s.address() as AddressInfo).port;

Object.assign(process.env, {
  JWT_SECRET: "test-secret-test-secret-test-secret-1234",
  GEMINI_API_KEY: "g",
  GEMINI_BASE_URL: `http://127.0.0.1:${port(gemini)}`,
  NVIDIA_API_KEY: "n",
  NVIDIA_BASE_URL: `http://127.0.0.1:${port(nvidia)}/v1`,
  LLM_HEDGE_MS: "300",
  LLM_TIMEOUT_MS: "2000",
});
const { config } = await import("../src/config.js");
const { generate, LlmConfigError } = await import("../src/chat/llm.js");

after(() => {
  gemini.close();
  nvidia.close();
});

/** Runs generate() with the given model lists and reports the answer, time and calls made. */
async function run(geminiModels: string[], nvidiaModels: string[]) {
  Object.assign(config, { llmModels: geminiModels, nvidiaModels });
  calls.length = 0;
  flakyCount.clear();
  const started = Date.now();
  const result = await generate({ system: "s", turns: [{ role: "user", text: "q" }] });
  return { ...result, ms: Date.now() - started, calls: [...calls] };
}

test("a working Gemini answers; NVIDIA is not called", async () => {
  const r = await run(["ok-gemini"], ["ok-nvidia"]);
  assert.equal(r.model, "ok-gemini");
  assert.deepEqual(r.calls, ["ok-gemini"]);
});

test("rate-limited Gemini (429) moves to the backup at once, without waiting", async () => {
  const r = await run(["429-gemini"], ["ok-nvidia"]);
  assert.equal(r.model, "ok-nvidia");
  assert.equal(r.text, "from ok-nvidia", "the <think> block of reasoning models is removed");
  assert.ok(r.ms < 250, `took ${r.ms}ms`);
});

test("a slow Gemini is hedged: NVIDIA is asked after LLM_HEDGE_MS and the first answer wins", async () => {
  const r = await run(["slow-gemini"], ["ok-nvidia"]);
  assert.equal(r.model, "ok-nvidia");
  assert.ok(r.ms >= 300 && r.ms < 1000, `took ${r.ms}ms (the slow model needs 3000ms)`);
});

test("a hanging Gemini model is hedged with the next Gemini model, not waited out", async () => {
  const r = await run(["slow-gemini", "ok-gemini"], []);
  assert.equal(r.model, "ok-gemini");
  assert.ok(
    r.ms >= 300 && r.ms < 1000,
    `took ${r.ms}ms (the timeout is 2000ms, the slow model needs 3000ms)`,
  );
  assert.deepEqual(r.calls, ["slow-gemini", "ok-gemini"], "each model is called once");
});

test("models are hedged one after another: a third model starts only after the second is also slow", async () => {
  const r = await run(["slow-a", "slow-b", "ok-gemini"], []);
  assert.equal(r.model, "ok-gemini");
  assert.ok(r.ms >= 600 && r.ms < 1300, `took ${r.ms}ms`);
});

test("a longer limit can be given per call (the overview), and hedging can be delayed", async () => {
  Object.assign(config, { llmModels: ["slow-gemini", "ok-gemini"], nvidiaModels: [] });
  calls.length = 0;
  const started = Date.now();
  const r = await generate({
    system: "s",
    turns: [{ role: "user", text: "q" }],
    timeoutMs: 5000,
    hedgeMs: 4000,
  });
  assert.equal(r.model, "slow-gemini", "the slow model is allowed to finish");
  assert.ok(Date.now() - started >= 3000);
  assert.deepEqual(calls, ["slow-gemini"]);
});

test("a rejected Gemini key falls back to NVIDIA; if every key is rejected, it's a configuration error", async () => {
  assert.equal((await run(["401-gemini"], ["ok-nvidia"])).model, "ok-nvidia");
  await assert.rejects(run(["401-gemini"], ["401-nvidia"]), LlmConfigError);
});

test("a brief overload on the only provider is retried once after a short wait", async () => {
  const r = await run(["flaky-gemini"], []);
  assert.equal(r.model, "flaky-gemini");
  assert.deepEqual(r.calls, ["flaky-gemini", "flaky-gemini"]);
});

test("NVIDIA receives the system prompt and the conversation in OpenAI chat format", async () => {
  Object.assign(config, { llmModels: [], nvidiaModels: ["ok-nvidia"] });
  await generate({
    system: "rules",
    turns: [
      { role: "user", text: "first" },
      { role: "model", text: "answer" },
      { role: "user", text: "follow-up" },
    ],
  });
  const body = lastNvidiaBody.value as { messages: { role: string; content: string }[] };
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ["system", "user", "assistant", "user"],
  );
});
