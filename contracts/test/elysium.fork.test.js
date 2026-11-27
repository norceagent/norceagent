// Runs only with FORK=1 FORK_CHAIN=elysium: a local copy of Elysium mainnet.
// Real Ramses V3 pool and router, real USDC and WHYPE. Nothing here touches the live chain.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const cfg = require("../config/elysium.json");

const run = process.env.FORK && process.env.FORK_CHAIN === "elysium" ? describe : describe.skip;
const U = (n) => ethers.parseUnits(String(n), 6);
const R = ethers.id("elysium fork test");

run("Elysium fork", function () {
  let owner, keeper, stranger, factory, vault, usdc, whype, hypeFeed, adapter;
  const hype = cfg.tokens[0];

  before(async () => {
    [owner, keeper, stranger] = await ethers.getSigners();
    expect((await ethers.provider.getNetwork()).chainId).to.equal(99901n);
    usdc = await ethers.getContractAt("IERC20", cfg.stable.address);
    whype = await ethers.getContractAt("IERC20", hype.address);

    const usdFeed = await (await ethers.getContractFactory("FixedUsdFeed")).deploy("USDC / USD (fixed 1.00)");
    hypeFeed = await (await ethers.getContractFactory("PoolTwapFeed")).deploy(hype.pool, hype.address, cfg.twapWindow, ethers.ZeroAddress, "HYPE / USD (30m TWAP)");
    adapter = await (await ethers.getContractFactory("RamsesSwapAdapter")).deploy(cfg.ramsesRouter);

    factory = await (await ethers.getContractFactory("NorceVaultFactory")).deploy(
      await adapter.getAddress(), cfg.stable.address, await usdFeed.getAddress(), cfg.stable.maxStaleness, cfg.yieldVault.address,
      [{ token: hype.address, feed: await hypeFeed.getAddress(), maxStaleness: hype.maxStaleness, feeTier: hype.feeTier }],
      keeper.address, cfg.beta.slippageBps, ethers.parseEther(String(cfg.beta.dailyLimitUsd)), ethers.parseEther(String(cfg.beta.capUsd)),
    );
    await factory.connect(owner).createVault();
    vault = await ethers.getContractAt("NorceVault", await factory.vaultOf(owner));

    // The pool holds plenty of USDC; impersonated only on this local fork to fund the test vault.
    await network.provider.request({ method: "hardhat_impersonateAccount", params: [hype.pool] });
    await network.provider.send("hardhat_setBalance", [hype.pool, "0x56BC75E2D63100000"]);
    await usdc.connect(await ethers.getSigner(hype.pool)).transfer(await vault.getAddress(), U(500));
  });

  it("prices HYPE from the pool's 30-minute average", async () => {
    const [, answer] = await hypeFeed.latestRoundData();
    const p = Number(answer) / 1e8;
    console.log(`      HYPE/USD from TWAP: ${p.toFixed(4)}`);
    expect(p).to.be.greaterThan(1).and.lessThan(10_000);
    const viaVault = Number(ethers.formatEther(await vault.priceUsd(hype.address)));
    expect(viaVault).to.be.closeTo(p, p * 1e-6);
    expect(Number(ethers.formatEther(await vault.priceUsd(cfg.stable.address)))).to.equal(1);
  });

  it("buys and sells HYPE through Ramses with the oracle minimum", async () => {
    const v = await vault.getAddress();
    await vault.connect(keeper).swap(cfg.stable.address, hype.address, U(200), 0, R);
    const got = await whype.balanceOf(v);
    expect(got).to.be.greaterThan(0n);
    const price = Number(ethers.formatEther(await vault.priceUsd(hype.address)));
    const valueUsd = (Number(ethers.formatEther(got)) * price);
    console.log(`      200 USDC -> ${ethers.formatEther(got)} HYPE (~$${valueUsd.toFixed(2)})`);
    expect(valueUsd).to.be.greaterThan(200 * 0.99);
    expect(await usdc.balanceOf(await adapter.getAddress())).to.equal(0n);

    const usdcBefore = await usdc.balanceOf(v);
    await vault.connect(keeper).swap(hype.address, cfg.stable.address, got, 0, R);
    expect(await whype.balanceOf(v)).to.equal(0n);
    expect(await usdc.balanceOf(v)).to.be.greaterThan(usdcBefore + U(195));
    expect(await whype.balanceOf(await adapter.getAddress())).to.equal(0n);
  });

  it("rejects a swap whose operator floor is above what the pool gives", async () => {
    await expect(vault.connect(keeper).swap(cfg.stable.address, hype.address, U(50), ethers.parseEther("1000"), R)).to.be.reverted;
  });

  it("only the operator can swap, only the owner can withdraw", async () => {
    await expect(vault.connect(stranger).swap(cfg.stable.address, hype.address, U(10), 0, R)).to.be.reverted;
    await expect(vault.connect(keeper).withdraw(cfg.stable.address, U(1), keeper.address)).to.be.reverted;
    const bal = await usdc.balanceOf(await vault.getAddress());
    await vault.connect(owner).withdraw(cfg.stable.address, bal, owner.address);
    expect(await usdc.balanceOf(owner.address)).to.equal(bal);
  });
});
