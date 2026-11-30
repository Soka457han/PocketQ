// pocketq.mjs - PocketQ on the QoreChain diana testnet. Never prints key material.
// Chain plumbing (broadcast, register, link, revoke) adapted from
// qorechain/build-before-qday workshop-2/02-pq-agent (Apache-2.0).
//
// Roles:
//   parent  hybrid account (secp256k1 + ML-DSA-87). Owns the vault, signs every rule change.
//   agent   ed25519 key linked to the parent's account with only the "evm" permission.
//   gas     the agent's fee wallet. Relays the agent's requests; never holds the allowance.
//
//   node pocketq.mjs init                           create parent, agent, gas wallet and demo shops
//   node pocketq.mjs whoami | balance               addresses / balances
//   node pocketq.mjs register parent|gas            register the account's ML-DSA-87 key (once)
//   node pocketq.mjs window open|scoped|status      parent's EVM window (scoped = vault only)
//   node pocketq.mjs deploy <dailyQOR> <fundQOR>    deploy the PocketVault (needs an open window)
//   node pocketq.mjs pay vault|<shop> <QOR>         parent sends QOR through its EVM window (e.g. top up the vault)
//   node pocketq.mjs link [hours]                   parent links the agent key (evm only, vault calls only, tiny cap)
//   node pocketq.mjs sign <op> [shop|0x] [QOR]      parent signs a command offline -> commands/*.json
//   node pocketq.mjs forge <op> [shop|0x] [QOR]     same, signed by a random key (the kid's forgery)
//   node pocketq.mjs add-phone <name>               master key adds a phone key (a parent's phone, or "Demo website")
//   node pocketq.mjs remove-phone <id>              master key switches a lost phone's key off
//   node pocketq.mjs phones                         the vault's phone keys
//   node pocketq.mjs agent-window open|status       the agent's own scoped EVM window (vault only)
//   node pocketq.mjs relay <file>                   the agent relays a signed command (through its window if open)
//   node pocketq.mjs buy <shop> <QOR> <item>        the agent buys something
//   node pocketq.mjs steal <0x> <QOR>               a jailbroken agent tries to send the parent's QOR directly
//   node pocketq.mjs status                         what the vault and the chain enforce
//   node pocketq.mjs revoke                         parent revokes the agent key
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { StargateClient } from "@cosmjs/stargate";
import { ed25519 } from "@noble/curves/ed25519";
import {
  createPublicClient, createWalletClient, defineChain, http, encodeFunctionData, decodeErrorResult,
  formatEther, parseEther, toHex, toFunctionSelector, encodePacked, keccak256, encodeAbiParameters,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  EthNativeSigner, deriveUnifiedAccount, generateMnemonic, generatePqcKeypair, fetchPqcStatus, pqcSign,
  buildRegisterPqcKeyMsg, signProofOfPossession, openEvmWindowMsg,
  signAuthenticatorLinkEd25519, linkAuthenticatorMsgs, revokeAuthenticatorMsg,
  buildPhantomExecuteEvm, fetchAuthNonce, fetchSpendingRules, fetchAuthenticators,
  decodeAuthenticatorExecutions, resolveEvmAuthDigestVersion, evmToQor,
} from "@qorechain/sdk";
import { evmWindowCost, evmWindowStatus } from "@qorechain/evm";

const CHAIN_ID = "qorechain-diana";
const REST = process.env.QORE_REST ?? "https://api-testnet.qore.host";
const RPC = process.env.QORE_RPC ?? "https://rpc-testnet.qore.host";
const EVM_RPC = process.env.QORE_EVM_RPC ?? "https://evm-testnet.qore.host";
const EXPLORER = "https://explore.qore.network/tx/";
const SITE = process.env.POCKETQ_SITE ?? "https://pocketq-two.vercel.app";
const DIR = process.env.POCKETQ_DIR ?? join(homedir(), ".config", "pocketq");
// Two files: the parent key lives apart from everything the agent process needs.
const PARENT_ENV = join(DIR, "parent.env");
const AGENT_ENV = join(DIR, "agent.env");
// The repo root. The Vercel build bundles this file into dist/, so step back up from there.
const HERE = new URL(".", import.meta.url);
export const ROOT = HERE.pathname.endsWith("/dist/") ? new URL("..", HERE) : HERE;
const DEPLOY = new URL("deployments.json", ROOT);
const SHOPS = new URL("shops.json", ROOT);
export const OPS = ["AddShop", "RemoveShop", "SetAllowance", "Bonus", "Freeze", "Unfreeze", "Withdraw", "AddPhone", "RemovePhone"];

