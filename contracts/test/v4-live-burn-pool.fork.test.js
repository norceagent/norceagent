// The LIVE burn pool on a local copy of Elysium: nudge its empty pool to a new price, then add the first
// protocol liquidity as the owner, as the /burn owner panel does. Nothing here touches the live chain.
//   npx cross-env FORK=1 FORK_CHAIN=elysium hardhat test test/v4-live-burn-pool.fork.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const dep = require("../../app/src/lib/deployment-elysium.json");

const run = process.env.FORK && process.env.FORK_CHAIN === "elysium" && dep.burnHook ? describe : describe.skip;
const NORCE = "0x528bd0520a3e568252653115df608058c6f6aaee";
const HOLDER = "0xcb35c67b4ce638fe8918d6cebd7bf665e6d04338";
const MIN_TICK = -887200, MAX_TICK = 887200;
const sqrtOf = (norcePerHype) => BigInt(Math.floor(Math.sqrt(norcePerHype) * 2 ** 48)) * 2n ** 48n;

run("Live burn pool: first liquidity (Elysium fork)", function () {
  it("moves the empty pool to the market price without moving tokens, then takes liquidity there", async () => {
    const hook = await ethers.getContractAt("NorceBurnHook", dep.burnHook.hook);
    const owner = await hook.owner();
    for (const a of [owner, HOLDER]) {
      await network.provider.request({ method: "hardhat_impersonateAccount", params: [a] });
      await network.provider.send("hardhat_setBalance", [a, ethers.toBeHex(ethers.parseEther("100"))]);
    }
    const ownerS = await ethers.getSigner(owner);
    const norce = new ethers.Contract(NORCE, ["function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], await ethers.getSigner(HOLDER));
    await (await norce.transfer(owner, ethers.parseEther("3000000"))).wait();

    const nudge = await (await ethers.getContractFactory("V4PriceNudge")).deploy(dep.burnHook.poolManager);
    const key = await hook.poolKey();
    const target = sqrtOf(1 / 5.852e-7); // 5.852e-7 HYPE per NORCE
    const pmBefore = await ethers.provider.getBalance(dep.burnHook.poolManager);
    await (await nudge.nudge([key[0], key[1], key[2], key[3], key[4]], target)).wait();
    expect(await ethers.provider.getBalance(dep.burnHook.poolManager)).to.equal(pmBefore);
    const pm = new ethers.Contract(dep.burnHook.poolManager, ["function extsload(bytes32) view returns (bytes32)"], ethers.provider);
    const base = BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [dep.burnHook.poolId, 6])));
    const sqrtNow = BigInt(await pm.extsload(ethers.toBeHex(base, 32))) & ((1n << 160n) - 1n);
    expect(sqrtNow).to.equal(target);

    // the panel's math: L = NORCE / sqrtP, HYPE ≈ L / sqrtP
    const norceIn = ethers.parseEther("2900000");
    const sqrtP = Number(sqrtNow) / 2 ** 96;
    const L = BigInt(Math.floor((Number(norceIn) / sqrtP) * 0.995));
    const hypeNeed = BigInt(Math.ceil((Number(L) / sqrtP) * 1.01));
    await (await norce.connect(ownerS).approve(dep.burnHook.hook, norceIn)).wait();
    const hBefore = await ethers.provider.getBalance(owner);
    await (await hook.connect(ownerS).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, L, { value: hypeNeed })).wait();
    const hypeUsed = hBefore - (await ethers.provider.getBalance(owner));
    expect(hypeUsed).to.be.lt(ethers.parseEther("1.8"));
    expect(hypeUsed).to.be.gt(ethers.parseEther("1.6"));
    expect(await hook.pendingHype()).to.equal(0n);
    // a second nudge must refuse now that the pool has liquidity
    await expect(nudge.nudge([key[0], key[1], key[2], key[3], key[4]], sqrtOf(1 / 3e-7))).to.be.revertedWithCustomError(nudge, "PoolHasLiquidity");
  });
});
