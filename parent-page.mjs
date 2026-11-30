// parent-page.mjs - a parent's phone page (web/parent.html). npm run bundle builds it into web/parent.js.
// The phone's ML-DSA-87 key stays in this browser, locked with a passkey (WebAuthn PRF) or a PIN. Each tap
// signs here; the server only relays the signed command (POST /api/relay), and the vault checks it on chain.
import { keysFromSeed, signCommand, addPhoneCommand, fingerprint } from "./parent-signer.mjs";

const $ = (id) => document.getElementById(id);
const STORE = "pocketq.phoneCode.v2";
const EXP = "https://explore.qore.network/tx/";
const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const q = (n) => { const x = Number(n); return Number.isInteger(x) ? String(x) : x.toFixed(2).replace(/\.?0+$/, ""); };
const txLink = (tx) => (!tx || String(tx).startsWith("0x") ? "" : ` <a href="${EXP}${esc(tx)}" target="_blank" rel="noopener">See it on the explorer ↗</a>`);
// The chain's refusal reasons, in words a parent understands.
const PLAIN = [
  [/BadParentSignature|UnknownKey/, "The money box doesn't know this phone's code, so it said no."],
  [/MasterKeyOnly/, "Only the master key can do that."],
  [/BonusTooBig/, "A phone can give at most one day's allowance as a bonus."],
  [/BadPhone/, "That phone can't be added or removed."],
  [/ShopNotApproved/, "That shop isn't on the list."],
  [/Frozen/, "Spending is paused."],
  [/fee budget/, "The demo has used up its fees for today. Try again later."],
];
const plain = (r) => { const s = String(r ?? "It didn't work."); return (PLAIN.find(([re]) => re.test(s)) ?? [null, s])[1]; };
const DONE = {
  Freeze: "Spending is paused. Rafi's AI can't buy anything until you resume.",
  Unfreeze: "Spending is on again.",
  Bonus: "Rafi has 1 QOR extra today.",
  AddShop: "Shop approved. Rafi can buy there now.",
  RemoveShop: "Shop removed. Rafi can't buy there any more.",
  RemovePhone: "Phone removed. Its code no longer works.",
  AddPhone: "The new phone is added.",
};

let keys = null, seed = null, pretend = false, ST = null, busy = false, watching = false, last = null;
const myPhone = () => (keys && ST ? ST.vault.phones.find((p) => p.active && p.fp === fingerprint(keys.publicKey)) : null);
// This phone's key was on the vault once but a parent removed it.
const removedMe = () => (keys && ST ? ST.vault.phones.find((p) => !p.active && p.fp === fingerprint(keys.publicKey)) : null);

// ---- Locking the code: a passkey (fingerprint or face, via the WebAuthn PRF extension) or a PIN.
const enc = new TextEncoder();
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const PRF_SALT = enc.encode("PocketQ phone code v2");
async function aesFrom(secret) { return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", secret), "AES-GCM", false, ["encrypt", "decrypt"]); }
async function aesFromPin(pin, salt) {
  const base = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function passkeyAvailable() {
  try { return !!window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); } catch { return false; }
}
async function prfSecret(credId) {
  const a = await navigator.credentials.get({ publicKey: { challenge: rand(32), allowCredentials: [{ type: "public-key", id: credId }], userVerification: "required", extensions: { prf: { eval: { first: PRF_SALT } } } } });
  const r = a.getClientExtensionResults().prf?.results?.first;
  if (!r) throw new Error("This phone's passkeys can't lock a code. Use a PIN instead.");
  return r;
}
async function lockWithPasskey() {
  const cred = await navigator.credentials.create({ publicKey: {
    rp: { name: "PocketQ" }, user: { id: rand(16), name: "parent", displayName: "PocketQ parent" }, challenge: rand(32),
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
    extensions: { prf: { eval: { first: PRF_SALT } } } } });
  const prf = cred.getClientExtensionResults().prf;
  if (!prf?.enabled) throw new Error("This phone's passkeys can't lock a code. Use a PIN instead.");
  const secret = prf.results?.first ?? await prfSecret(cred.rawId);
  await store({ mode: "passkey", credId: b64(cred.rawId) }, await aesFrom(secret));
}
async function store(meta, key) {
  if (!seed) throw new Error("There's no code to lock yet.");
  const iv = rand(12), ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(seed));
  localStorage.setItem(STORE, JSON.stringify({ ...meta, iv: b64(iv), ct: b64(ct) }));
}
async function open(key, saved) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(saved.iv) }, key, unb64(saved.ct)).catch(() => { throw new Error("That didn't unlock it."); });
  useSeed(new TextDecoder().decode(pt), false, true);
}
const saved = () => { try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; } };