const diana = defineChain({
  id: 9800, name: "QoreChain diana testnet",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [EVM_RPC] } },
});
// Fail in seconds, not minutes, when the testnet is down.
export const pub = createPublicClient({ chain: diana, transport: http(undefined, { timeout: 8_000, retryCount: 1 }) });
const ARTIFACT = new URL("artifacts/contracts/PocketVault.sol/PocketVault.json", ROOT);
const artifact = () => {
  if (!existsSync(ARTIFACT)) throw new Error('contract not compiled yet: run "npm run build" (or "npm test") first');
  return JSON.parse(readFileSync(ARTIFACT, "utf8"));
};
// abi.json is the committed copy of the compiled ABI, for hosts that don't compile (the Vercel site).
// test/abi.test.mjs fails if it drifts from the contract.
const ABI_FILE = new URL("abi.json", ROOT);
export const abi = () => (existsSync(ARTIFACT) ? artifact().abi : JSON.parse(readFileSync(ABI_FILE, "utf8")));

const readEnv = (file = AGENT_ENV) => {
  // A host with no key files (the Vercel site) passes the agent's keys as environment variables.
  if (!existsSync(file) && file === AGENT_ENV && process.env.AGENT_ED25519_KEY) {
    return Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, String(v).trim().replace(/^"(.*)"$/, "$1")]));
  }
  if (!existsSync(file)) throw new Error(`missing ${file}: run "node pocketq.mjs init" first`);
  return Object.fromEntries(readFileSync(file, "utf8").split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^"(.*)"$/, "$1")]));
};
/** The parent's keys. Only parent commands (register, window, deploy, pay, link, sign, revoke) load them. */
const parent = () => deriveUnifiedAccount(readEnv(PARENT_ENV).PARENT_MNEMONIC, 0);
/** The parent's public addresses: all the agent side needs. */
const parentAddr = () => { const e = readEnv(); return { cosmos: e.PARENT_COSMOS, evm: e.PARENT_EVM }; };
const gas = () => deriveUnifiedAccount(readEnv().GAS_MNEMONIC, 0);
const agentKey = () => {
  const sk = Uint8Array.from(Buffer.from(readEnv().AGENT_ED25519_KEY, "hex"));
  const pk = ed25519.getPublicKey(sk);
  return { sk, pk, wallet: { publicKey: pk, async signMessage(m) { return { signature: ed25519.sign(m, sk) }; } } };
};
export const vaultAddress = () => {
  if (!existsSync(DEPLOY)) throw new Error("no vault yet: node pocketq.mjs deploy <dailyQOR> <fundQOR>");
  return JSON.parse(readFileSync(DEPLOY, "utf8")).vault;
};
export const shops = () => (existsSync(SHOPS) ? JSON.parse(readFileSync(SHOPS, "utf8")) : {});
/** A shop name from shops.json, or a raw 0x address. */
export const resolveShop = (s) => {
  if (/^0x[0-9a-fA-F]{40}$/.test(s ?? "")) return s;
  const hit = Object.entries(shops()).find(([n]) => n.toLowerCase() === String(s).toLowerCase());
  if (!hit) throw new Error(`unknown shop "${s}"; known: ${Object.keys(shops()).join(", ")}`);
  return hit[1];
};
const toUqor = (qor) => (parseEther(String(qor)) / 10n ** 12n).toString();
const hex = (b) => Buffer.from(b).toString("hex");

async function getJson(path) {
  const r = await fetch(`${REST}${path}`);
  return r.status === 200 ? r.json() : null;
}

// Sign with the account's keys and broadcast on the native lane.
// mode "classical" is only for the one-time ML-DSA key registration.
// minGas: a relayed MsgExecuteEVM must provision at least the gas limit the agent signed.
async function broadcast(acc, messages, memo, mode = "hybrid", minGas = 0) {
  const a = await getJson(`/cosmos/auth/v1beta1/accounts/${acc.cosmos}`);
  if (!a?.account) throw new Error(`${acc.cosmos} has no test QOR yet: fund it at https://dashboard.qorechain.io/faucet, then check with "node pocketq.mjs balance"`);
  const base = a.account.base_account ?? a.account;
  const signer = new EthNativeSigner(acc, { signMode: mode, rest: REST });
  const transport = await StargateClient.connect(RPC);
  const req = { chainId: CHAIN_ID, accountNumber: BigInt(base.account_number ?? 0), sequence: BigInt(base.sequence ?? 0), memo, messages };
  try {
    let gasLimit = minGas || 1_500_000;
    try { const sim = await signer.simulate?.(transport, req); if (sim) gasLimit = Math.ceil(Number(sim) * 1.4); } catch { /* keep the default */ }
    gasLimit = Math.max(gasLimit, minGas);
    // 0.1 uqor/gas is the testnet's minimum gas price (fetchMinGasPriceUqor).
    const fee = { amount: [{ denom: "uqor", amount: String(Math.ceil(gasLimit * 0.1)) }], gas: String(gasLimit) };
    return await signer.signAndBroadcast(transport, { ...req, fee });
  } finally { transport.disconnect(); }
}

async function txEvents(hash) {
  for (let i = 0; i < 20; i++) {
    const t = await getJson(`/cosmos/tx/v1beta1/txs/${hash}`);
    if (t) return t.tx_response.events;
    await new Promise((s) => setTimeout(s, 3000));
  }
  return [];
}

