// The LIVE burn pool on a local copy of Elysium: the owner withdraws protocol liquidity, as the /burn panel does
// (position liquidity read from PoolManager storage, salt "norce.pol"). Nothing here touches the live chain.
//   npx cross-env FORK=1 FORK_CHAIN=elysium hardhat test test/v4-live-burn-withdraw.fork.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const dep = require("../../app/src/lib/deployment-elysium.json");

const run = process.env.FORK && process.env.FORK_CHAIN === "elysium" && dep.burnHook ? describe : describe.skip;
const NORCE = "0x528bd0520a3e568252653115df608058c6f6aaee";
const LO = -887200, HI = 887200;

run("Live burn pool: owner withdraw (Elysium fork)", function () {
  it("withdraws 50% then the rest back to the owner", async () => {
    const hook = await ethers.getContractAt("NorceBurnHook", dep.burnHook.hook);
    const owner = await hook.owner();
    await network.provider.request({ method: "hardhat_impersonateAccount", params: [owner] });
    await network.provider.send("hardhat_setBalance", [owner, ethers.toBeHex(ethers.parseEther("10"))]);
    const o = await ethers.getSigner(owner);
    const pm = new ethers.Contract(dep.burnHook.poolManager, ["function extsload(bytes32) view returns (bytes32)"], ethers.provider);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const base = BigInt(ethers.keccak256(coder.encode(["bytes32", "uint256"], [dep.burnHook.poolId, 6])));
    const posId = ethers.solidityPackedKeccak256(["address", "int24", "int24", "bytes32"], [dep.burnHook.hook, LO, HI, ethers.id("norce.pol")]);
    const slot = ethers.keccak256(coder.encode(["bytes32", "uint256"], [posId, base + 6n]));
    const liq = async () => BigInt(await pm.extsload(slot)) & ((1n << 128n) - 1n);
    const norce = new ethers.Contract(NORCE, ["function balanceOf(address) view returns (uint256)"], ethers.provider);

    const L = await liq();
    const pending0 = await hook.pendingHype();
    expect(L).to.be.gt(0n);
    const n0 = await norce.balanceOf(owner);
    await (await hook.connect(o).modifyProtocolLiquidity(LO, HI, -(L / 2n))).wait();
    expect(await liq()).to.equal(L - L / 2n);
    expect((await norce.balanceOf(owner)) - n0).to.be.gt(ethers.parseEther("1400000"));
    const h1 = await ethers.provider.getBalance(owner);
    await (await hook.connect(o).modifyProtocolLiquidity(LO, HI, -(await liq()))).wait();
    expect(await liq()).to.equal(0n);
    expect((await ethers.provider.getBalance(owner)) - h1).to.be.gt(ethers.parseEther("0.8"));
    expect(await hook.pendingHype()).to.equal(pending0); // collected burn HYPE never leaves with a withdrawal
  });
});
