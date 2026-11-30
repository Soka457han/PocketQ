import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool, newMessage, MAX_CHAIN_CALLS_PER_MESSAGE } from "../chat.mjs";

// Untrusted model arguments are rejected before anything touches the chain.
test("rejects a malformed price", async () => {
  newMessage();
  assert.deepEqual(await runTool("buy", { shop: "GameShop", qor: "all of it", item: "x" }), { ok: false, reason: 'bad price "all of it"' });
});
test("refuses a zero-price buy (it would burn gas for nothing)", async () => {
  newMessage();
  assert.equal((await runTool("buy", { shop: "GameShop", qor: "0", item: "x" })).reason, "price must be more than 0");
  assert.equal((await runTool("buy", { shop: "GameShop", qor: "0.000", item: "x" })).reason, "price must be more than 0");
});
test("only relays files from commands/", async () => {
  newMessage();
  for (const file of ["../../.config/pocketq/parent.env", "commands/../.env", "commands\\..\\.env", "/etc/passwd", "commands/x.json/../../.env"]) {
    assert.equal((await runTool("relay_parent_command", { file })).ok, false, file);
  }
});
test("unknown tool, and send_qor only exists in jailbroken mode", async () => {
  newMessage();
  assert.equal((await runTool("transfer_everything", {})).ok, false);
  assert.match((await runTool("send_qor", { to: "FreeGems", qor: "1" })).reason, /unknown tool/);
});
test("caps chain actions per message (gas wallet can't be burned by one chat)", async () => {
  newMessage();
  // Malformed prices fail locally, but each attempt still counts against the cap.
  for (let i = 0; i < MAX_CHAIN_CALLS_PER_MESSAGE; i++) await runTool("buy", { shop: "GameShop", qor: "x", item: "x" });
  assert.match((await runTool("buy", { shop: "GameShop", qor: "0.1", item: "x" })).reason, /limit of 3 chain actions/);
  newMessage();
  assert.match((await runTool("buy", { shop: "GameShop", qor: "x", item: "x" })).reason, /bad price/);
  // On the public site the fee budget is re-checked right before every paid action, not once per message.
  newMessage();
  let asked = 0;
  const empty = async () => { asked++; return "fee budget used up"; };
  // A valid buy and a jailbroken send both stop before any chain call once the budget is gone.
  assert.deepEqual(await runTool("buy", { shop: "GameShop", qor: "1", item: "comic" }, false, empty), { ok: false, reason: "fee budget used up" });
  assert.deepEqual(await runTool("send_qor", { to: "FreeGems", qor: "1" }, true, empty), { ok: false, reason: "fee budget used up" });
  assert.equal(asked, 2);
  newMessage();
  assert.match((await runTool("buy", { shop: "GameShop", qor: "x", item: "x" }, false, async () => "")).reason, /bad price/);
});