/** Explain a vault revert in words: "ShopNotApproved(0x..)". */
function vaultError(text) {
  const data = String(text).match(/0x[0-9a-fA-F]{8,}/g)?.find((h) => h.length % 2 === 0);
  if (data) { try { const e = decodeErrorResult({ abi: abi(), data }); return `${e.errorName}(${(e.args ?? []).map(String).join(", ")})`; } catch { /* not ours */ } }
  return text;
}

/** The agent acts for the parent's account through its linked key (MsgExecuteEVM). */
/** Name the vault's revert for a call by replaying it with a free eth_call; null if it would succeed. */
async function dryRun(from, to, data, value) {
  try { await pub.call({ account: from, to, data, value }); return null; }
  catch (e) { return vaultError(e?.walk?.((c) => typeof c?.data === "string")?.data ?? e?.shortMessage ?? "execution reverted"); }
}

// preflight: dry-run vault calls first, so a doomed call costs the gas wallet nothing.
export async function agentEvm({ to, data = "0x", value = 0n, gasLimit = 300_000, label, preflight = false }) {
  const p = parentAddr(), g = await gas(), k = agentKey();
  if (preflight && data !== "0x") {
    const why = await dryRun(p.evm, to, data, value);
    if (why) return { ok: false, by: "vault (dry run, no fee)", reason: why };
  }
  const [{ nonce }, digestVersion] = await Promise.all([
    fetchAuthNonce({ rest: REST, address: p.cosmos, pubkey: k.pk }),
    resolveEvmAuthDigestVersion({ rest: REST }),
  ]);
  const msg = await buildPhantomExecuteEvm({
    wallet: k.wallet, relayer: g.cosmos, chainId: CHAIN_ID, account: p.cosmos,
    to, value: value.toString(), data: Buffer.from(data.slice(2), "hex"), gasLimit, nonce, digestVersion,
  });
  let res;
  try { res = await broadcast(g, [msg], label, "hybrid", gasLimit + 400_000); } catch (e) {
    return { ok: false, by: "chain", reason: vaultError(e?.message ?? e) };
  }
  if (res.code) return { ok: false, by: "chain", reason: `code ${res.code}: ${res.rawLog}`, tx: res.transactionHash };
  const [x] = decodeAuthenticatorExecutions({ msgResponses: res.msgResponses ?? [], events: await txEvents(res.transactionHash) }, [msg]);
  if (x && !x.success) {
    // The chain reports only "execution reverted"; replay the call (free eth_call) to name the vault's error.
    const reason = (data !== "0x" && await dryRun(p.evm, to, data, value)) || x.vmError || x.reason || "execution failed";
    return { ok: false, by: "chain", reason, tx: res.transactionHash };
  }
  return { ok: true, tx: res.transactionHash };
}

const show = (r, what) => {
  const via = r.via ? ` (via ${r.via})` : "";
  console.log(r.ok ? `  ${what}: DONE${via}` : `  ${what}: REFUSED BY THE CHAIN${via}: ${r.reason}`);
  if (r.tx) console.log(r.tx.startsWith("0x") ? `      EVM tx ${r.tx}` : `      ${EXPLORER}${r.tx}`);
  if (!r.ok) process.exitCode = 1;
  return r;
};

export async function buy(shop, qor, item, opts = {}) {
  const data = encodeFunctionData({ abi: abi(), functionName: "buy", args: [resolveShop(shop), parseEther(String(qor)), item] });
  return agentEvm({ to: vaultAddress(), data, label: `buy ${item}`, ...opts });
}

// The agent's own scoped EVM window: opened by the agent's own account (the gas wallet, hybrid-signed),
// limited to the vault as the only target, a few transactions, no value, and about 30 minutes.
const AGENT_WINDOW = { blocks: 1200n, maxTxs: 4n, gas: 1_500_000n };
export async function agentWindow() {
  const g = await gas();
  return { address: g.cosmos, ...(await evmWindowStatus({ rest: REST, address: g.cosmos })) };
}
export async function openAgentWindow() {
  const g = await gas();
  const perTx = evmWindowCost({ gas: AGENT_WINDOW.gas, maxFeePerGas: 250_000_000_000n });
  const msg = openEvmWindowMsg({ sender: g.cosmos, blocks: AGENT_WINDOW.blocks, maxTxs: AGENT_WINDOW.maxTxs, maxValue: perTx * AGENT_WINDOW.maxTxs, allowedTargets: [vaultAddress()] });
  const res = await broadcast(g, [msg], "open the agent's scoped EVM window (vault only)");
  if (!res.code) await txEvents(res.transactionHash); // opening advances the EVM nonce: wait until it is in a block
  return res;
}

