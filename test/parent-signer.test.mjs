import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { generatePqcKeypair, pqcSign, pqcVerify } from "@qorechain/sdk";
import { hexToBytes, keccak256, decodeAbiParameters } from "viem";
import { keysFromSeed, signCommand, addPhoneCommand, commandMessage, joinMessage, fingerprint, OPS as PAGE_OPS } from "../parent-signer.mjs";
import { commandMessage as cliMessage, joinMessage as cliJoin, OPS, keyFromSeed } from "../pocketq.mjs";

// The parent page signs in the browser with @noble/post-quantum directly. If its bytes ever drifted from
// the SDK (and so from what the chain checks), every tap on a parent's phone would be refused.
const seed = randomBytes(32).toString("hex");
const vault = "0x1b6bb5b68447b5320fe647f27519777440659012";
const shop = "0x25110325b1A70e5DA88690be1824d293E8b0e44E";
const state = { chainId: 9800, vault, nonce: "8" };

test("same ops and same signed messages as the CLI", () => {
  assert.deepEqual(PAGE_OPS, OPS);
  const h = keccak256("0x");
  assert.equal(commandMessage(9800, vault, 0, shop, 10n ** 18n, 2, h, 8), cliMessage(vault, 0, shop, 10n ** 18n, 2, h, 8n));
  assert.equal(joinMessage(9800, vault, h, 8), cliJoin(vault, h, 8n));
});

test("same key from the seed as the SDK", () => {
  const page = keysFromSeed(seed), sdk = keyFromSeed(seed);
  assert.deepEqual(page.publicKey, sdk.publicKey);
  assert.deepEqual(page.secretKey, sdk.secretKey);
});

test("the page's signature is byte-identical to the SDK's and verifies", () => {
  const keys = keysFromSeed(seed);
  const cmd = signCommand(keys, state, 2, "AddShop", shop, "0");
  const msg = hexToBytes(commandMessage(9800, vault, 0, shop, 0n, 2, keccak256("0x"), 8));
  assert.equal(cmd.signature, `0x${Buffer.from(pqcSign(generatePqcKeypair(Buffer.from(seed, "hex")).secretKey, msg)).toString("hex")}`);
  assert.ok(pqcVerify(keys.publicKey, msg, hexToBytes(cmd.signature)));
  assert.equal(hexToBytes(cmd.signature).length, 4627);
  assert.equal(cmd.keyId, "2");
});

test("adding a phone: the new key proves it holds itself, and the command covers that proof", () => {
  const keys = keysFromSeed(seed), newSeed = randomBytes(32);
  const { cmd, seed: shared } = addPhoneCommand(keys, state, 1, "Dad's phone", newSeed);
  assert.equal(shared, newSeed.toString("hex"));
  const [newKey, name, proof] = decodeAbiParameters([{ type: "bytes" }, { type: "string" }, { type: "bytes" }], cmd.data);
  assert.equal(name, "Dad's phone");
  assert.equal(fingerprint(hexToBytes(newKey)), fingerprint(keysFromSeed(shared).publicKey));
  assert.ok(pqcVerify(hexToBytes(newKey), hexToBytes(joinMessage(9800, vault, keccak256(newKey), 8)), hexToBytes(proof)));
  const msg = hexToBytes(commandMessage(9800, vault, 7, "0x0000000000000000000000000000000000000000", 0n, 1, keccak256(cmd.data), 8));
  assert.ok(pqcVerify(keys.publicKey, msg, hexToBytes(cmd.signature)));
});

test("RemovePhone carries the phone id as a plain number", () => {
  assert.equal(signCommand(keysFromSeed(seed), state, 1, "RemovePhone", undefined, "3").amount, "3");
});

test("rejects a malformed code and an unknown command", () => {
  assert.throws(() => keysFromSeed("not a key"), /64 characters/);
  assert.throws(() => signCommand(keysFromSeed(seed), state, 1, "Steal"), /unknown command/);
});
