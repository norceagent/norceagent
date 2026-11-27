const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6); // USDG
const E = (n) => ethers.parseEther(String(n)); // ETH / 18-dec
const USD = (n) => ethers.parseEther(String(n)); // vault USD amounts are 18-dec
const P8 = (n) => ethers.parseUnits(String(n), 8); // Chainlink answers
const R = ethers.id("Scheduled buy of $50 ETH.");

async function setup({ cap = 0, daily = 1_000 } = {}) {
  const [admin, owner, keeper, stranger] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("MockToken");
  const Feed = await ethers.getContractFactory("MockFeed");
  const usdg = await Token.deploy("USDG", 6);
  const weth = await Token.deploy("WETH", 18);
  const btc = await Token.deploy("BTC", 8);
  const usdgFeed = await Feed.deploy(P8(1));
  const ethFeed = await Feed.deploy(P8(2000));
  const btcFeed = await Feed.deploy(P8(60000));
  const router = await (await ethers.getContractFactory("MockRouter")).deploy();
  const yv = await (await ethers.getContractFactory("MockYieldVault")).deploy(usdg);

  // Fair rates in raw units: 1 USDG (1e6) -> 1/2000 ETH (1e18) and back.
  await router.setRate(usdg, weth, (10n ** 12n * 10n ** 18n) / 2000n);
  await router.setRate(weth, usdg, (2000n * 10n ** 18n) / 10n ** 12n);
  await router.setRate(usdg, btc, (10n ** 2n * 10n ** 18n) / 60000n);

  const factory = await (await ethers.getContractFactory("NorceVaultFactory")).deploy(
    router, usdg, usdgFeed, 97200, yv,
    [
      { token: await weth.getAddress(), feed: await ethFeed.getAddress(), maxStaleness: 90000, feeTier: 100 },
      { token: await btc.getAddress(), feed: await btcFeed.getAddress(), maxStaleness: 90000, feeTier: 500 },
    ],
    keeper, 100, USD(daily), USD(cap),
  );
  await factory.connect(owner).createVault();
  const vault = await ethers.getContractAt("NorceVault", await factory.vaultOf(owner));
  await usdg.mint(vault, U(500));
  return { admin, owner, keeper, stranger, usdg, weth, btc, ethFeed, btcFeed, usdgFeed, router, yv, factory, vault };
}

