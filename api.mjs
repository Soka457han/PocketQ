// api.mjs - the website's API, shared by the local server (server.mjs) and the Vercel functions (api/*.mjs).
//
//   GET  /api/state   the vault and the agent's on-chain rules, read live (no keys needed)
//   POST /api/chat    {text, jailbroken, history} -> one JSON line per step: tool call, chain result, reply
//   POST /api/parent  {op, shop, qor} -> the parent's signed command (only when parent mode is on, i.e. locally)
//
// The chat is stateless: the page sends the last few turns as `history`, so any server instance can answer.
import { vaultStatus, chainRules, parentCommand, agentBalance, OPS, shops } from "./pocketq.mjs";
import { createAgent, llmConfigured } from "./chat.mjs";

const errText = (e) => String(e?.shortMessage ?? e?.message ?? e).replace(/\s+/g, " ").slice(0, 300);
const chainDown = (e) => /took too long|timed? ?out|fetch failed|ECONN|ENOTFOUND|HTTP request failed/i.test(errText(e));
// On the public site the agent's account pays every fee. Below this balance the chat stops,
// so strangers can't run it dry before the judges arrive.
export const PUBLIC_MIN_GAS_QOR = Number(process.env.POCKETQ_MIN_GAS_QOR ?? 1);

export const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** The request body as an object, whether or not the platform already parsed it. Max 8 KB. */
export async function readJson(req) {
  if (req.body !== undefined && req.body !== null) {
    const raw = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (raw.length > 8192) throw new Error("request too large");
    return typeof req.body === "string" ? (raw ? JSON.parse(raw) : {}) : req.body;
  }
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 8192) throw new Error("request too large"); }
  return body ? JSON.parse(body) : {};
}

/** A POST must be same-origin JSON, so another website can't make the agent spend. */
export function sameOriginPost(req, scheme) {
  const origin = req.headers.origin;
  if (origin && origin !== `${scheme}://${req.headers.host}`) return false;
  return (req.headers["content-type"] ?? "").startsWith("application/json");
}

/** Only plain user/assistant text from the page, the last 8 turns, 500 characters each. */
function cleanHistory(history) {
  if (!Array.isArray(history)) return [];
  return history.slice(-8)
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.slice(0, 500) }));
}

export async function handleState(res, { parentMode }) {
  try {
    const slow = new Promise((_, x) => setTimeout(() => x(new Error("The request took too long to respond.")), 15_000));
    const [vault, rules] = await Promise.race([Promise.all([vaultStatus(), chainRules()]), slow]);
    return json(res, 200, { vault, rules, shops: shops(), parentMode, llm: llmConfigured() });
  } catch (e) {
    return json(res, 503, { error: chainDown(e) ? "The QoreChain testnet isn't responding right now. Try again in a minute." : errText(e) });
  }
}

export async function handleChat(req, res, { publicSite }) {
  const { text, jailbroken, history } = await readJson(req);
  if (typeof text !== "string" || !text.trim()) return json(res, 400, { error: "empty message" });
  if (!llmConfigured()) return json(res, 503, { error: "No LLM configured. Set LLM_API_KEY, LLM_MODEL and LLM_BASE_URL (see .env.example), then restart the server." });
  if (publicSite) {
    const left = await agentBalance().catch(() => null);
    if (left !== null && left < PUBLIC_MIN_GAS_QOR) {
      return json(res, 503, { error: "The demo's fee budget is used up for today. Run PocketQ yourself from the GitHub repo, or try again later." });
    }
  }
  // Stream each step (tool call, chain result, reply) as one JSON line, as it happens.
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
  try {
    const agent = createAgent({ jail: !!jailbroken, history: cleanHistory(history) });
    await agent.send(text.slice(0, 500), (e) => res.write(JSON.stringify(e) + "\n"));
  } catch (e) {
    res.write(JSON.stringify({ type: "error", text: chainDown(e) ? "The testnet or the AI service isn't responding right now. Try again in a minute." : errText(e) }) + "\n");
  } finally { res.end(); }
}

export async function handleParent(req, res, { parentMode }) {
  const { op, shop, qor } = await readJson(req);
  if (!OPS.includes(op)) return json(res, 400, { error: `op must be one of ${OPS.join(", ")}` });
  if (shop != null && !Object.keys(shops()).includes(shop)) return json(res, 400, { error: `unknown shop ${shop}` });
  if (qor != null && !/^\d+(\.\d{1,6})?$/.test(String(qor))) return json(res, 400, { error: "bad amount" });
  if (!parentMode) {
    return json(res, 403, { error: "The parent's key isn't on this machine.", hint: `node pocketq.mjs sign ${op}${shop ? " " + shop : ""}${qor ? " " + qor : ""}  then  node pocketq.mjs relay commands/<file>.json` });
  }
  try { return json(res, 200, await parentCommand(op, shop, qor)); }
  catch (e) { return json(res, 502, { ok: false, reason: chainDown(e) ? "The testnet isn't responding right now." : errText(e) }); }
}

export { errText };
