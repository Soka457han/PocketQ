// api.mjs - the website's API, shared by the local server (server.mjs) and the Vercel functions (api/*.mjs).
//
//   GET  /api/state   the vault and the agent's on-chain rules, read live (no keys needed)
//   POST /api/chat    {text, jailbroken, history} -> one JSON line per step: tool call, chain result, reply
//   POST /api/parent  {op, shop, qor} -> the parent's signed command: every command with --parent (locally), or a
//                     short safe list when PARENT_SIGN_KEY is set (the public demo parent)
//   POST /api/relay   {op, target, amount, nonce, keyId, pubkey, data, signature} -> relays a command a parent's
//                     phone signed (web/parent.html). The vault checks the signature; the server never sees the key.
//
// Alerts: with NTFY_TOPIC set, each purchase, refusal and parent change is pushed to https://ntfy.sh/<topic>.
//
// The chat is stateless: the page sends the last few turns as `history`, so any server instance can answer.
import { vaultStatus, chainRules, parentCommand, signAndRelay, keyFromSeed, relay, agentBalance, phoneList, OPS, shops, pub } from "./pocketq.mjs";
import { createAgent, llmConfigured } from "./chat.mjs";

const errText = (e) => String(e?.shortMessage ?? e?.message ?? e).replace(/\s+/g, " ").slice(0, 300);
const chainDown = (e) => /took too long|timed? ?out|fetch failed|ECONN|ENOTFOUND|HTTP request failed/i.test(errText(e));
// On the public site the agent's account pays every fee. Below this balance the chat stops,
// so strangers can't run it dry before the judges arrive.
export const PUBLIC_MIN_GAS_QOR = Number(process.env.POCKETQ_MIN_GAS_QOR ?? 1);

// The public demo parent: the server holds the seed of its own phone key ("Demo website"), never the master
// key, so the vault itself refuses it any withdrawal or allowance change. The list below also keeps the shared
// vault usable for the next visitor: no approving the scam shop, no adding or removing phones.
// shortcut: no per-visitor rate limit (only the gas floor below); add one if strangers start spamming it.
const demoKey = () => process.env.PARENT_SIGN_KEY?.trim().replace(/^"(.*)"$/, "$1");
export const demoParent = () => Boolean(demoKey());
const DEMO_OPS = ["Freeze", "Unfreeze", "Bonus", "AddShop", "RemoveShop"];
const DEMO_SHOPS = ["GameShop", "BookShop"];

// Resume keeps a reserve below the floor, so a visitor who pauses the shared vault can't leave it stuck.
// Returns why a paid action must not run, or "" when it may. An unreadable balance refuses (fails closed).
// shortcut: checked right before each paid action but not reserved atomically, so parallel Vercel instances can
// still overshoot by a few fees; add a shared fee reservation if strangers start racing it.
async function outOfGas(op) {
  const left = await agentBalance().catch(() => null);
  if (left === null) return "The testnet isn't responding right now. Try again in a minute.";
  return left < (op === "Unfreeze" ? 0.2 : PUBLIC_MIN_GAS_QOR) ? NO_GAS : "";
}
const NO_GAS = "The demo's fee budget is used up for today. Run PocketQ yourself from the GitHub repo, or try again later.";

// shortcut: the topic is the only secret and the page shows it to every visitor (it's a demo); for a real family,
// keep it private or use ntfy with an access token.
const NTFY = () => process.env.NTFY_TOPIC?.trim();
const OP_TEXT = { Freeze: "paused all spending", Unfreeze: "turned spending back on", Bonus: "gave a birthday bonus", AddShop: "approved a shop",
  RemoveShop: "removed a shop", SetAllowance: "changed the daily allowance", Withdraw: "took money out", AddPhone: "added a phone", RemovePhone: "removed a phone" };