// ---- Key state on the page
function useSeed(s, temporary, locked) {
  keys = keysFromSeed(s); seed = s.trim(); pretend = temporary;
  $("result").hidden = true;
  render();
  if (!temporary && !locked) { $("protect").hidden = false; $("noKey").hidden = true; $("hasKey").hidden = true; }
}
function forget() { localStorage.removeItem(STORE); keys = null; seed = null; pretend = false; $("protect").hidden = true; render(); }

function renderKey() {
  const s = saved(), locked = !keys && s;
  $("lockCard").hidden = !locked;
  $("keyCard").hidden = !!locked;
  if (locked) { $("unlockPasskey").hidden = s.mode !== "passkey"; $("unlockPin").hidden = s.mode !== "pin"; }
  const protecting = !$("protect").hidden;
  $("noKey").hidden = !!keys || protecting;
  $("hasKey").hidden = !keys || protecting;
  if (keys) {
    const me = myPhone(), gone = removedMe();
    $("keyName").textContent = pretend ? "Using a pretend code" : me ? `This is ${me.name} (phone ${me.id})` : gone ? `This was ${gone.name} (phone ${gone.id})` : "This phone's code";
    $("keyMatch").innerHTML = !ST ? "" : me
      ? `<span class="ok">✓ Rafi's money box knows this phone.</span>`
      : gone
        ? `<span class="no">✕ This phone was removed by another parent, so its code no longer works. Ask them to send you a new set-up link.</span>`
        : `<span class="no">✕ Rafi's money box doesn't know this code${pretend ? ", so every tap will be refused. That's the point: try one." : ". Check that it's the code you were given."}</span>`;
    $("keyNote").textContent = pretend ? "It was made up just now and isn't saved." : `Locked on this phone with ${saved()?.mode === "pin" ? "a PIN" : "your fingerprint or face"}. Only approvals leave this phone, never the code.`;
    $("forget").textContent = pretend ? "Stop using the pretend code" : "Remove the code from this phone";
  }
}
function lock() {
  const off = busy || !keys || !ST || !$("protect").hidden || (!pretend && !!removedMe());
  document.querySelectorAll("[data-op], [data-needs-key]").forEach((b) => { b.disabled = off; });
  $("need").hidden = !!keys && $("protect").hidden;
  $("need").textContent = keys ? "Lock the code above to use these buttons." : "Add this phone's secret code above to use these buttons.";
}
function render() {
  renderKey();
  if (ST) {
    const v = ST.vault, cap = Number(v.dailyAllowance) + Number(v.bonusToday), me = myPhone();
    $("state").className = `status ${v.frozen ? "off" : "on"}`;
    $("state").textContent = v.frozen ? "Spending is paused. The AI can't buy anything." : "Spending is on.";
    $("vaultLine").innerHTML = `Today: <b>${q(v.spentToday)} QOR spent</b>, ${q(v.leftToday)} of ${q(cap)} QOR left. ${q(v.balance)} QOR in the money box.`;
    $("pause").dataset.op = v.frozen ? "Unfreeze" : "Freeze";
    $("pause").textContent = v.frozen ? "Resume spending" : "Pause all spending";
    $("shops").innerHTML = Object.keys(ST.shops).map((n) => {
      const ok = v.approved[n];
      return `<li><span><b>${esc(n)}</b>${n === "FreeGems" ? " <small>(a pretend scam shop)</small>" : ""}</span>
        <span class="${ok ? "ok" : "no"}">${ok ? "Approved" : "Blocked"}</span>
        <button type="button" class="btn ghost" data-op="${ok ? "RemoveShop" : "AddShop"}" data-shop="${esc(n)}" aria-label="${ok ? "Remove" : "Approve"} ${esc(n)}">${ok ? "Remove" : "Approve"}</button></li>`;
    }).join("");
    $("phones").innerHTML = v.phones.length ? v.phones.map((p) => `<li><span><b>${esc(p.name)}</b> <small>phone ${p.id}${me?.id === p.id ? " · this phone" : ""}</small></span>
      <span class="${p.active ? "ok" : "no"}">${p.active ? "Active" : "Removed"}</span>
      ${p.active && me?.id !== p.id ? `<button type="button" class="btn ghost" data-op="RemovePhone" data-qor="${p.id}" data-name="${esc(p.name)}" aria-label="Remove ${esc(p.name)}">Remove</button>` : "<span></span>"}</li>`).join("")
      : `<li class="small">No phones yet.</li>`;
    $("ntfy").hidden = !ST.alerts;
    if (ST.alerts) { $("topic").textContent = ST.alerts; $("topicLink").href = `https://ntfy.sh/${encodeURIComponent(ST.alerts)}`; }
    notifyChanges(v);
  }
  lock();
}
function say(html, cls = "") { const s = $("result"); s.hidden = false; s.className = `result ${cls}`; s.innerHTML = html; s.scrollIntoView({ block: "nearest", behavior: "smooth" }); }

