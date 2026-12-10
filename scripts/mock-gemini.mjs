// Test double for the Gemini API, for local testing without a key or quota.
// Run: node scripts/mock-gemini.mjs   then set GEMINI_BASE_URL=http://localhost:4999 in .env
// Model names "busy-model" (503) and "gone-model" (404) exercise the retry/fallback path.
// GET /calls shows what the app sent (useful to inspect prompts).
import http from "node:http";
let calls = [];
http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const model = decodeURIComponent(req.url.match(/models\/([^:]+):/)?.[1] ?? "");
      if (req.url === "/calls") {
        res.end(JSON.stringify(calls));
        return;
      }
      const j = JSON.parse(body || "{}");
      calls.push({
        model,
        key: req.headers["x-goog-api-key"],
        turns: j.contents?.length,
        system: j.systemInstruction?.parts?.[0]?.text?.slice(0, 40),
        last: j.contents?.at(-1)?.parts?.[0]?.text,
      });
      if (model === "busy-model") {
        res.writeHead(503);
        res.end('{"error":{"code":503}}');
        return;
      }
      if (model === "gone-model") {
        res.writeHead(404);
        res.end('{"error":{"code":404}}');
        return;
      }
      const last = j.contents.at(-1).parts[0].text;
      const q = last.split("Question: ").at(-1);
      const src1 = (last.match(/<source id="1"[^>]*>\n([\s\S]*?)\n<\/source>/) || [])[1] || "";
      let text;
      if (/Write the overview\./.test(last)) {
        const n = (last.match(/<source id=/g) || []).length;
        text = `**What this is:** A document summarised for testing [1].\n\n**Key points**\n- First point [1].\n- Last point [${n}].\n\n**Worth checking**\n- Mock overview, not a real model [${n + 5}].`;
      } else if (/weather|capital of france/i.test(q)) text = "NOT_FOUND";
      else if (/nocite/i.test(q)) text = "The answer is 42.";
      else if (/annual leave/i.test(q)) {
        const blocks = [...last.matchAll(/<source id="(\d+)"[^>]*>\n([\s\S]*?)\n<\/source>/g)];
        const hit = blocks.find((b) => /Annual leave \|/.test(b[2]));
        const req = blocks.find((b) => /two weeks in advance/.test(b[2]));
        const cells = hit
          ? hit[2]
              .split("\n")
              .find((l) => l.startsWith("Annual leave |"))
              .split(" | ")
          : [];
        text = hit
          ? `Employees get **${cells[1]} days** of annual leave per calendar year [${hit[1]}].\n\n- Up to 5 unused days can be carried forward to the next year [${hit[1]}].\n- Annual leave needs your manager's approval [${hit[1]}]` +
            (req
              ? `, and planned leave must be requested through the HR portal at least two weeks in advance [${req[1]}].`
              : ".")
          : "NOT_FOUND";
      } else
        text = `Based on the documents: ${src1.split("\n").slice(0, 2).join(" / ").slice(0, 160)} [1]. Extra claim [9].`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "thinking...", thought: true }, { text }] }, finishReason: "STOP" },
          ],
        }),
      );
    });
  })
  .listen(4999, () => console.log("mock gemini on 4999"));
