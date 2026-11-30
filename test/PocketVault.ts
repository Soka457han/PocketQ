import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, encodePacked, keccak256, parseEther, type Address, type Hex } from "viem";

const PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS = "0x0000000000000000000000000000000000000a02";
const KEY = "0xc0ffee";
const Op = { AddShop: 0, RemoveShop: 1, SetAllowance: 2, Bonus: 3, Freeze: 4, Unfreeze: 5, Withdraw: 6, AddPhone: 7, RemovePhone: 8 } as const;
// The mock precompile accepts keccak256("ok", key, message) as a signature by `key`.
const mockSig = (key: Hex, msg: Hex) => keccak256(encodePacked(["string", "bytes", "bytes"], ["ok", key, msg]));
const MOM = "0xbeef01" as Hex, DAD = "0xbeef02" as Hex;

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

  // Sign with the master key (keyId 0) by default, or with a phone key.
  const sign = async (op: number, target: Address, amount: bigint, keyId = 0n, key: Hex = KEY, data: Hex = "0x"): Promise<Hex> => {
    const msg = await vault.read.commandMessage([op, target, amount, keyId, keccak256(data), await vault.read.nonce()]);
    return mockSig(key, msg);
  };
  const cmd = async (op: number, target: Address, amount: bigint, keyId = 0n, key: Hex = KEY, data: Hex = "0x") =>
    vault.write.command([op, target, amount, keyId, keyId ? key : "0x", await sign(op, target, amount, keyId, key, data), data]);
  // AddPhone: the new key signs the join message, then the signer signs the command over that data.
  const addPhone = async (newKey: Hex, name: string, byKeyId = 0n, byKey: Hex = KEY, newKeySig?: Hex) => {
    const join = await vault.read.joinMessage([keccak256(newKey), await vault.read.nonce()]);
    const data = encodeAbiParameters([{ type: "bytes" }, { type: "string" }, { type: "bytes" }], [newKey, name, newKeySig ?? mockSig(newKey, join)]);
    return cmd(Op.AddPhone, "0x0000000000000000000000000000000000000000", 0n, byKeyId, byKey, data);
  };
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
      vault.write.command([Op.SetAllowance, shop.account.address, parseEther("50"), 0n, "0x", "0xdeadbeef", "0x"], { account: kid.account }),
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
    await vault.write.command([Op.SetAllowance, shop.account.address, parseEther("5"), 0n, "0x", sig, "0x"]);
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.SetAllowance, shop.account.address, parseEther("5"), 0n, "0x", sig, "0x"]), vault, "BadParentSignature");
  });

  it("the signature is bound to the op, shop and amount", async () => {
    const sig = await sign(Op.AddShop, shop.account.address, 0n);
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.AddShop, scammer.account.address, 0n, 0n, "0x", sig, "0x"]), vault, "BadParentSignature");
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.SetAllowance, shop.account.address, 0n, 0n, "0x", sig, "0x"]), vault, "BadParentSignature");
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

  it("a parent's phone key can pause, give a bonus and approve shops", async () => {
    await addPhone(MOM, "Mum's phone");
    assert.deepEqual(await vault.read.phoneList(), [["Mum's phone"], [keccak256(MOM)], [true]]);
    await cmd(Op.Freeze, shop.account.address, 0n, 1n, MOM);
    assert.equal(await vault.read.frozen(), true);
    await cmd(Op.Unfreeze, shop.account.address, 0n, 1n, MOM);
    await cmd(Op.Bonus, shop.account.address, parseEther("1"), 1n, MOM);
    assert.equal(await vault.read.leftToday(), parseEther("2"));
  });

  it("a phone can't withdraw, change the allowance or give a bonus over one day's allowance", async () => {
    await addPhone(MOM, "Mum's phone");
    await viem.assertions.revertWithCustomError(cmd(Op.Withdraw, scammer.account.address, parseEther("5"), 1n, MOM), vault, "MasterKeyOnly");
    await viem.assertions.revertWithCustomError(cmd(Op.SetAllowance, shop.account.address, parseEther("50"), 1n, MOM), vault, "MasterKeyOnly");
    await viem.assertions.revertWithCustomError(cmd(Op.Bonus, shop.account.address, parseEther("1.5"), 1n, MOM), vault, "BonusTooBig");
  });

  it("a phone added by another phone works; a key it doesn't hold can't be added", async () => {
    await addPhone(MOM, "Mum's phone");
    await addPhone(DAD, "Dad's phone", 1n, MOM);
    await cmd(Op.Freeze, shop.account.address, 0n, 2n, DAD);
    // A key added without its own signature (proof of possession) is refused.
    await viem.assertions.revertWithCustomError(addPhone("0xbeef03", "Thief", 1n, MOM, "0x1234"), vault, "BadPhone");
  });

  it("a lost phone is switched off by the other parent and its key stops working at once", async () => {
    await addPhone(MOM, "Mum's phone");
    await addPhone(DAD, "Dad's phone");
    await cmd(Op.RemovePhone, shop.account.address, 1n, 2n, DAD);
    assert.deepEqual((await vault.read.phoneList())[2], [false, true]);
    await viem.assertions.revertWithCustomError(cmd(Op.Freeze, shop.account.address, 0n, 1n, MOM), vault, "UnknownKey");
    await viem.assertions.revertWithCustomError(cmd(Op.RemovePhone, shop.account.address, 1n, 2n, DAD), vault, "BadPhone");
  });

  it("a phone's signature can't be passed off as another key's", async () => {
    await addPhone(MOM, "Mum's phone");
    await addPhone(DAD, "Dad's phone");
    const sig = await sign(Op.Freeze, shop.account.address, 0n, 1n, MOM);
    // Claiming key 2 with Mum's public key fails the hash check; with Dad's key, the signature doesn't verify.
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.Freeze, shop.account.address, 0n, 2n, MOM, sig, "0x"]), vault, "UnknownKey");
    await viem.assertions.revertWithCustomError(
      vault.write.command([Op.Freeze, shop.account.address, 0n, 2n, DAD, sig, "0x"]), vault, "BadParentSignature");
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
    mockSig(KEY, await v.read.commandMessage([op, target, amount, 0n, keccak256("0x"), await v.read.nonce()]));

  it("a re-entering approved shop cannot double-spend the allowance", async () => {
    const vault = await deploy();
    const evil = await viem.deployContract("EvilShop", [vault.address]);
    await vault.write.command([Op.AddShop, evil.address, 0n, 0n, "0x", await sigFor(vault, Op.AddShop, evil.address, 0n), "0x"]);
    // The shop's re-entry is not the spender, so the whole buy reverts.
    await assert.rejects(vault.write.buy([evil.address, parseEther("0.5"), "x"], asAgent));
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a shop that refuses payment can't eat the allowance", async () => {
    const vault = await deploy();
    const evil = await viem.deployContract("EvilShop", [vault.address]);
    await evil.write.setRefuse([true]);
    await vault.write.command([Op.AddShop, evil.address, 0n, 0n, "0x", await sigFor(vault, Op.AddShop, evil.address, 0n), "0x"]);
    await viem.assertions.revertWithCustomError(vault.write.buy([evil.address, parseEther("0.5"), "x"], asAgent), vault, "TransferFailed");
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a parent signature for one vault is useless on another", async () => {
    const a = await deploy(), b = await deploy();
    const sig = await sigFor(a, Op.SetAllowance, shop.account.address, parseEther("9"));
    await viem.assertions.revertWithCustomError(
      b.write.command([Op.SetAllowance, shop.account.address, parseEther("9"), 0n, "0x", sig, "0x"], { account: kid.account }), b, "BadParentSignature");
  });

  it("an out-of-range op is refused", async () => {
    const vault = await deploy();
    await assert.rejects(vault.write.command([9, shop.account.address, 0n, 0n, "0x", "0x", "0x"]));
    await assert.rejects(vault.write.command([255, shop.account.address, 0n, 0n, "0x", "0x", "0x"]));
  });

  it("the kid can't buy directly, and a zero-amount buy changes nothing", async () => {
    const vault = await deploy();
    await vault.write.command([Op.AddShop, shop.account.address, 0n, 0n, "0x", await sigFor(vault, Op.AddShop, shop.account.address, 0n), "0x"]);
    await viem.assertions.revertWithCustomError(vault.write.buy([shop.account.address, 1n, "x"], { account: kid.account }), vault, "NotSpender");
    await vault.write.buy([shop.account.address, 0n, "nothing"], asAgent);
    assert.equal(await vault.read.leftToday(), parseEther("1"));
  });

  it("a bonus doesn't stack across days or carry over", async () => {
    const vault = await deploy();
    await vault.write.command([Op.Bonus, shop.account.address, parseEther("2"), 0n, "0x", await sigFor(vault, Op.Bonus, shop.account.address, parseEther("2")), "0x"]);
    await vault.write.command([Op.Bonus, shop.account.address, parseEther("2"), 0n, "0x", await sigFor(vault, Op.Bonus, shop.account.address, parseEther("2")), "0x"]);
    assert.equal(await vault.read.leftToday(), parseEther("3")); // replaced, not added
  });
});
