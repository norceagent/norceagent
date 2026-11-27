const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6);
const DAY = 86400;

async function setup() {
  const [a, b, c, outsider, alice, bob] = await ethers.getSigners();
  const usdg = await (await ethers.getContractFactory("MockToken")).deploy("USDG", 6);
  const tf = await (await ethers.getContractFactory("NorceTreasuryFactory")).deploy(usdg);
  await tf.create("Team", [a.address, b.address, c.address], 2);
  const t = await ethers.getContractAt("NorceTreasury", (await tf.treasuriesOf(a.address))[0]);
  await usdg.mint(t, U(10_000));
  const iface = t.interface;
  return { a, b, c, outsider, alice, bob, usdg, tf, t, iface };
}

async function passed(t, signers, target, data, note = "") {
  const id = await t.proposalCount();
  await t.connect(signers[0]).propose(target, 0, data, 7 * DAY, note);
  for (const s of signers.slice(1)) await t.connect(s).approve(id);
  await t.connect(signers[0]).execute(id);
  return id;
}

describe("NorceTreasury", () => {
  it("needs the threshold of owners before anything moves", async () => {
    const { a, b, alice, usdg, t } = await setup();
    const data = usdg.interface.encodeFunctionData("transfer", [alice.address, U(100)]);
    await t.connect(a).propose(usdg, 0, data, DAY, "Pay Alice");
    await expect(t.connect(a).execute(0)).to.be.revertedWithCustomError(t, "NotReady");
    await expect(t.connect(a).approve(0)).to.be.revertedWithCustomError(t, "AlreadyApproved");
    await t.connect(b).approve(0);
    await t.connect(b).execute(0);
    expect(await usdg.balanceOf(alice)).to.equal(U(100));
    await expect(t.connect(a).execute(0)).to.be.revertedWithCustomError(t, "BadProposal");
  });

  it("outsiders cannot propose, approve or execute; expired proposals die", async () => {
    const { a, outsider, usdg, t } = await setup();
    await expect(t.connect(outsider).propose(usdg, 0, "0x", DAY, "")).to.be.revertedWithCustomError(t, "NotOwner");
    await t.connect(a).propose(usdg, 0, "0x", DAY, "");
    await expect(t.connect(outsider).approve(0)).to.be.revertedWithCustomError(t, "NotOwner");
    await time.increase(DAY + 1);
    await expect(t.connect(a).approve(0)).to.be.revertedWithCustomError(t, "BadProposal");
  });

  it("revoking and owner changes recount approvals", async () => {
    const { a, b, c, iface, t } = await setup();
    await t.connect(a).propose(t, 0, iface.encodeFunctionData("setOwners", [[a.address, b.address], 1]), DAY, "");
    await t.connect(a).revoke(0);
    await expect(t.connect(b).execute(0)).to.be.revertedWithCustomError(t, "NotReady");
    await t.connect(a).approve(0);
    await t.connect(c).approve(0);
    await t.connect(c).execute(0);
    expect(await t.owners()).to.deep.equal([a.address, b.address]);
    expect(await t.threshold()).to.equal(1);
    expect(await t.isOwner(c.address)).to.equal(false);
  });

  it("owner and payroll changes only happen through a proposal", async () => {
    const { a, alice, t } = await setup();
    await expect(t.connect(a).setOwners([a.address], 1)).to.be.revertedWithCustomError(t, "NotSelf");
    await expect(t.connect(a).setPayee(0, alice.address, U(1), DAY, 0, true)).to.be.revertedWithCustomError(t, "NotSelf");
  });

  it("payroll pays the right person, only when due, once per period", async () => {
    const { a, b, outsider, alice, usdg, iface, t } = await setup();
    await passed(t, [a, b], t, iface.encodeFunctionData("setPayee", [0, alice.address, U(500), 7 * DAY, 0, true]), "Alice weekly");
    expect(await t.duePayees()).to.deep.equal([0n]);
    await t.connect(outsider).pay(0); // anyone can trigger a due payment
    expect(await usdg.balanceOf(alice)).to.equal(U(500));
    await expect(t.connect(outsider).pay(0)).to.be.revertedWithCustomError(t, "NotDue");
    await time.increase(7 * DAY);
    await t.pay(0);
    expect(await usdg.balanceOf(alice)).to.equal(U(1000));
    await passed(t, [a, b], t, iface.encodeFunctionData("setPayee", [0, alice.address, U(500), 7 * DAY, 0, false]), "Stop");
    await time.increase(7 * DAY);
    await expect(t.pay(0)).to.be.revertedWithCustomError(t, "BadPayee");
  });

  it("rejects bad payees and bad owner sets", async () => {
    const { a, b, alice, iface, t, tf } = await setup();
    const bad = iface.encodeFunctionData("setPayee", [0, alice.address, U(1), 3600, 0, true]);
    await t.connect(a).propose(t, 0, bad, DAY, "");
    await t.connect(b).approve(0);
    await expect(t.connect(a).execute(0)).to.be.revertedWithCustomError(t, "CallFailed");
    await expect(tf.create("x", [a.address, a.address], 1)).to.be.revertedWithCustomError(t, "BadOwners");
    await expect(tf.create("x", [a.address], 2)).to.be.revertedWithCustomError(t, "BadOwners");
  });

  it("can own and run a NorceVault through proposals", async () => {
    const { a, b, iface, t, usdg } = await setup();
    const Feed = await ethers.getContractFactory("MockFeed");
    const factory = await (await ethers.getContractFactory("NorceVaultFactory")).deploy(
      a.address, usdg, await Feed.deploy(1e8), 97200, ethers.ZeroAddress, [], a.address, 100, 0, 0,
    );
    await passed(t, [a, b], factory, factory.interface.encodeFunctionData("createVault"), "Open a vault");
    const vault = await factory.vaultOf(t);
    expect(vault).to.not.equal(ethers.ZeroAddress);
    const v = await ethers.getContractAt("NorceVault", vault);
    expect(await v.owner()).to.equal(await t.getAddress());
    void iface;
  });
});

describe("NorceTreasury EIP-1271", () => {
  it("validates only messages the owners approved by proposal", async () => {
    const { a, b, t, iface } = await setup();
    const msg = "Norce: run this strategy for my vault.";
    const hash = ethers.hashMessage(msg);
    expect(await t.isValidSignature(hash, "0x")).to.equal("0xffffffff");
    await expect(t.connect(a).setApprovedHash(hash, true)).to.be.revertedWithCustomError(t, "NotSelf");
    await passed(t, [a, b], t, iface.encodeFunctionData("setApprovedHash", [hash, true]), "Approve strategy");
    expect(await t.isValidSignature(hash, "0x")).to.equal("0x1626ba7e");
  });
});
