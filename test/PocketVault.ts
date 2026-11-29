import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { network } from "hardhat";
import { encodePacked, keccak256, parseEther, type Address, type Hex } from "viem";

const PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS = "0x0000000000000000000000000000000000000a02";
const KEY = "0xc0ffee";
const Op = { AddShop: 0, RemoveShop: 1, SetAllowance: 2, Bonus: 3, Freeze: 4, Unfreeze: 5, Withdraw: 6 } as const;

describe("PocketVault", async () => {
  const { viem } = await network.create();
  const test = await viem.getTestClient();
  const pub = await viem.getPublicClient();
  const [deployer, agent, parentAcct, kid, shop, scammer] = await viem.getWalletClients();
  const parent = parentAcct.account.address;

  // Mock precompile code at the QoreChain addresses (Hardhat's EVM has none).
  const mock = await viem.deployContract("MockPqc");
  const code = (await pub.getCode({ address: mock.address }))!;
  await test.setCode({ address: PQC_VERIFY, bytecode: code });
  await test.setCode({ address: PQC_KEYS, bytecode: code });

  let vault: Awaited<ReturnType<typeof deploy>>;
  const deploy = () => viem.deployContract("PocketVault", [parent, agent.account.address, parseEther("1")], { value: parseEther("10") });

  // The mock accepts keccak256("ok", key, message) as the parent's signature.
  const sign = async (op: number, target: Address, amount: bigint): Promise<Hex> => {
    const n = await vault.read.nonce();
    const msg = await vault.read.commandMessage([op, target, amount, n]);
    return keccak256(encodePacked(["string", "bytes", "bytes"], ["ok", KEY, msg]));
  };
  const cmd = async (op: number, target: Address, amount: bigint) =>
    vault.write.command([op, target, amount, await sign(op, target, amount)]);
  const asAgent = { account: agent.account };
  const bal = (a: Address) => pub.getBalance({ address: a });

  beforeEach(async () => {
    vault = await deploy();
    await cmd(Op.AddShop, shop.account.address, 0n);
  });

  it("agent buys from an approved shop within the allowance", async () => {
    const before = await bal(shop.account.address);
    await vault.write.buy([shop.account.address, parseEther("0.4"), "comic book"], asAgent);
    assert.equal((await bal(shop.account.address)) - before, parseEther("0.4"));
    assert.equal(await vault.read.leftToday(), parseEther("0.6"));
  });

  it("refuses a shop the parent never approved", async () => {
    await viem.assertions.revertWithCustomError(
      vault.write.buy([scammer.account.address, parseEther("0.1"), "free robux"], asAgent), vault, "ShopNotApproved");
  });

  it("refuses more than today's allowance, and resets the next day", async () => {
    await vault.write.buy([shop.account.address, parseEther("0.7"), "game"], asAgent);
    await viem.assertions.revertWithCustomError(
      vault.write.buy([shop.account.address, parseEther("0.5"), "skin"], asAgent), vault, "OverAllowance");
    await test.increaseTime({ seconds: 86400 });
    await test.mine({ blocks: 1 });
    await vault.write.buy([shop.account.address, parseEther("0.5"), "skin"], asAgent);
  });

  it("only the agent's account may buy", async () => {
    await viem.assertions.revertWithCustomError(
      vault.write.buy([shop.account.address, 1n, "x"], { account: kid.account }), vault, "NotSpender");
  });

  it("a forged parent command is refused", async () => {
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.SetAllowance, shop.account.address, parseEther("50"), "0xdeadbeef"], { account: kid.account }),
      vault, "BadParentSignature");
  });

  it("a signed bonus raises today's limit only", async () => {
    await cmd(Op.Bonus, shop.account.address, parseEther("2"));
    assert.equal(await vault.read.leftToday(), parseEther("3"));
    await test.increaseTime({ seconds: 86400 });
    await test.mine({ blocks: 1 });
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a signed command works once (no replay)", async () => {
    const sig = await sign(Op.SetAllowance, shop.account.address, parseEther("5"));
    await vault.write.command([Op.SetAllowance, shop.account.address, parseEther("5"), sig]);
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.SetAllowance, shop.account.address, parseEther("5"), sig]), vault, "BadParentSignature");
  });

  it("the signature is bound to the op, shop and amount", async () => {
    const sig = await sign(Op.AddShop, shop.account.address, 0n);
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.AddShop, scammer.account.address, 0n, sig]), vault, "BadParentSignature");
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.SetAllowance, shop.account.address, 0n, sig]), vault, "BadParentSignature");
  });

  it("freeze is a kill switch; unfreeze restores", async () => {
    await cmd(Op.Freeze, shop.account.address, 0n);
    await viem.assertions.revertWithCustomError(
      vault.write.buy([shop.account.address, 1n, "x"], asAgent), vault, "Frozen");
    await cmd(Op.Unfreeze, shop.account.address, 0n);
    await vault.write.buy([shop.account.address, 1n, "x"], asAgent);
  });

  it("a removed shop is refused", async () => {
    await cmd(Op.RemoveShop, shop.account.address, 0n);
    await viem.assertions.revertWithCustomError(
      vault.write.buy([shop.account.address, 1n, "x"], asAgent), vault, "ShopNotApproved");
  });

  it("withdraw sends to the address the parent signed", async () => {
    const before = await bal(parent);
    await cmd(Op.Withdraw, parent, parseEther("3"));
    assert.equal((await bal(parent)) - before, parseEther("3"));
  });

  it("commands need the parent's key registered and proven", async () => {
    await test.setStorageAt({ address: PQC_KEYS, index: 0, value: `0x${"0".repeat(63)}1` });
    await viem.assertions.revertWithCustomError(cmd(Op.Freeze, shop.account.address, 0n), vault, "ParentKeyNotRegistered");
    await test.setStorageAt({ address: PQC_KEYS, index: 0, value: `0x${"0".repeat(64)}` });
    await test.setStorageAt({ address: PQC_KEYS, index: 1, value: `0x${"0".repeat(63)}1` });
    await viem.assertions.revertWithCustomError(cmd(Op.Freeze, shop.account.address, 0n), vault, "ParentKeyNotProven");
    await test.setStorageAt({ address: PQC_KEYS, index: 1, value: `0x${"0".repeat(64)}` });
  });
});

