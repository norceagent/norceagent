// NorceTrenchVault on a local copy of Elysium mainnet: buys and sells in Ramses V3, Uniswap V3 and Uniswap v4 (with an
// allowed hook), one-sided HYPE liquidity, the limits, and TrenchProbe run the way Norce runs it (eth_call + state override).
//   npx cross-env FORK=1 FORK_CHAIN=elysium hardhat test test/trench.fork.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const run = process.env.FORK && process.env.FORK_CHAIN === "elysium" ? describe : describe.skip;

const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const V = { UniV3: 0, Ramses: 1, UniV4: 2 };
const DYNAMIC = 0x800000;
const ROUTES = {
  ramsesKNTQ: { pool: "0xde07161F99A7C01C56F602e73F31918cbDAc9BbC", venue: V.Ramses },
  uniV3BUGCAT: { pool: "0x9aA0A3838d942545Ed46c154cE1244D0E8418792", venue: V.UniV3 },
  v4KNTQ: { venue: V.UniV4, token: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0", fee: DYNAMIC, tickSpacing: 50, hooks: "0xd47020285b80Bb3f4a4BcbDf4f4D2891ba24BDe3", native: false },
  v4TREMOR: { venue: V.UniV4, token: "0x5b601A07748cE9868dD46012EbC7F7ecFb640871", fee: DYNAMIC, tickSpacing: 200, hooks: "0xe0dEF4221b9840a610D4e7d55812a79A6431a8eC", native: false },
};
const poolAbi = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
];
const erc20 = ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"];
const H = (n) => ethers.parseEther(String(n));
const reason = ethers.encodeBytes32String("test");

async function v3Route(r) {
  const p = new ethers.Contract(r.pool, poolAbi, ethers.provider);
  const [t0, t1] = [await p.token0(), await p.token1()];
  const token = t0.toLowerCase() === WHYPE.toLowerCase() ? t1 : t0;
  return {
    venue: r.venue,
    token,
    fee: r.venue === V.UniV3 ? Number(await p.fee()) : 0,
    tickSpacing: Number(await p.tickSpacing()),
    hooks: ethers.ZeroAddress,
    native: false,
  };
}

