// parent-signer.mjs - a parent's phone key, small enough to run in a phone's browser.
// web/parent.html bundles it (npm run bundle -> web/parent.js). The key never leaves the device that signs:
// the page sends only the signed command and the public key, and the vault checks the ML-DSA-87 signature on chain.
// test/parent-signer.test.mjs checks it against the QoreChain SDK and pocketq.mjs byte for byte.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { encodePacked, encodeAbiParameters, parseEther, toHex, hexToBytes, keccak256 } from "viem";

/** Same order as PocketVault.Op (and OPS in pocketq.mjs). */
export const OPS = ["AddShop", "RemoveShop", "SetAllowance", "Bonus", "Freeze", "Unfreeze", "Withdraw", "AddPhone", "RemovePhone"];
const ZERO = "0x0000000000000000000000000000000000000000";

/** PocketVault.commandMessage, computed off chain: what a parent key signs. */
export const commandMessage = (chainId, vault, op, target, amount, keyId, dataHash, nonce) => encodePacked(
  ["string", "uint256", "address", "uint8", "address", "uint256", "uint256", "bytes32", "uint256"],
  ["PocketQ:command:v2", BigInt(chainId), vault, op, target, amount, BigInt(keyId), dataHash, BigInt(nonce)]);

/** PocketVault.joinMessage: what a new phone key signs to prove it holds the key. */
export const joinMessage = (chainId, vault, keyHash, nonce) => encodePacked(
  ["string", "uint256", "address", "bytes32", "uint256"], ["PocketQ:join:v2", BigInt(chainId), vault, keyHash, BigInt(nonce)]);

/** The ML-DSA-87 keypair for a 32-byte seed in hex (a phone's secret code). */
export function keysFromSeed(seedHex) {
  const h = String(seedHex ?? "").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error("The code must be 64 characters (0-9, a-f).");
  return ml_dsa87.keygen(hexToBytes(`0x${h}`));
}

/** A short, stable name for a public key; the vault's phoneList gives the same 8 characters. */
export const fingerprint = (publicKey) => keccak256(publicKey).slice(2, 10);

const sign = (msg, secretKey) => toHex(ml_dsa87.sign(hexToBytes(msg), secretKey, { extraEntropy: false }));

/**
 * Sign one vault command with a phone key. `state` is what /api/state returns ({vault, chainId, nonce});
 * a wrong nonce just makes the signature useless. Deterministic, like the SDK's pqcSign.
 */
export function signCommand(keys, { chainId, vault, nonce }, keyId, op, target = ZERO, qor = "0", data = "0x") {
  const opIndex = OPS.indexOf(op);
  if (opIndex < 0) throw new Error(`unknown command ${op}`);
  // RemovePhone names the phone in `amount` as a plain id, not as QOR.
  const amount = op === "RemovePhone" ? BigInt(qor) : parseEther(String(qor));
  const signature = sign(commandMessage(chainId, vault, opIndex, target, amount, keyId, keccak256(data), nonce), keys.secretKey);
  return { op, target, amount: amount.toString(), nonce: String(nonce), keyId: String(keyId), pubkey: toHex(keys.publicKey), data, signature };
}

/** AddPhone: make a new phone key, have it prove it holds the key, and sign the command with this phone's key. */
export function addPhoneCommand(keys, state, keyId, name, newSeed) {
  const fresh = ml_dsa87.keygen(newSeed);
  const proof = sign(joinMessage(state.chainId, state.vault, keccak256(fresh.publicKey), state.nonce), fresh.secretKey);
  const data = encodeAbiParameters([{ type: "bytes" }, { type: "string" }, { type: "bytes" }], [toHex(fresh.publicKey), name, proof]);
  return { cmd: signCommand(keys, state, keyId, "AddPhone", ZERO, "0", data), seed: toHex(newSeed).slice(2) };
}