describe("PocketVault attacks", async () => {
  const { viem } = await network.create();
  const test = await viem.getTestClient();
  const pub = await viem.getPublicClient();
  const [, agent, parentAcct, kid, shop] = await viem.getWalletClients();
  const parent = parentAcct.account.address;
  const mock = await viem.deployContract("MockPqc");
  const code = (await pub.getCode({ address: mock.address }))!;
  await test.setCode({ address: PQC_VERIFY, bytecode: code });
  await test.setCode({ address: PQC_KEYS, bytecode: code });
  const asAgent = { account: agent.account };
  const deploy = () => viem.deployContract("PocketVault", [parent, agent.account.address, parseEther("1")], { value: parseEther("10") });
  const sigFor = async (v: Awaited<ReturnType<typeof deploy>>, op: number, target: Address, amount: bigint) =>
    keccak256(encodePacked(["string", "bytes", "bytes"], ["ok", KEY, await v.read.commandMessage([op, target, amount, await v.read.nonce()])]));

  it("a re-entering approved shop cannot double-spend the allowance", async () => {
    const vault = await deploy();
    const evil = await viem.deployContract("EvilShop", [vault.address]);
    await vault.write.command([Op.AddShop, evil.address, 0n, await sigFor(vault, Op.AddShop, evil.address, 0n)]);
    // The shop's re-entry is not the spender, so the whole buy reverts.
    await assert.rejects(vault.write.buy([evil.address, parseEther("0.5"), "x"], asAgent));
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a shop that refuses payment can't eat the allowance", async () => {
    const vault = await deploy();
    const evil = await viem.deployContract("EvilShop", [vault.address]);
    await evil.write.setRefuse([true]);
    await vault.write.command([Op.AddShop, evil.address, 0n, await sigFor(vault, Op.AddShop, evil.address, 0n)]);
    await viem.assertions.revertWithCustomError(vault.write.buy([evil.address, parseEther("0.5"), "x"], asAgent), vault, "TransferFailed");
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a parent signature for one vault is useless on another", async () => {
    const a = await deploy(), b = await deploy();
    const sig = await sigFor(a, Op.SetAllowance, shop.account.address, parseEther("9"));
    await viem.assertions.revertWithCustomError(
      b.write.command([Op.SetAllowance, shop.account.address, parseEther("9"), sig], { account: kid.account }), b, "BadParentSignature");
  });

  it("an out-of-range op is refused", async () => {
    const vault = await deploy();
    await assert.rejects(vault.write.command([7, shop.account.address, 0n, "0x"]));
    await assert.rejects(vault.write.command([255, shop.account.address, 0n, "0x"]));
  });

  it("the kid can't buy directly, and a zero-amount buy changes nothing", async () => {
    const vault = await deploy();
    await vault.write.command([Op.AddShop, shop.account.address, 0n, await sigFor(vault, Op.AddShop, shop.account.address, 0n)]);
    await viem.assertions.revertWithCustomError(vault.write.buy([shop.account.address, 1n, "x"], { account: kid.account }), vault, "NotSpender");
    await vault.write.buy([shop.account.address, 0n, "nothing"], asAgent);
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a bonus doesn't stack across days or carry over", async () => {
    const vault = await deploy();
    await vault.write.command([Op.Bonus, shop.account.address, parseEther("2"), await sigFor(vault, Op.Bonus, shop.account.address, parseEther("2"))]);
    await vault.write.command([Op.Bonus, shop.account.address, parseEther("2"), await sigFor(vault, Op.Bonus, shop.account.address, parseEther("2"))]);
    assert.equal(await vault.read.leftToday(), parseEther("3")); // replaced, not added
  });
});
