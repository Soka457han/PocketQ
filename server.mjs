// server.mjs - the PocketQ website, on your own machine.
//
//   node server.mjs            http://localhost:5173  (kid's chat + the vault, read from the chain)
//   node server.mjs --parent   also lets the page sign the parent's commands with parent.env. DEMO ONLY: it puts the
//                              parent key on the same machine as the agent, which the real design avoids.
//
// The public site runs the same API (api.mjs) as Vercel functions; see api/ and vercel.json.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { json, handleState, handleChat, handleParent, handleRelay, sameOriginPost, errText } from "./api.mjs";
import { llmConfigured } from "./chat.mjs";

const PORT = Number(process.env.PORT ?? 5173);
const HOST = "127.0.0.1";
const PARENT = process.argv.includes("--parent");
// The two pages and the parent page's signer (built into web/ by npm run bundle).
const FILES = { "/": ["index.html", "text/html; charset=utf-8"], "/parent.html": ["parent.html", "text/html; charset=utf-8"], "/parent.js": ["parent.js", "text/javascript; charset=utf-8"] };
let busy = false; // one chain action at a time keeps the story (and the agent's nonce) in order

// Only this page may call the API: the browser must be on localhost, and a POST must be same-origin JSON.
// Without this, any website you visit could make your agent spend test QOR (or, with --parent, sign as the parent).
function allowed(req) {
  const host = req.headers.host ?? "";
  if (host !== `localhost:${PORT}` && host !== `${HOST}:${PORT}`) return false;
  return req.method !== "POST" || sameOriginPost(req, "http");
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!allowed(req)) return json(res, 403, { error: "forbidden: open the page at http://localhost:" + PORT });
  try {
    if (req.method === "GET" && FILES[url.pathname]) {
      const [file, type] = FILES[url.pathname];
      res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-frame-options": "DENY" });
      return res.end(readFileSync(new URL(`web/${file}`, import.meta.url)));
    }
    if (req.method === "GET" && url.pathname === "/api/state") return handleState(res, { parentMode: PARENT });
    if (req.method === "POST" && ["/api/chat", "/api/parent", "/api/relay"].includes(url.pathname)) {
      if (busy) return json(res, 409, { error: "PocketQ is still working on the last message." });
      busy = true;
      try {
        if (url.pathname === "/api/chat") await handleChat(req, res, { publicSite: false });
        else if (url.pathname === "/api/relay") await handleRelay(req, res, { publicSite: false });
        else await handleParent(req, res, { parentMode: PARENT });
      } finally { busy = false; }
      return;
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: errText(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`PocketQ website: http://localhost:${PORT}`);
  console.log(PARENT ? "Parent mode ON: the page can sign the parent's commands with parent.env (demo only)." : "Parent mode off: the parent's buttons point to the parent page (/parent.html).");
  if (!llmConfigured()) console.log("No LLM configured yet: the chat needs LLM_API_KEY, LLM_MODEL and LLM_BASE_URL in .env.");
});