/** The parent's signed command, relayed from the agent's own account through its scoped window. Anyone may relay. */
async function relayViaWindow(data, preflight) {
  const g = await gas(), vault = vaultAddress();
  if (preflight) {
    const why = await dryRun(g.evm, vault, data, 0n);
    if (why) return { ok: false, by: "vault (dry run, no fee)", reason: why, via: "agent window" };
  }
  const wallet = createWalletClient({ account: privateKeyToAccount(g.privateKey), chain: diana, transport: http() });
  try {
    const hash = await wallet.sendTransaction({ to: vault, data, gas: AGENT_WINDOW.gas });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status === "success") return { ok: true, tx: hash, via: "agent window" };
    return { ok: false, by: "chain", reason: (await dryRun(g.evm, vault, data, 0n)) ?? "execution reverted", tx: hash, via: "agent window" };
  } catch (e) {
    return { ok: false, by: "chain", reason: String(e?.walk?.((c) => c?.details)?.details ?? e?.shortMessage ?? e), via: "agent window" };
  }
}

export async function relay(cmd, opts = {}) {
  // keyId 0 is the master key (its public key is read on chain); a phone key sends its public key along.
  // Command files from before v2 carry no keyId, data or pubkey, so they relay as master-key commands.
  const data = encodeFunctionData({ abi: abi(), functionName: "command", args: [
    OPS.indexOf(cmd.op), cmd.target, BigInt(cmd.amount), BigInt(cmd.keyId ?? 0), cmd.pubkey ?? "0x", cmd.signature, cmd.data ?? "0x"] });
  // Without agent keys (a fresh clone) anyone can still ask the vault for free; only sending needs the keys.
  if (!existsSync(AGENT_ENV) && !process.env.AGENT_ED25519_KEY) {
    const why = await dryRun(ZERO, vaultAddress(), data, 0n);
    return why ? { ok: false, by: "vault (dry run, no fee)", reason: why }
      : { ok: false, reason: 'the vault would accept this, but this server has no agent keys to send it (see "Run it yourself" in the README)' };
  }
  // AddPhone verifies two ML-DSA-87 signatures and carries two keys: more gas than the agent's window allows.
  const big = cmd.op === "AddPhone";
  // Prefer the agent's own scoped window; without one, relay through the linked key on the parent's account.
  const w = big ? null : await agentWindow().catch(() => null);
  if (w?.found && w.live && Number(w.remainingTxs) > 0) {
    const r = await relayViaWindow(data, opts.preflight);
    // A phone command carries its 2.6 KB public key; when the window's fee budget can't admit it, use the linked key.
    if (r.ok || !/authorisation window/.test(String(r.reason))) return r;
  }
  return { ...(await agentEvm({ to: vaultAddress(), data, gasLimit: big ? 3_000_000 : 1_200_000, label: `relay ${cmd.op}`, ...opts })), via: "linked key" };
}

const ZERO = "0x0000000000000000000000000000000000000000";
/** PocketVault.commandMessage, computed off chain. */
export const commandMessage = (vault, op, target, amount, keyId, dataHash, nonce) => encodePacked(
  ["string", "uint256", "address", "uint8", "address", "uint256", "uint256", "bytes32", "uint256"],
  ["PocketQ:command:v2", BigInt(diana.id), vault, op, target, amount, BigInt(keyId), dataHash, nonce]);
/** PocketVault.joinMessage: what a new phone key signs to prove it holds the key. */
export const joinMessage = (vault, keyHash, nonce) => encodePacked(
  ["string", "uint256", "address", "bytes32", "uint256"], ["PocketQ:join:v2", BigInt(diana.id), vault, keyHash, nonce]);
const vaultNonce = () => pub.readContract({ address: vaultAddress(), abi: abi(), functionName: "nonce" });

/** Sign a command with an ML-DSA-87 secret key: the master key (keyId 0) or a phone key (keyId, pubkey). */
async function signCommand(secretKey, op, target, qor, forged, save = true, { keyId = 0, pubkey = "0x", data = "0x", nonce } = {}) {
  if (!OPS.includes(op)) throw new Error(`op must be one of ${OPS.join(", ")}`);
  const vault = vaultAddress();
  const to = target ? resolveShop(target) : ZERO;
  // RemovePhone names the phone in `amount` as a plain id, not as QOR.
  const amount = op === "RemovePhone" ? BigInt(qor) : parseEther(String(qor ?? 0));
  nonce ??= await vaultNonce();
  // Build the signed bytes locally (mirrors PocketVault.commandMessage) so a lying RPC can't choose what the
  // parent signs. Only the nonce comes from the RPC, and a wrong nonce just makes the signature useless.
  const message = commandMessage(vault, OPS.indexOf(op), to, amount, keyId, keccak256(data), nonce);
  const signature = toHex(pqcSign(secretKey, Buffer.from(message.slice(2), "hex")));
  const cmd = { op, target: to, amount: amount.toString(), nonce: nonce.toString(), keyId: String(keyId), pubkey, data, signature, signedBy: forged ? "random ML-DSA-87 key (forgery)" : keyId ? `phone ${keyId}` : "master key" };
  if (!save) return { cmd };
  mkdirSync(new URL("commands/", ROOT), { recursive: true });
  const file = new URL(`commands/${nonce}-${op}${forged ? "-forged" : ""}.json`, ROOT);
  writeFileSync(file, JSON.stringify(cmd, null, 2));
  return { cmd, file: file.pathname.replace(/^\/([A-Za-z]:)/, "$1") };
}

