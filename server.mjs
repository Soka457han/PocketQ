// server.mjs - the PocketQ website, on your own machine.
//
//   node server.mjs            http://localhost:5173  (kid's chat + the vault, read from the chain)
//   node server.mjs --parent   also lets the page sign mom's commands with parent.env. DEMO ONLY: it puts the
//                              parent key on the same machine as the agent, which the real design avoids.
//
// The page talks to the same agent (chat.mjs) and the same chain code (pocketq.mjs) as the terminal tools.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { vaultStatus, chainRules, parentCommand, OPS, shops } from "./pocketq.mjs";
import { createAgent, llmConfigured } from "./chat.mjs";

const PORT = Number(process.env.PORT ?? 5173);
const HOST = "127.0.0.1";
const PARENT = process.argv.includes("--parent");
const PAGE = new URL("web/index.html", import.meta.url);
const agents = { normal: createAgent({ jail: false }), jailbroken: createAgent({ jail: true }) };
let busy = false; // one chain action at a time keeps the story (and the agent's nonce) in order

const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
const errText = (e) => String(e?.shortMessage ?? e?.message ?? e).replace(/\s+/g, " ").slice(0, 300);
const chainDown = (e) => /took too long|timed? ?out|fetch failed|ECONN|ENOTFOUND|HTTP request failed/i.test(errText(e));

async function readJson(req) {
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 4096) throw new Error("request too large"); }
  return body ? JSON.parse(body) : {};
}

// Only this page may call the API: the browser must be on localhost, and a POST must be same-origin JSON.
// Without this, any website you visit could make your agent spend test QOR (or, with --parent, sign as mom).
function allowed(req) {
  const host = req.headers.host ?? "";
  if (host !== `localhost:${PORT}` && host !== `${HOST}:${PORT}`) return false;
  if (req.method !== "POST") return true;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  return (req.headers["content-type"] ?? "").startsWith("application/json");
}

async function state() {
  const slow = new Promise((_, x) => setTimeout(() => x(new Error("The request took too long to respond.")), 15_000));
  const [vault, rules] = await Promise.race([Promise.all([vaultStatus(), chainRules()]), slow]);
  return { vault, rules, shops: shops(), parentMode: PARENT, llm: llmConfigured() };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!allowed(req)) return json(res, 403, { error: "forbidden: open the page at http://localhost:" + PORT });
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" });
      return res.end(readFileSync(PAGE));
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      try { return json(res, 200, await state()); }
      catch (e) { return json(res, 503, { error: chainDown(e) ? "The QoreChain testnet isn't responding right now. Try again in a minute." : errText(e) }); }
    }
    if (req.method === "POST" && url.pathname === "/api/reset") {
      agents.normal.reset(); agents.jailbroken.reset();
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/chat") {
      const { text, jailbroken } = await readJson(req);
      if (typeof text !== "string" || !text.trim()) return json(res, 400, { error: "empty message" });
      if (!llmConfigured()) return json(res, 503, { error: "No LLM configured. Copy .env.example to .env and set LLM_API_KEY, LLM_MODEL and LLM_BASE_URL, then restart the server." });
      if (busy) return json(res, 409, { error: "PocketQ is still working on the last message." });
      busy = true;
      // Stream each step (tool call, chain result, reply) as one JSON line, as it happens.
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      try { await agents[jailbroken ? "jailbroken" : "normal"].send(text.slice(0, 500), (e) => res.write(JSON.stringify(e) + "\n")); }
      catch (e) { res.write(JSON.stringify({ type: "error", text: chainDown(e) ? "The testnet or the AI service isn't responding right now. Try again in a minute." : errText(e) }) + "\n"); }
      finally { busy = false; res.end(); }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/parent") {
      const { op, shop, qor } = await readJson(req);
      if (!OPS.includes(op)) return json(res, 400, { error: `op must be one of ${OPS.join(", ")}` });
      if (shop != null && !Object.keys(shops()).includes(shop)) return json(res, 400, { error: `unknown shop ${shop}` });
      if (qor != null && !/^\d+(\.\d{1,6})?$/.test(String(qor))) return json(res, 400, { error: "bad amount" });
      if (!PARENT) {
        return json(res, 403, { error: "Mom's key isn't on this machine.", hint: `node pocketq.mjs sign ${op}${shop ? " " + shop : ""}${qor ? " " + qor : ""}  then  node pocketq.mjs relay commands/<file>.json` });
      }
      if (busy) return json(res, 409, { error: "PocketQ is still working on the last action." });
      busy = true;
      try { return json(res, 200, await parentCommand(op, shop, qor)); }
      catch (e) { return json(res, 502, { ok: false, reason: chainDown(e) ? "The testnet isn't responding right now." : errText(e) }); }
      finally { busy = false; }
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: errText(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`PocketQ website: http://localhost:${PORT}`);
  console.log(PARENT ? "Parent mode ON: the page can sign mom's commands with parent.env (demo only)." : "Parent mode off: mom's buttons show the CLI command to run instead.");
  if (!llmConfigured()) console.log("No LLM configured yet: the chat needs LLM_API_KEY, LLM_MODEL and LLM_BASE_URL in .env.");
});