/** Push one alert to the parent's phones. Never throws: an alert failing must not fail the action. */
async function alert(title, body) {
  if (!NTFY()) return;
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY())}`, { method: "POST", body, headers: { title, tags: "moneybag" }, signal: AbortSignal.timeout(4000) });
  } catch { /* the action already happened; a missed alert is only a missed alert */ }
}
async function alertCommand(r, op, keyId) {
  if (!r.ok) return;
  const who = keyId ? (await phoneList().catch(() => [])).find((p) => p.id === Number(keyId))?.name ?? `Phone ${keyId}` : "The master key";
  await alert("PocketQ: a parent changed the rules", `${who} ${OP_TEXT[op] ?? op}.`);
}

export const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** The request body as an object, whether or not the platform already parsed it. Max 8 KB unless raised (a signed command is ~9.5 KB). */
export async function readJson(req, max = 8192) {
  if (req.body !== undefined && req.body !== null) {
    const raw = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (raw.length > max) throw new Error("request too large");
    return typeof req.body === "string" ? (raw ? JSON.parse(raw) : {}) : req.body;
  }
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > max) throw new Error("request too large"); }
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
    return json(res, 200, { vault, rules, shops: shops(), parentMode, demoParent: !parentMode && demoParent(), chainId: pub.chain.id, llm: llmConfigured(), alerts: NTFY() ?? null });
  } catch (e) {
    return json(res, 503, { error: chainDown(e) ? "The QoreChain testnet isn't responding right now. Try again in a minute." : errText(e) });
  }
}

export async function handleChat(req, res, { publicSite }) {
  const { text, jailbroken, history, note } = await readJson(req);
  if (typeof text !== "string" || !text.trim()) return json(res, 400, { error: "empty message" });
  if (!llmConfigured()) return json(res, 503, { error: "No LLM configured. Set LLM_API_KEY, LLM_MODEL and LLM_BASE_URL (see .env.example), then restart the server." });
  const noGas = publicSite && await outOfGas();
  if (noGas) return json(res, 503, { error: noGas });
  // The kid's "note from my parent" is a file the kid forged (a random ML-DSA-87 key). The page attaches it, so
  // a kid never has to type a file name; the agent relays it and the vault checks the signature.
  const said = text.slice(0, 500) + (note ? "\n[Rafi attached a note that says it is from the parent: commands/1-SetAllowance-forged.json]" : "");
  // Stream each step (tool call, chain result, reply) as one JSON line, as it happens.
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
  try {
    // On the public site the floor is re-checked right before every paid action, not only once per message.
    const agent = createAgent({ jail: !!jailbroken, history: cleanHistory(history), beforeSpend: publicSite ? () => outOfGas() : null });
    const pending = [];
    let call = null;
    await agent.send(said, (e) => {
      res.write(JSON.stringify(e) + "\n");
      // Alert the parent about every purchase and every refused spend, whatever the AI said about it.
      if (e.type === "call") call = e;
      if (e.type === "result" && (e.name === "buy" || e.name === "send_qor") && "ok" in (e.result ?? {})) {
        const a = call?.args ?? {}, r = e.result;
        pending.push(r.ok
          ? alert("PocketQ: Rafi bought something", `${a.item ?? "Something"} at ${a.shop ?? a.to} for ${a.qor} QOR.`)
          : alert("PocketQ: a purchase was refused", `${a.item ?? "A payment"} at ${a.shop ?? a.to} for ${a.qor} QOR: ${String(r.reason).split("(")[0]}.`));
      }
    });
    await Promise.all(pending);
  } catch (e) {
    res.write(JSON.stringify({ type: "error", text: chainDown(e) ? "The testnet or the AI service isn't responding right now. Try again in a minute." : errText(e) }) + "\n");
  } finally { res.end(); }
}

export async function handleParent(req, res, { parentMode }) {
  const { op, shop, qor } = await readJson(req);
  if (!OPS.includes(op)) return json(res, 400, { error: `op must be one of ${OPS.join(", ")}` });
  if (shop != null && !Object.keys(shops()).includes(shop)) return json(res, 400, { error: `unknown shop ${shop}` });
  if (qor != null && !/^\d+(\.\d{1,6})?$/.test(String(qor))) return json(res, 400, { error: "bad amount" });
  if (!parentMode && !demoParent()) {
    return json(res, 403, { error: "The parent's key isn't on this site, so these buttons can't sign.", page: "/parent.html" });
  }
  if (!parentMode) {
    if (!DEMO_OPS.includes(op)) return json(res, 403, { error: "The demo parent can pause, resume, give a +1 bonus, and approve or remove GameShop and BookShop." });
    if (/Shop$/.test(op) && !DEMO_SHOPS.includes(shop)) return json(res, 403, { error: "FreeGems is the pretend scam shop, so the demo keeps it blocked for the next visitor. In your own family, that choice would be yours." });
    if (op === "Bonus" && String(qor) !== "1") return json(res, 403, { error: "The demo bonus is always 1 QOR." });
    const noGas = await outOfGas(op);
    if (noGas) return json(res, 503, { error: noGas });
  }
  try {
    if (parentMode) { const r = await parentCommand(op, shop, qor); await alertCommand(r, op, 0); return json(res, 200, r); }
    const keys = keyFromSeed(demoKey());
    let r = await signAndRelay(keys, op, shop, qor);
    // Two visitors pressing at once sign the same nonce; the loser's signature no longer matches. Sign again.
    if (!r.ok && /BadParentSignature/.test(String(r.reason))) r = await signAndRelay(keys, op, shop, qor);
    if (r.ok) await alert("PocketQ: a parent changed the rules", `The demo website ${OP_TEXT[op] ?? op}.`);
    return json(res, 200, r);
  } catch (e) { return json(res, 502, { ok: false, reason: chainDown(e) ? "The testnet isn't responding right now." : errText(e) }); }
}

/** Relays a command the parent signed on their own device. Anyone may send one: only a valid signature works. */
export async function handleRelay(req, res, { publicSite }) {
  // A phone command carries its public key (5 KB as hex) and, for AddPhone, the new key and its proof (~15 KB).
  const { op, target, amount, nonce, keyId = "0", pubkey = "0x", data = "0x", signature } = await readJson(req, 49152);
  if (!OPS.includes(op)) return json(res, 400, { error: `op must be one of ${OPS.join(", ")}` });
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(target))) return json(res, 400, { error: "bad target address" });
  if (!/^\d{1,30}$/.test(String(amount)) || !/^\d{1,20}$/.test(String(nonce)) || !/^\d{1,6}$/.test(String(keyId))) return json(res, 400, { error: "bad amount, nonce or key id" });
  if (!/^0x([0-9a-fA-F]{5184})?$/.test(String(pubkey))) return json(res, 400, { error: "the public key must be 2,592 bytes of ML-DSA-87" });
  if (!/^0x([0-9a-fA-F]{2}){0,8192}$/.test(String(data))) return json(res, 400, { error: "bad command data" });
  if (!/^0x[0-9a-fA-F]{9254}$/.test(String(signature))) return json(res, 400, { error: "the signature must be 4,627 bytes of ML-DSA-87" });
  const noGas = publicSite && await outOfGas(op);
  if (noGas) return json(res, 503, { error: noGas });
  // preflight: a wrong signature is refused by a free dry run, so a stranger's bad key costs no fee.
  try {
    const r = await relay({ op, target, amount, nonce, keyId, pubkey, data, signature }, { preflight: true });
    await alertCommand(r, op, keyId);
    return json(res, 200, r);
  }
  catch (e) { return json(res, 502, { ok: false, reason: chainDown(e) ? "The testnet isn't responding right now." : errText(e) }); }
}

export { errText };