async function refresh() {
  try {
    const r = await fetch("/api/state"); const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    ST = j;
  } catch (e) { $("state").className = "status off"; $("state").textContent = e.message || "Can't reach the money box right now. Try again in a minute."; }
  render();
}

// ---- Alerts while the page is open: compare each refresh with the last one.
function notifyChanges(v) {
  const now = { spent: Number(v.spentToday), frozen: v.frozen, nonce: v.nonce };
  if (watching && last && Notification.permission === "granted") {
    if (now.spent > last.spent) new Notification("PocketQ: Rafi bought something", { body: `${q(now.spent - last.spent)} QOR spent. ${q(v.leftToday)} QOR left today.` });
    if (now.frozen !== last.frozen) new Notification("PocketQ", { body: now.frozen ? "Spending was paused." : "Spending is on again." });
    else if (now.nonce !== last.nonce) new Notification("PocketQ", { body: "A parent changed the rules." });
  }
  last = now;
}

// ---- Signing and sending
async function relayCmd(cmd) {
  const res = await fetch("/api/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cmd) });
  return res.json();
}
async function send(op, shop, qor, name) {
  if (op === "RemovePhone" && !confirm(`Remove ${name}? Its code will stop working at once.`)) return;
  busy = true; lock();
  say("Checking the money box…", "pending");
  try {
    await refresh(); // the newest nonce: an approval made for an old one is refused
    if (!ST) throw new Error("Can't reach the money box right now.");
    say("Approving on this phone…", "pending");
    const cmd = signCommand(keys, { chainId: ST.chainId, vault: ST.vault.vault, nonce: ST.vault.nonce }, myPhone()?.id ?? 1, op, shop ? ST.shops[shop] : undefined, qor);
    say("Approved here. Sending only the approval to the money box…", "pending");
    const r = await relayCmd(cmd);
    if (r.ok) say(`✓ ${esc(DONE[op] ?? "Done.")}${txLink(r.tx)}`, "ok");
    else say(`✕ ${esc(plain(r.reason ?? r.error))}${r.by && String(r.by).includes("dry run") ? " It was checked before sending, so it cost nothing." : ""}${txLink(r.tx)}`, "no");
  } catch (e) { say(`✕ ${esc(e.message)}`, "no"); }
  busy = false; await refresh();
}
async function addPhone(name) {
  busy = true; lock(); $("share").hidden = true;
  say("Checking the money box…", "pending");
  try {
    await refresh();
    const me = myPhone();
    if (!me) throw new Error("Only a phone the money box knows can add another phone.");
    say("Making a code for the new phone and approving it here…", "pending");
    const { cmd, seed: code } = addPhoneCommand(keys, { chainId: ST.chainId, vault: ST.vault.vault, nonce: ST.vault.nonce }, me.id, name, rand(32));
    const r = await relayCmd(cmd);
    if (!r.ok) throw new Error(plain(r.reason ?? r.error));
    say(`✓ ${esc(name)} is added.${txLink(r.tx)}`, "ok");
    // The code rides in the #fragment, which browsers never send to a server.
    const link = `${location.origin}/parent.html#code=${code}`;
    $("shareLink").textContent = link; $("share").hidden = false; $("phoneName").value = "";
    $("shareBtn").onclick = () => navigator.share ? navigator.share({ title: "PocketQ parent set-up", text: "Open this once on your phone to set up PocketQ:", url: link }).catch(() => {}) : navigator.clipboard.writeText(link);
    $("copyBtn").onclick = () => navigator.clipboard.writeText(link).then(() => { $("copyBtn").textContent = "Copied"; });
  } catch (e) { say(`✕ ${esc(e.message)}`, "no"); }
  busy = false; await refresh();
}

// ---- Wiring
$("saveKey").addEventListener("submit", (e) => {
  e.preventDefault();
  try { useSeed($("seed").value, false); $("seed").value = ""; $("keyMsg").textContent = ""; }
  catch { $("keyMsg").innerHTML = `<span class="no">That isn't a secret code. It should be 64 letters (a to f) and numbers, with no spaces.</span>`; }
});
$("madeUp").addEventListener("click", () => useSeed(Array.from(rand(32), (b) => b.toString(16).padStart(2, "0")).join(""), true));
$("forget").addEventListener("click", () => { if (pretend || confirm("Remove the code from this phone? You'll need a new set-up link to use it again.")) forget(); });
$("forgetLocked").addEventListener("click", () => { if (confirm("Remove the locked code from this phone? You'll need a new set-up link to use it again.")) forget(); });
$("lockPasskey").addEventListener("click", async () => {
  try { await lockWithPasskey(); $("protect").hidden = true; $("welcome").hidden = true; render(); } catch (e) { $("protectMsg").textContent = e.message || "That didn't work. Try a PIN."; }
});
$("lockPin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pin = $("pinNew").value;
  if (!/^\d{6,}$/.test(pin)) { $("protectMsg").textContent = "Use at least 6 numbers."; return; }
  const salt = rand(16);
  await store({ mode: "pin", salt: b64(salt) }, await aesFromPin(pin, salt));
  $("pinNew").value = ""; $("protect").hidden = true; $("welcome").hidden = true; render();
});
$("unlockPasskey").addEventListener("click", async () => {
  try { const s = saved(); await open(await aesFrom(await prfSecret(unb64(s.credId))), s); } catch (e) { $("lockMsg").textContent = e.message; }
});
$("unlockPin").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { const s = saved(); await open(await aesFromPin($("pinIn").value, unb64(s.salt)), s); $("pinIn").value = ""; } catch (err) { $("lockMsg").textContent = err.message; }
});
$("addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("phoneName").value.trim();
  if (!name) return say("✕ Give the new phone a name first, like \"Dad's phone\".", "no");
  if (!busy && keys) addPhone(name);
});
$("notifyBtn").addEventListener("click", async () => {
  if (!("Notification" in window)) { $("notifyMsg").textContent = "This browser can't show alerts. Use the ntfy app below."; return; }
  watching = (await Notification.requestPermission()) === "granted";
  $("notifyMsg").textContent = watching ? "Alerts are on while this page is open." : "Alerts are blocked in this browser's settings.";
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-op]");
  if (b && !busy && keys) send(b.dataset.op, b.dataset.shop, b.dataset.qor, b.dataset.name);
});

// A set-up link (#code=...) from another parent: take the code, then wipe it from the address bar and history.
// Also on hashchange: tapping the link while this page is already open doesn't reload it.
function takeLink() {
  const code = location.hash.match(/code=([0-9a-fA-F]{64})/)?.[1];
  if (!code) return;
  history.replaceState(null, "", location.pathname);
  if (saved() && !confirm("This phone already has a locked code. Replace it with the one from this link?")) return;
  localStorage.removeItem(STORE); keys = null; useSeed(code, false);
  $("welcome").hidden = false;
}
takeLink();
addEventListener("hashchange", takeLink);
passkeyAvailable().then((ok) => { $("lockPasskey").hidden = !ok; });
render(); refresh();
setInterval(() => { if (!busy) refresh(); }, 20000);
