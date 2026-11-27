// Runs only with FORK=1: a local copy of Robinhood Chain mainnet.
// Real Uniswap V3 pools, real Chainlink feeds and the real Morpho Steakhouse USDG vault.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const cfg = require("../config/robinhood.json");

const run = process.env.FORK ? describe : describe.skip;
const U = (n) => ethers.parseUnits(String(n), 6);
const R = ethers.id("fork test");
// A Uniswap pool holding plenty of USDG; impersonated only on the local fork to fund test vaults.
const USDG_SOURCE = "0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca";

run("Robinhood Chain fork", function () {
  let owner, keeper, factory, vault, usdg, weth;
  const tok = (s) => cfg.tokens.find((t) => t.symbol === s);

  before(async () => {
    [owner, keeper] = await ethers.getSigners();
    expect((await ethers.provider.getNetwork()).chainId).to.equal(4663n);
    usdg = await ethers.getContractAt("IERC20", cfg.stable.address);
    weth = await ethers.getContractAt("IERC20", tok("ETH").address);
    factory = await (await ethers.getContractFactory("NorceVaultFactory")).deploy(
      cfg.router, cfg.stable.address, cfg.stable.feed, cfg.stable.maxStaleness, cfg.yieldVault.address,
      cfg.tokens.map((t) => ({ token: t.address, feed: t.feed, maxStaleness: t.maxStaleness, feeTier: t.feeTier })),
      keeper.address, cfg.beta.slippageBps, ethers.parseEther(String(cfg.beta.dailyLimitUsd)), ethers.parseEther(String(cfg.beta.capUsd)),
    );
    await factory.connect(owner).createVault();
    vault = await ethers.getContractAt("NorceVault", await factory.vaultOf(owner));

    await network.provider.request({ method: "hardhat_impersonateAccount", params: [USDG_SOURCE] });
    await network.provider.send("hardhat_setBalance", [USDG_SOURCE, "0x56BC75E2D63100000"]);
    const src = await ethers.getSigner(USDG_SOURCE);
    await usdg.connect(src).transfer(await vault.getAddress(), U(900));
  });

  it("reads every Chainlink feed through the vault", async () => {
    for (const t of [cfg.stable, ...cfg.tokens]) {
      const p = Number(ethers.formatEther(await vault.priceUsd(t.address)));
      expect(p, t.symbol).to.be.greaterThan(0);
    }
    expect(Number(ethers.formatEther(await vault.totalValueUsd()))).to.be.closeTo(900, 5);
  });

  it("buys and sells ETH through the real pool within 1% of Chainlink", async () => {
    await vault.connect(keeper).swap(cfg.stable.address, tok("ETH").address, U(100), 0, R);
    const got = await weth.balanceOf(vault);
    const ethUsd = Number(ethers.formatEther(await vault.priceUsd(tok("ETH").address)));
    expect(Number(ethers.formatEther(got)) * ethUsd).to.be.closeTo(100, 1.5);
    await vault.connect(keeper).swap(tok("ETH").address, cfg.stable.address, got, 0, R);
    expect(await weth.balanceOf(vault)).to.equal(0);
  });

  it("buys a stock token (AAPL) when its feed is fresh", async () => {
    const aapl = await ethers.getContractAt("IERC20", tok("AAPL").address);
    try {
      await vault.connect(keeper).swap(cfg.stable.address, tok("AAPL").address, U(20), 0, R);
      expect(await aapl.balanceOf(vault)).to.be.greaterThan(0);
    } catch (e) {
      // Stock feeds pause outside US market hours; the vault must refuse rather than guess.
      expect(String(e.message)).to.match(/StaleOraclePrice|InsufficientOutput|Too little received/);
    }
  });

  it("parks USDG in the Morpho Steakhouse vault and redeems it", async () => {
    const yv = await ethers.getContractAt("IERC4626", cfg.yieldVault.address);
    await vault.connect(keeper).supplyYield(U(500), R);
    const shares = await yv.balanceOf(vault);
    expect(shares).to.be.greaterThan(0);
    expect(Number(ethers.formatUnits(await yv.convertToAssets(shares), 6))).to.be.closeTo(500, 0.01);
    await vault.connect(keeper).redeemYield(shares, R);
    expect(await yv.balanceOf(vault)).to.equal(0);
  });

  it("stops the agent above the $1,000 beta cap; the owner still withdraws", async () => {
    const src = await ethers.getSigner(USDG_SOURCE);
    await usdg.connect(src).transfer(await vault.getAddress(), U(500));
    await expect(vault.connect(keeper).swap(cfg.stable.address, tok("ETH").address, U(10), 0, R))
      .to.be.revertedWithCustomError(vault, "AboveBetaCap");
    const bal = await usdg.balanceOf(vault);
    await vault.connect(owner).withdraw(cfg.stable.address, bal, owner.address);
    expect(await usdg.balanceOf(owner.address)).to.equal(bal);
  });
});