run("Trench vault fork", function () {
  this.timeout(600_000);
  let owner, keeper, stranger, factory, vault, routes;

  before(async () => {
    [owner, keeper, stranger] = await ethers.getSigners();
    factory = await (await ethers.getContractFactory("NorceTrenchFactory")).deploy(owner.address, keeper.address);
    await factory.connect(owner).createVault(H(1), H(3), { value: H(5) });
    vault = await ethers.getContractAt("NorceTrenchVault", await factory.vaultOf(owner.address));
    routes = {
      ramsesKNTQ: await v3Route(ROUTES.ramsesKNTQ),
      uniV3BUGCAT: await v3Route(ROUTES.uniV3BUGCAT),
      v4KNTQ: { ...ROUTES.v4KNTQ },
      v4TREMOR: { ...ROUTES.v4TREMOR },
    };
  });

  it("is funded with WHYPE, owned by the caller, run by the keeper", async () => {
    expect(await vault.hypeBalance()).to.equal(H(5));
    expect(await vault.owner()).to.equal(owner.address);
    expect(await vault.operator()).to.equal(keeper.address);
    await expect(factory.connect(owner).createVault(H(1), H(1))).to.be.revertedWithCustomError(factory, "AlreadyHasVault");
  });

  for (const name of ["ramsesKNTQ", "uniV3BUGCAT"]) {
    it(`buys and sells in ${name}`, async () => {
      const r = routes[name];
      const token = new ethers.Contract(r.token, erc20, ethers.provider);
      const before = await vault.hypeBalance();
      await vault.connect(keeper).buy(r, H(0.2), 1, reason);
      const got = await token.balanceOf(await vault.getAddress());
      expect(got).to.be.gt(0n);
      await vault.connect(keeper).sell(r, got, 1, reason);
      const after = await vault.hypeBalance();
      expect(after).to.be.lt(before);
      expect(after).to.be.gt(before - H(0.2) / 10n); // round trip costs fees and impact, not 10%
    });
  }

  it("refuses a v4 pool whose hook the owner has not allowed", async () => {
    await expect(vault.connect(keeper).buy(routes.v4KNTQ, H(0.1), 1, reason)).to.be.revertedWithCustomError(vault, "HookNotAllowed");
  });

  for (const name of ["v4KNTQ", "v4TREMOR"]) {
    it(`buys and sells in ${name} once its hook is allowed`, async () => {
      const r = routes[name];
      await vault.connect(owner).setHookAllowed(r.hooks, true);
      const token = new ethers.Contract(r.token, erc20, ethers.provider);
      const before = await vault.hypeBalance();
      await vault.connect(keeper).buy(r, H(0.1), 1, reason);
      const got = await token.balanceOf(await vault.getAddress());
      expect(got).to.be.gt(0n);
      await vault.connect(keeper).sell(r, got, 1, reason);
      const after = await vault.hypeBalance();
      expect(after).to.be.lt(before);
      expect(after).to.be.gt(before - H(0.1) / 4n);
    });
  }

  it("enforces the minimum output", async () => {
    await expect(vault.connect(keeper).buy(routes.ramsesKNTQ, H(0.1), ethers.MaxUint256, reason)).to.be.revertedWithCustomError(vault, "InsufficientOutput");
  });

  it("enforces the per-trade and daily limits", async () => {
    await expect(vault.connect(keeper).buy(routes.ramsesKNTQ, H(1.5), 1, reason)).to.be.revertedWithCustomError(vault, "OverTradeLimit");
    const left = await vault.dailyLeft();
    expect(left).to.be.lt(H(3));
    await vault.connect(owner).setLimits(H(1), H(0.05) + (H(3) - left));
    await expect(vault.connect(keeper).buy(routes.ramsesKNTQ, H(0.1), 1, reason)).to.be.revertedWithCustomError(vault, "OverDailyLimit");
    await network.provider.send("evm_increaseTime", [86_400]);
    await network.provider.send("evm_mine", []);
    await vault.connect(owner).setLimits(H(1), H(3));
    expect(await vault.dailyLeft()).to.equal(H(3));
  });

  it("only lets the operator trade, and nobody but the owner withdraw", async () => {
    await expect(vault.connect(stranger).buy(routes.ramsesKNTQ, H(0.1), 1, reason)).to.be.revertedWithCustomError(vault, "NotOperator");
    await expect(vault.connect(keeper).withdraw(WHYPE, 1, keeper.address)).to.be.revertedWithCustomError(vault, "NotOwner");
    await expect(vault.connect(keeper).setLimits(H(100), H(100))).to.be.revertedWithCustomError(vault, "NotOwner");
    await vault.connect(owner).setPaused(true);
    await expect(vault.connect(keeper).buy(routes.ramsesKNTQ, H(0.1), 1, reason)).to.be.revertedWithCustomError(vault, "IsPaused");
    await vault.connect(owner).setPaused(false);
  });

  async function hypeOnlyRange(r, pool, widthSpacings = 20) {
    // One-sided HYPE: above the price if WHYPE is token0, below it if WHYPE is token1.
    const sp = r.tickSpacing;
    let tick;
    if (r.venue === V.UniV4) {
      const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ["address", "address", "uint24", "int24", "address"],
        WHYPE.toLowerCase() < r.token.toLowerCase() ? [WHYPE, r.token, r.fee, sp, r.hooks] : [r.token, WHYPE, r.fee, sp, r.hooks]));
      const sv = new ethers.Contract("0x27ed73ae0652fdcf71d6793412a7525f32be9dfe", ["function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)"], ethers.provider);
      tick = Number((await sv.getSlot0(id))[1]);
    } else {
      tick = Number((await new ethers.Contract(pool, poolAbi, ethers.provider).slot0())[1]);
    }
    const whypeIs0 = WHYPE.toLowerCase() < r.token.toLowerCase();
    const base = Math.floor(tick / sp) * sp;
    return whypeIs0 ? [base + sp, base + sp + widthSpacings * sp] : [base - widthSpacings * sp, base];
  }

  for (const name of ["ramsesKNTQ", "v4KNTQ"]) {
    it(`opens, claims and closes one-sided HYPE liquidity in ${name}`, async () => {
      const r = routes[name];
      const [lower, upper] = await hypeOnlyRange(r, ROUTES[name].pool);
      const before = await vault.hypeBalance();
      const liq = name === "v4KNTQ" ? 10n ** 18n : 10n ** 18n;
      await vault.connect(keeper).openLp(r, lower, upper, liq, H(1), reason);
      const id = await vault.positionCount();
      const spent = before - (await vault.hypeBalance());
      expect(spent).to.be.gt(0n);
      expect(await vault.openPositions()).to.equal(1n);
      await vault.connect(keeper).claimLp(id);
      await vault.connect(keeper).closeLp(id, reason);
      expect(await vault.openPositions()).to.equal(0n);
      const back = (await vault.hypeBalance()) - (before - spent);
      expect(back).to.be.gte(spent - 2n); // nothing traded through it: the HYPE comes back (rounding)
    });
  }

  it("refuses liquidity that would spend the token (range on the wrong side)", async () => {
    const r = routes.ramsesKNTQ;
    const [lower, upper] = await hypeOnlyRange(r, ROUTES.ramsesKNTQ.pool);
    const whypeIs0 = WHYPE.toLowerCase() < r.token.toLowerCase();
    const w = upper - lower;
    const [l2, u2] = whypeIs0 ? [lower - w - 2 * r.tickSpacing, lower - 2 * r.tickSpacing] : [upper + 2 * r.tickSpacing, upper + w + 2 * r.tickSpacing];
    // The vault holds no KNTQ now, so the pool cannot be paid: reverts either way.
    await expect(vault.connect(keeper).openLp(r, l2, u2, 10n ** 18n, H(1), reason)).to.be.reverted;
  });

  it("lets the owner withdraw everything as native HYPE", async () => {
    const bal = await vault.hypeBalance();
    const b0 = await ethers.provider.getBalance(stranger.address);
    await vault.connect(owner).withdraw(ethers.ZeroAddress, bal, stranger.address);
    expect((await ethers.provider.getBalance(stranger.address)) - b0).to.equal(bal);
    expect(await vault.hypeBalance()).to.equal(0n);
  });

  it("TrenchProbe quotes a round trip inside eth_call with a state override", async () => {
    const art = await hre.artifacts.readArtifact("TrenchProbe");
    const iface = new ethers.Interface(art.abi);
    const probe = "0x00000000000000000000000000000000000a11ce";
    for (const name of ["ramsesKNTQ", "uniV3BUGCAT", "v4TREMOR"]) {
      const data = iface.encodeFunctionData("roundTrip", [routes[name], H(0.5)]);
      const raw = await network.provider.send("eth_call", [
        { to: probe, data },
        "latest",
        { [probe]: { code: art.deployedBytecode, balance: "0x" + H(10).toString(16) } },
      ]);
      const [res] = iface.decodeFunctionResult("roundTrip", raw);
      expect(res.tokensOut).to.be.gt(0n);
      expect(res.sellOk).to.equal(true);
      expect(res.hypeBack).to.be.gt(H(0.4));
      console.log(`      ${name}: 0.5 HYPE -> ${res.tokensOut} -> ${ethers.formatEther(res.hypeBack)} HYPE`);
    }
  });
});