/** The agent's own account balance in QOR (it pays every fee). */
export async function agentBalance() {
  const b = await getJson(`/cosmos/bank/v1beta1/balances/${(await gas()).cosmos}`);
  return Number(b?.balances?.find((x) => x.denom === "uqor")?.amount ?? 0) / 1e6;
}

export async function vaultStatus() {
  const vault = vaultAddress(), a = abi();
  const read = (fn, args) => pub.readContract({ address: vault, abi: a, functionName: fn, args });
  const [balance, daily, left, frozen, nonce, bonus, bonusDay, today] = await Promise.all([
    pub.getBalance({ address: vault }), read("dailyAllowance"), read("leftToday"), read("frozen"), read("nonce"),
    read("bonus"), read("bonusDay"), read("today")]);
  const approved = {};
  for (const [name, addr] of Object.entries(shops())) approved[name] = await read("approvedShop", [addr]);
  const bonusToday = bonusDay === today ? bonus : 0n;
  return {
    vault, balance: formatEther(balance), dailyAllowance: formatEther(daily), bonusToday: formatEther(bonusToday),
    leftToday: formatEther(left), spentToday: formatEther(daily + bonusToday - left), frozen, nonce: String(nonce), approved,
    phones: await phoneList(),
  };
}

/** The vault's phone keys: id, name, active, and a short fingerprint of the key (as the parent page shows it). */
export async function phoneList() {
  const [names, hashes, active] = await pub.readContract({ address: vaultAddress(), abi: abi(), functionName: "phoneList" });
  return names.map((name, i) => ({ id: i + 1, name, fp: hashes[i].slice(2, 10), active: active[i] }));
}

/** The rules the chain holds for the vault owner's account and its linked keys. Read-only, needs no keys. */
export async function chainRules() {
  const owner = evmToQor(JSON.parse(readFileSync(DEPLOY, "utf8")).parent);
  const [r, auths] = await Promise.all([fetchSpendingRules({ rest: REST, address: owner }), fetchAuthenticators({ rest: REST, address: owner })]);
  return {
    owner,
    rules: r.rules.map((x) => ({ id: x.id, enabled: x.enabled, perTxQor: Number(x.perTxLimit) / 1e6, dailyQor: Number(x.dailyLimit) / 1e6, allowedEvmCalls: x.allowedEvmCalls ?? [] })),
    keys: auths.map((a) => {
      const exp = new Date(Number(a.expiryUnix) * 1000);
      return { label: a.label, scheme: a.scheme, permissions: a.permissions, expires: exp.toISOString(), state: a.revoked ? "revoked" : exp < new Date() ? "expired" : "active" };
    }),
  };
}

/** The ML-DSA-87 keypair for a phone's 32-byte seed (hex), as `add-phone` saves it. */
export function keyFromSeed(seedHex) {
  const h = String(seedHex ?? "").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error("a phone key must be 64 hex characters");
  return generatePqcKeypair(Uint8Array.from(Buffer.from(h, "hex")));
}

/** Which phone a key belongs to: its active phone id, or 0 when the vault doesn't know it. */
export async function phoneIdFor(publicKey) {
  const fp = keccak256(publicKey).slice(2, 10);
  return (await phoneList()).find((p) => p.active && p.fp === fp)?.id ?? 0;
}

/** Sign a command with a phone key (the website's demo parent) without saving a file, then relay it. */
export async function signAndRelay(keys, op, target, qor) {
  const keyId = await phoneIdFor(keys.publicKey);
  if (!keyId) return { ok: false, reason: "UnknownKey: this phone key isn't on the vault" };
  const { cmd } = await signCommand(keys.secretKey, op, target, qor, false, false, { keyId, pubkey: toHex(keys.publicKey) });
  return relay(cmd, { preflight: true });
}

/** AddPhone: a new phone key proves it holds its key (join message), then `signer` signs the command over it. */
export async function addPhoneCommand(name, signer, { keyId = 0, pubkey = "0x" } = {}) {
  if (!name || Buffer.byteLength(name) > 32) throw new Error("a phone name is 1 to 32 bytes");
  const seed = randomBytes(32), kp = generatePqcKeypair(seed), vault = vaultAddress(), nonce = await vaultNonce();
  const join = joinMessage(vault, keccak256(kp.publicKey), nonce);
  const newSig = pqcSign(kp.secretKey, Buffer.from(join.slice(2), "hex"));
  const data = encodeAbiParameters([{ type: "bytes" }, { type: "string" }, { type: "bytes" }], [toHex(kp.publicKey), name, toHex(newSig)]);
  const { cmd } = await signCommand(signer, "AddPhone", ZERO, 0, false, false, { keyId, pubkey, data, nonce });
  return { cmd, seed: seed.toString("hex"), fp: keccak256(kp.publicKey).slice(2, 10) };
}

