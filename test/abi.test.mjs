import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

// abi.json is what the Vercel site uses; it must match the compiled contract.
test("abi.json matches the compiled PocketVault", () => {
  const compiled = JSON.parse(readFileSync(new URL("../artifacts/contracts/PocketVault.sol/PocketVault.json", import.meta.url), "utf8")).abi;
  const committed = JSON.parse(readFileSync(new URL("../abi.json", import.meta.url), "utf8"));
  assert.deepEqual(committed, compiled);
});