describe("NorceVault", () => {
  it("buys at a fair price through the pinned pool and checks balances", async () => {
    const { keeper, usdg, weth, router, vault } = await setup();
    await expect(vault.connect(keeper).swap(usdg, weth, U(100), 0, R))
      .to.emit(vault, "Swapped")
      .withArgs(await usdg.getAddress(), await weth.getAddress(), U(100), E(0.05), USD(100), R);
    expect(await weth.balanceOf(vault)).to.equal(E(0.05));
    expect(await router.lastFee()).to.equal(100);
    expect(await router.lastRecipient()).to.equal(await vault.getAddress());
    expect(await usdg.allowance(vault, router)).to.equal(0);
  });

  it("sells back to the stablecoin", async () => {
    const { keeper, usdg, weth, vault } = await setup();
    await vault.connect(keeper).swap(usdg, weth, U(100), 0, R);
    await vault.connect(keeper).swap(weth, usdg, E(0.05), 0, R);
    expect(await usdg.balanceOf(vault)).to.equal(U(500));
  });

  it("enforces the oracle minimum even if the operator asks for less", async () => {
    const { keeper, usdg, weth, router, vault } = await setup();
    // Pool now pays 3% less than Chainlink: beyond the 1% slippage limit.
    await router.setRate(usdg, weth, ((10n ** 12n * 10n ** 18n) / 2000n) * 97n / 100n);
    await expect(vault.connect(keeper).swap(usdg, weth, U(100), 0, R)).to.be.revertedWith("Too little received");
  });

  it("only allows stablecoin pairs and listed tokens", async () => {
    const { keeper, usdg, weth, btc, vault } = await setup();
    await expect(vault.connect(keeper).swap(weth, btc, 1, 0, R)).to.be.revertedWithCustomError(vault, "PairNotAllowed");
    await expect(vault.connect(keeper).swap(usdg, usdg, 1, 0, R)).to.be.revertedWithCustomError(vault, "PairNotAllowed");
    const other = await (await ethers.getContractFactory("MockToken")).deploy("X", 18);
    await expect(vault.connect(keeper).swap(usdg, other, U(1), 0, R)).to.be.revertedWithCustomError(vault, "TokenNotAllowed");
  });

  it("rejects stale or broken prices", async () => {
    const { keeper, usdg, weth, ethFeed, vault } = await setup();
    await ethFeed.setUpdatedAt((await time.latest()) - 90001);
    await expect(vault.connect(keeper).swap(usdg, weth, U(10), 0, R)).to.be.revertedWithCustomError(vault, "StaleOraclePrice");
    await ethFeed.set(0);
    await expect(vault.connect(keeper).swap(usdg, weth, U(10), 0, R)).to.be.revertedWithCustomError(vault, "BadOraclePrice");
  });

  it("caps total swap value per rolling 24 hours", async () => {
    const { keeper, usdg, weth, vault } = await setup({ daily: 150 });
    await vault.connect(keeper).swap(usdg, weth, U(100), 0, R);
    await expect(vault.connect(keeper).swap(usdg, weth, U(100), 0, R))
      .to.be.revertedWithCustomError(vault, "DailyLimitExceeded").withArgs(USD(100), USD(50));
    await time.increase(86400);
    await vault.connect(keeper).swap(usdg, weth, U(100), 0, R);
  });

  it("stops the agent above the beta cap, never the owner", async () => {
    const { owner, keeper, usdg, weth, factory, vault } = await setup({ cap: 400 });
    await expect(vault.connect(keeper).swap(usdg, weth, U(10), 0, R))
      .to.be.revertedWithCustomError(vault, "AboveBetaCap").withArgs(USD(500), USD(400));
    await vault.connect(owner).withdraw(usdg, U(150), owner);
    await vault.connect(keeper).swap(usdg, weth, U(10), 0, R);
    await factory.setBetaCap(0); // admin lifts the cap
    expect(await factory.betaCapUsd()).to.equal(0);
  });

  it("parks idle USDG in the yield vault and brings it back", async () => {
    const { owner, keeper, usdg, yv, vault } = await setup();
    await expect(vault.connect(keeper).supplyYield(U(300), R)).to.emit(vault, "YieldSupplied");
    expect(await usdg.balanceOf(vault)).to.equal(U(200));
    expect(await vault.totalValueUsd()).to.equal(USD(500));
    const shares = await yv.balanceOf(vault);
    await vault.connect(keeper).redeemYield(shares / 2n, R);
    await vault.connect(owner).ownerRedeemYield(await yv.balanceOf(vault));
    expect(await usdg.balanceOf(vault)).to.equal(U(500));
  });

  it("owner withdraws anything, even while paused; nobody else can", async () => {
    const { owner, keeper, stranger, usdg, weth, yv, vault } = await setup();
    await vault.connect(keeper).supplyYield(U(100), R);
    await vault.connect(owner).setPaused(true);
    await expect(vault.connect(keeper).swap(usdg, weth, U(10), 0, R)).to.be.revertedWithCustomError(vault, "IsPaused");
    await expect(vault.connect(keeper).supplyYield(U(10), R)).to.be.revertedWithCustomError(vault, "IsPaused");
    await vault.connect(owner).withdraw(usdg, U(400), owner);
    await vault.connect(owner).withdraw(yv, await yv.balanceOf(vault), owner); // yield shares too
    expect(await usdg.balanceOf(owner)).to.equal(U(400));
    for (const who of [keeper, stranger]) {
      await expect(vault.connect(who).withdraw(usdg, 1, who)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).ownerRedeemYield(1)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).setOperator(who)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).setLimits(500, USD(1e9))).to.be.revertedWithCustomError(vault, "NotOwner");
    }
  });

  it("only the operator trades; the owner can revoke it or disable a token", async () => {
    const { owner, keeper, stranger, usdg, weth, vault } = await setup();
    await expect(vault.connect(stranger).swap(usdg, weth, U(1), 0, R)).to.be.revertedWithCustomError(vault, "NotOperator");
    await vault.connect(owner).disableToken(weth);
    await expect(vault.connect(keeper).swap(usdg, weth, U(1), 0, R)).to.be.revertedWithCustomError(vault, "TokenNotAllowed");
    await expect(vault.connect(owner).disableToken(usdg)).to.be.revertedWithCustomError(vault, "TokenNotAllowed");
    await vault.connect(owner).setOperator(ethers.ZeroAddress);
    await expect(vault.connect(keeper).supplyYield(U(1), R)).to.be.revertedWithCustomError(vault, "NotOperator");
  });

  it("caps slippage at 5%", async () => {
    const { owner, vault } = await setup();
    await expect(vault.connect(owner).setLimits(501, USD(1))).to.be.revertedWithCustomError(vault, "BadLimits");
    await vault.connect(owner).setLimits(50, USD(5000));
    expect(await vault.maxSlippageBps()).to.equal(50);
  });

  it("values every holding with its oracle and skips stale ones", async () => {
    const { keeper, usdg, btc, btcFeed, vault } = await setup();
    await vault.connect(keeper).swap(usdg, btc, U(120), 0, R); // 0.002 BTC
    // The mock pool rounds the BTC amount down by a few satoshi-fractions.
    expect(await vault.totalValueUsd()).to.be.closeTo(USD(500), USD(0.01));
    await btcFeed.setUpdatedAt((await time.latest()) - 100000);
    expect(await vault.totalValueUsd()).to.equal(USD(380));
  });
});

describe("NorceVaultFactory", () => {
  it("one vault per owner, and only the admin sets the cap and default operator", async () => {
    const { owner, stranger, factory } = await setup();
    await expect(factory.connect(owner).createVault()).to.be.revertedWithCustomError(factory, "AlreadyHasVault");
    await expect(factory.connect(stranger).setBetaCap(1)).to.be.revertedWithCustomError(factory, "NotAdmin");
    await expect(factory.connect(stranger).setDefaultOperator(stranger)).to.be.revertedWithCustomError(factory, "NotAdmin");
    await factory.transferAdmin(ethers.ZeroAddress);
    await expect(factory.setBetaCap(1)).to.be.revertedWithCustomError(factory, "NotAdmin");
    expect(await factory.vaultCount()).to.equal(1);
  });
});