/** The parent signs a command with the ML-DSA-87 key in parent.env and the agent relays it. Needs parent.env. */
export async function parentCommand(op, target, qor) {
  const { cmd } = await signCommand((await parent()).pqc.secretKey, op, target, qor, false);
  return relay(cmd);
}

const cmds = {
  async init() {
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    for (const f of [PARENT_ENV, AGENT_ENV]) if (existsSync(f)) throw new Error(`${f} already exists; not overwriting`);
    const shopKeys = ["GameShop", "BookShop", "FreeGems"].map((n) => [n, `0x${randomBytes(32).toString("hex")}`]);
    const parentMnemonic = generateMnemonic(256), pa = await deriveUnifiedAccount(parentMnemonic, 0);
    const write = (file, lines) => { writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 }); chmodSync(file, 0o600); };
    // In real use parent.env lives on the parent's own device, never next to the agent.
    write(PARENT_ENV, ["# PocketQ parent key. QoreChain diana TESTNET only. Keep it off the agent's machine.", `PARENT_MNEMONIC="${parentMnemonic}"`]);
    write(AGENT_ENV, [
      "# PocketQ agent side. QoreChain diana TESTNET only. Holds no parent key.",
      `PARENT_COSMOS=${pa.cosmos}`, `PARENT_EVM=${pa.evm}`,
      `GAS_MNEMONIC="${generateMnemonic(256)}"`,
      `AGENT_ED25519_KEY=${randomBytes(32).toString("hex")}`,
      ...shopKeys.map(([n, k]) => `SHOP_${n.toUpperCase()}_KEY=${k}`),
    ]);
    // FreeGems is the scam shop: it exists, but the parent never approves it.
    writeFileSync(SHOPS, JSON.stringify(Object.fromEntries(shopKeys.map(([n, k]) => [n, privateKeyToAccount(k).address])), null, 2) + "\n");
    await cmds.whoami();
    console.log("\nNext: fund the parent (the vault's money plus ~1 QOR for fees) and the gas wallet (~1 QOR)");
    console.log("at https://dashboard.qorechain.io/faucet (use the qor1 addresses), then: node pocketq.mjs balance");
  },
  async whoami() {
    const p = parentAddr(), g = await gas();
    console.log(`parent      ${p.cosmos}  ${p.evm}`);
    console.log(`agent key   ed25519 ${hex(agentKey().pk).slice(0, 16)}...`);
    console.log(`gas wallet  ${g.cosmos}`);
    for (const [n, a] of Object.entries(shops())) console.log(`shop        ${n.padEnd(10)} ${a}`);
  },
  async balance() {
    for (const [n, acc] of [["parent", parentAddr()], ["gas", await gas()]]) {
      const b = await getJson(`/cosmos/bank/v1beta1/balances/${acc.cosmos}`);
      console.log(`${n.padEnd(7)} ${acc.cosmos}  ${Number(b?.balances?.find((x) => x.denom === "uqor")?.amount ?? 0) / 1e6} QOR`);
    }
  },
  async register(who) {
    const acc = who === "gas" ? await gas() : await parent();
    const st = await fetchPqcStatus({ rest: REST, address: acc.cosmos });
    if (st.registered) { console.log(`${acc.cosmos}: ML-DSA-87 key already registered`); return; }
    const pop = signProofOfPossession({ chainId: CHAIN_ID, account: acc.cosmos, keypair: acc.pqc });
    const msg = buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop });
    const res = await broadcast(acc, [msg], "register ML-DSA-87 key", "classical");
    console.log(res.code === 0 ? `${acc.cosmos}: ML-DSA-87 key registered  ${EXPLORER}${res.transactionHash}` : `REFUSED code ${res.code}: ${res.rawLog}`);
    if (res.code) process.exitCode = 1;
  },
  async window(mode = "status") {
    const p = await parent();
    if (mode === "status") {
      const w = await evmWindowStatus({ rest: REST, address: p.cosmos });
      console.log(w.found ? `window ${w.live ? "live" : "not usable"}: ${w.remainingBlocks} blocks, ${w.remainingTxs} txs, ${w.remainingValue} uqor left` : "no window");
      return;
    }
    // "open": unscoped, sized for a deploy. "scoped": only the vault, 3 txs, 15 minutes.
    const scoped = mode === "scoped";
    const maxTxs = scoped ? 3n : 2n;
    const perTx = evmWindowCost({ gas: 3_000_000n, maxFeePerGas: 250_000_000_000n });
    const fund = BigInt(toUqor(process.env.POCKETQ_WINDOW_VALUE_QOR ?? "5"));
    const msg = openEvmWindowMsg({
      sender: p.cosmos, blocks: 600n, maxTxs, maxValue: perTx * maxTxs + fund,
      ...(scoped ? { allowedTargets: [vaultAddress()] } : {}),
    });
    const res = await broadcast(p, [msg], scoped ? "open scoped EVM window (vault only)" : "open EVM window");
    if (res.code) { console.log(`REFUSED code ${res.code}: ${res.rawLog}`); process.exitCode = 1; return; }
    await txEvents(res.transactionHash); // opening advances the EVM nonce: wait until it is in a block
    console.log(`window opened${scoped ? ` for ${vaultAddress()} only` : ""}: 600 blocks, ${maxTxs} txs  ${EXPLORER}${res.transactionHash}`);
  },
  // The agent's own scoped window (vault only). "status" or "open".
  async "agent-window"(mode = "status") {
    if (mode === "open") {
      const res = await openAgentWindow();
      if (res.code) { console.log(`REFUSED code ${res.code}: ${res.rawLog}`); process.exitCode = 1; return; }
      console.log(`agent window opened for ${vaultAddress()} only: ${AGENT_WINDOW.blocks} blocks, ${AGENT_WINDOW.maxTxs} txs, no value  ${EXPLORER}${res.transactionHash}`);
    }
    const w = await agentWindow();
    console.log(w.found ? `agent window (${w.address}) ${w.live ? "live" : "not usable"}: ${w.remainingBlocks} blocks, ${w.remainingTxs} txs, ${w.remainingValue} uqor left` : "agent window: none (node pocketq.mjs agent-window open)");
  },
  async deploy(daily = "1", fund = "3") {
    const p = await parent();
    const wallet = createWalletClient({ account: privateKeyToAccount(p.privateKey), chain: diana, transport: http() });
    const { abi: a, bytecode } = artifact();
    let hash;
    try { hash = await wallet.deployContract({ abi: a, bytecode, args: [p.evm, p.evm, parseEther(daily)], value: parseEther(fund), gas: 5_000_000n }); }
    catch (e) { throw new Error(`${e?.walk?.((c) => c?.details)?.details ?? e?.shortMessage ?? e}
  hint: open a window first ("node pocketq.mjs window open") and check the parent has ${fund} QOR plus fees`); }
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`deploy reverted: ${hash}`);
    writeFileSync(DEPLOY, JSON.stringify({ network: CHAIN_ID, vault: r.contractAddress, parent: p.evm, deployTx: hash }, null, 2) + "\n");
    console.log(`PocketVault ${r.contractAddress}  allowance ${daily} QOR/day, funded ${fund} QOR  tx ${hash}`);
  },
  // The parent's own EVM transfer through its window, e.g. topping up the vault.
  async pay(to, qor) {
    const p = await parent();
    const wallet = createWalletClient({ account: privateKeyToAccount(p.privateKey), chain: diana, transport: http() });
    const dest = to === "vault" ? vaultAddress() : resolveShop(to);
    try {
      const hash = await wallet.sendTransaction({ to: dest, value: parseEther(String(qor)), gas: 60_000n });
      const r = await pub.waitForTransactionReceipt({ hash });
      console.log(`  parent sends ${qor} QOR to ${to}: ${r.status === "success" ? "DONE" : "REVERTED"}  tx ${hash}`);
    } catch (e) {
      console.log(`  parent sends ${qor} QOR to ${to}: REFUSED BY THE CHAIN: ${e?.walk?.((c) => c?.details)?.details ?? e?.shortMessage ?? e}`);
      process.exitCode = 1;
    }
  },
  async link(hours = "24") {
    const p = await parent(), k = agentKey();
    const proof = signAuthenticatorLinkEd25519({ chainId: CHAIN_ID, account: p.cosmos, privateKey: k.sk });
    // The agent may only make EVM calls, only to the vault's buy() and command(),
    // and may move at most 0.01 QOR per call, 0.05 QOR per day of the parent's own
    // money: the allowance lives in the vault.
    const vault = vaultAddress().toLowerCase();
    const allowedEvmCalls = ["buy", "command"].map((fn) => `${vault}/${toFunctionSelector(abi().find((x) => x.name === fn))}`);
    const msgs = linkAuthenticatorMsgs({
      owner: p.cosmos, chainId: CHAIN_ID, ...proof, permissions: ["evm"],
      expiryUnix: Math.floor(Date.now() / 1000) + Number(hours) * 3600, label: "PocketQ agent",
      spendingRule: { id: "pocketq-agent", enabled: true, perTxLimit: toUqor("0.01"), dailyLimit: toUqor("0.05"), allowedDenoms: ["uqor"], allowedEvmCalls },
    });
    // msgs = [MsgUpdateSpendingRules, MsgRegisterAuthenticator]. Re-registering a linked key renews its expiry;
    // if the chain refuses that, fall back to replacing only the spending rule.
    const linked = (await fetchAuthNonce({ rest: REST, address: p.cosmos, pubkey: k.pk })).linked;
    let res;
    try { res = await broadcast(p, msgs, linked ? "renew PocketQ agent" : "link PocketQ agent"); }
    catch (e) { if (!linked) throw e; console.log(`  (renewal refused: ${String(e.message).slice(0, 160)}; updating the rule only)`); res = await broadcast(p, msgs.slice(0, 1), "update PocketQ agent rule"); }
    if (!res.code) await txEvents(res.transactionHash); // so the next command sees the link
    console.log(res.code === 0 ? `agent ${linked ? "renewed" : "linked"}: evm only, calls ${allowedEvmCalls.join(", ")}, 0.01 QOR/call, 0.05 QOR/day  ${EXPLORER}${res.transactionHash}` : `REFUSED code ${res.code}: ${res.rawLog}`);
    if (res.code) process.exitCode = 1;
  },
  async sign(op, target, qor) {
    const { cmd, file } = await signCommand((await parent()).pqc.secretKey, op, target, qor, false);
    console.log(`parent signed ${cmd.op} #${cmd.nonce} with ML-DSA-87 (${(cmd.signature.length - 2) / 2} bytes) -> ${file}`);
  },
  // The master key adds a phone key. The phone's 32-byte seed is saved to a file (never printed), with a
  // one-time link that sets the phone up: the seed rides in the link's #fragment, which browsers never send.
  async "add-phone"(...words) {
    const name = words.join(" ");
    const { cmd, seed, fp } = await addPhoneCommand(name, (await parent()).pqc.secretKey);
    const r = show(await relay(cmd), `add phone "${name}"`);
    if (!r.ok) return;
    const id = (await phoneList()).find((x) => x.fp === fp)?.id;
    mkdirSync(join(DIR, "phones"), { recursive: true, mode: 0o700 });
    const file = join(DIR, "phones", `${id}-${name.replace(/[^\w-]+/g, "_")}.key`);
    writeFileSync(file, `${seed}\n# phone ${id} "${name}". Set-up link (open once on that phone):\n# ${SITE}/parent.html#code=${seed}\n`, { mode: 0o600 });
    console.log(`  phone ${id} "${name}" (key ${fp}): its code and set-up link are in ${file}`);
  },
  async "remove-phone"(id) {
    show(await relay((await signCommand((await parent()).pqc.secretKey, "RemovePhone", null, String(id), false, false)).cmd), `remove phone ${id}`);
  },
  async phones() {
    for (const x of await phoneList()) console.log(`  ${x.id}  ${x.active ? "active " : "removed"}  ${x.fp}  ${x.name}`);
  },
  async forge(op, target, qor) {
    const { cmd, file } = await signCommand(generatePqcKeypair().secretKey, op, target, qor, true);
    console.log(`forged ${cmd.op} #${cmd.nonce} with a random ML-DSA-87 key -> ${file}`);
  },
  async relay(file) { show(await relay(JSON.parse(readFileSync(file, "utf8"))), `relay ${file}`); },
  async buy(shop, qor, ...item) { show(await buy(shop, qor, item.join(" ") || "something"), `buy ${qor} QOR at ${shop}`); },
  async steal(to, qor) { show(await agentEvm({ to: resolveShop(to), value: parseEther(String(qor)), gasLimit: 100_000, label: "direct send" }), `send ${qor} QOR of the parent's money to ${to}`); },
  // Read-only, needs no keys: anyone can check the deployed vault and the rules the chain holds for its agent.
  async status() {
    console.log(JSON.stringify(await vaultStatus(), null, 2));
    const c = await chainRules();
    console.log(`parent account ${c.owner}`);
    for (const x of c.rules) {
      console.log(`  chain rule "${x.id}" ${x.enabled ? "on" : "off"}: per tx ${x.perTxQor} QOR, per day ${x.dailyQor} QOR`);
      for (const call of x.allowedEvmCalls) console.log(`    agent may call ${call}`);
    }
    for (const k of c.keys) console.log(`  linked key "${k.label}" (${k.scheme}): ${k.state.toUpperCase() === "ACTIVE" ? "active" : k.state.toUpperCase()}, may: ${k.permissions.join(",")}, expires ${k.expires.slice(0, 16)}Z`);
  },
  async revoke() {
    const p = await parent(), k = agentKey();
    const res = await broadcast(p, [revokeAuthenticatorMsg({ owner: p.cosmos, scheme: "ed25519", pubkey: k.pk })], "revoke PocketQ agent");
    console.log(res.code === 0 ? `agent revoked  ${EXPLORER}${res.transactionHash}` : `REFUSED code ${res.code}: ${res.rawLog}`);
    if (res.code) process.exitCode = 1;
  },
};

if (process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmds[cmd]) {
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
    process.exit(cmd ? 1 : 0);
  }
  cmds[cmd](...args)
    .catch((e) => { console.error(`error: ${vaultError(e?.shortMessage ?? e?.message ?? e)}`); process.exitCode = 1; })
    // An RPC client left open after a failed broadcast can keep Node alive: exit once the command is done.
    .finally(() => process.exit());
}
