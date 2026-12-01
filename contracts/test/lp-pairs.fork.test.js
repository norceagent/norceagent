// LP vaults for more pairs: the unchanged NorceLPVault on the Ramses V3 MONTRA/WHYPE and LiquidV/WHYPE pools.
// Runs only with FORK=1 FORK_CHAIN=elysium: a local copy of Elysium mainnet. Factories are deployed on the fork only;
// nothing here touches the live chain.
//   npx cross-env FORK=1 FORK_CHAIN=elysium hardhat test test/lp-pairs.fork.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const run = process.env.FORK && process.env.FORK_CHAIN === "elysium" ? describe : describe.skip;

const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const ADAPTER = "0xd7AEB2500279DCe6482347137Dc71b593D95Ea2e"; // RamsesSwapAdapter, live
const RAMSES_FACTORY = "0x29cd8852FF040CfE74fb20277A121eD1293AFb41";

const PAIRS = [
  { name: "MONTRA/WHYPE", pool: "0xFAAF52394737A2CcA1853798E5641A6d8E7e4D92", token: "0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327", spacing: 100 },
  { name: "LiquidV/WHYPE", pool: "0x3D364901a3d4Cb33597Fc76C60eA2A93a5E413fE", token: "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D", spacing: 500 },
];
const WIDTH = 4000; // about ±20%, the default band for these pairs
const MAX_DEV = 500; // 5% from the 30-minute average (these pools move faster than HYPE/USDC)

const poolAbi = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function tickSpacing() view returns (int24)",
];
const ramsesFactoryAbi = ["function getPool(address,address,int24) view returns (address)"];
const adapterAbi = [
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)",
];

function range(tick, width, sp) {
  const c = Math.floor(tick / sp) * sp;
  const half = Math.floor(width / 2 / sp) * sp;
  return [c - half, c - half + width];
}
const mine = async (sec) => {
  await network.provider.send("evm_increaseTime", [sec]);
  await network.provider.send("evm_mine", []);
};

for (const P of PAIRS) {
  run(`LP vault fork: ${P.name}`, function () {
    this.timeout(300_000);
    let owner, keeper, stranger, trader, factory, vault, token, whype, adapter, tokenIs0;

    async function fundToken(to, amount) {
      // The pool holds plenty of the token; impersonated only on this local fork.
      await network.provider.request({ method: "hardhat_impersonateAccount", params: [P.pool] });
      await network.provider.send("hardhat_setBalance", [P.pool, "0x56BC75E2D63100000"]);
      await token.connect(await ethers.getSigner(P.pool)).transfer(to, amount);
    }
    async function tradeBothWays(rounds, hypeAmount) {
      const t = trader.address;
      for (let i = 0; i < rounds; i++) {
        await whype.connect(trader).deposit({ value: hypeAmount });
        await whype.connect(trader).approve(ADAPTER, hypeAmount);
        const before = await token.balanceOf(t);
        await adapter.connect(trader).exactInputSingle({ tokenIn: WHYPE, tokenOut: P.token, fee: P.spacing, recipient: t, amountIn: hypeAmount, amountOutMinimum: 0, sqrtPriceLimitX96: 0 });
        const got = (await token.balanceOf(t)) - before;
        await token.connect(trader).approve(ADAPTER, got);
        await adapter.connect(trader).exactInputSingle({ tokenIn: P.token, tokenOut: WHYPE, fee: P.spacing, recipient: t, amountIn: got, amountOutMinimum: 0, sqrtPriceLimitX96: 0 });
      }
    }

    before(async () => {
      [owner, keeper, stranger, trader] = await ethers.getSigners();
      expect((await ethers.provider.getNetwork()).chainId).to.equal(99901n);
      await network.provider.send("hardhat_setBalance", [trader.address, "0x3635C9ADC5DEA00000"]); // 1,000 HYPE
      const pool = new ethers.Contract(P.pool, poolAbi, ethers.provider);
      const [t0, t1, sp] = await Promise.all([pool.token0(), pool.token1(), pool.tickSpacing()]);
      tokenIs0 = t0.toLowerCase() === P.token.toLowerCase();
      expect([t0, t1].map((a) => a.toLowerCase()).sort()).to.deep.equal([P.token, WHYPE].map((a) => a.toLowerCase()).sort());
      expect(Number(sp)).to.equal(P.spacing);
      const official = await new ethers.Contract(RAMSES_FACTORY, ramsesFactoryAbi, ethers.provider).getPool(P.token, WHYPE, P.spacing);
      expect(official.toLowerCase()).to.equal(P.pool.toLowerCase());

      token = await ethers.getContractAt("IERC20", P.token);
      whype = await ethers.getContractAt(["function deposit() payable", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], WHYPE);
      adapter = new ethers.Contract(ADAPTER, adapterAbi, ethers.provider);

      factory = await (await ethers.getContractFactory("NorceLPVaultFactory")).deploy(P.pool, WHYPE, keeper.address);
      await factory.connect(owner).createVault(WIDTH, WIDTH, 3600, MAX_DEV);
      vault = await ethers.getContractAt("NorceLPVault", await factory.vaultOf(owner));
      const [t, a] = await vault.ticks();
      console.log(`      live: tick ${t}, 30-min average ${a} (${Math.abs(Number(t) - Number(a))} ticks apart)`);
      await mine(3600); // let the average settle on the fork so each test starts from a calm pool
    });

    it("reads the pool and opens a band from native HYPE plus the token", async () => {
      expect(await vault.owner()).to.equal(owner.address);
      expect(await vault.operator()).to.equal(keeper.address);
      expect(Number(await vault.tickSpacing())).to.equal(P.spacing);
      const [tick] = await vault.ticks();
      const [lo, hi] = range(Number(tick), WIDTH, P.spacing);

      // 20 HYPE; swap 2 of it to the token inside the vault, in the same pool, then open the band.
      await network.provider.send("hardhat_setBalance", [owner.address, "0x3635C9ADC5DEA00000"]);
      const value = ethers.parseEther("20");
      const zeroForOne = !tokenIs0; // selling WHYPE
      await vault.connect(owner).depositAndRebalance(0, 0, zeroForOne, ethers.parseEther("2"), 1, lo, hi, { value });
      expect(await vault.liquidity()).to.be.greaterThan(0n);
      const [a0, a1] = await vault.positionAmounts();
      const [i0, i1] = await vault.idle();
      console.log(`      ${P.name}: position ${ethers.formatEther(a0)} / ${ethers.formatEther(a1)}, idle ${ethers.formatEther(i0)} / ${ethers.formatEther(i1)}`);
      const hypeIn = tokenIs0 ? a1 + i1 : a0 + i0;
      expect(hypeIn).to.be.closeTo(ethers.parseEther("18"), ethers.parseEther("0.05"));
    });

    it("adds the token side with an approval", async () => {
      const amt = tokenIs0 ? (await vault.positionAmounts())[0] / 4n : (await vault.positionAmounts())[1] / 4n;
      await fundToken(owner.address, amt);
      await token.connect(owner).approve(await vault.getAddress(), amt);
      const [tick] = await vault.ticks();
      const [lo, hi] = range(Number(tick), WIDTH, P.spacing);
      await mine(3601);
      const liqBefore = await vault.liquidity();
      await vault.connect(owner).depositAndRebalance(tokenIs0 ? amt : 0, tokenIs0 ? 0 : amt, false, 0, 0, lo, hi);
      expect(await vault.liquidity()).to.be.greaterThan(liqBefore);
    });

    it("earns pool fees and the keeper puts them back in", async () => {
      await tradeBothWays(6, ethers.parseEther("5"));
      await mine(3601);
      const [tick, avg] = await vault.ticks();
      const [lo, hi] = range(Number(tick), WIDTH, P.spacing);
      console.log(`      tick ${tick}, 30-min average ${avg}`);
      const tx = await vault.connect(keeper).rebalance(lo, hi);
      const r = await tx.wait();
      const ev = r.logs.map((l) => { try { return vault.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Rebalanced");
      console.log(`      fees: ${ethers.formatEther(ev.args.fees0)} token0, ${ethers.formatEther(ev.args.fees1)} token1`);
      expect(ev.args.fees0 + ev.args.fees1).to.be.greaterThan(0n);
      expect(await vault.feesEarned0()).to.equal(ev.args.fees0);
      expect(await vault.feesEarned1()).to.equal(ev.args.fees1);
    });

    it("lets only the owner move money; the keeper only rebalances, within limits", async () => {
      const lo = Number(await vault.tickLower());
      const hi = Number(await vault.tickUpper());
      await expect(vault.connect(stranger).withdraw(P.token, 1, stranger.address)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(keeper).withdraw(WHYPE, 1, keeper.address)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(keeper).withdrawNative(1, keeper.address)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(keeper).exit()).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(keeper).setParams(P.spacing, 200000, 900, 1000)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(stranger).rebalance(lo, hi)).to.be.revertedWithCustomError(vault, "NotAllowed");
      await expect(vault.connect(keeper).rebalance(lo, hi)).to.be.revertedWithCustomError(vault, "TooSoon");
      await mine(3601);
      await expect(vault.connect(keeper).rebalance(lo, lo + WIDTH * 2)).to.be.revertedWithCustomError(vault, "BadRange");
      await expect(vault.connect(keeper).rebalance(lo + 1, hi + 1)).to.be.revertedWithCustomError(vault, "BadRange");
    });

    it("refuses a keeper move on a pushed price", async () => {
      // A big buy pushes the tick far from its 30-minute average.
      const big = ethers.parseEther("300");
      await whype.connect(trader).deposit({ value: big });
      await whype.connect(trader).approve(ADAPTER, big);
      await adapter.connect(trader).exactInputSingle({ tokenIn: WHYPE, tokenOut: P.token, fee: P.spacing, recipient: trader.address, amountIn: big, amountOutMinimum: 0, sqrtPriceLimitX96: 0 });
      await network.provider.send("evm_mine", []);
      const [tick, avg] = await vault.ticks();
      console.log(`      after a 300 HYPE buy: tick ${tick}, average ${avg} (${Math.abs(Number(tick) - Number(avg))} ticks apart)`);
      expect(Math.abs(Number(tick) - Number(avg))).to.be.greaterThan(MAX_DEV);
      const [lo, hi] = range(Number(tick), WIDTH, P.spacing);
      await expect(vault.connect(keeper).rebalance(lo, hi)).to.be.revertedWithCustomError(vault, "PriceOffAverage");
    });

    it("lets the owner exit and withdraw everything while paused, HYPE as native", async () => {
      await vault.connect(owner).setPaused(true);
      await vault.connect(owner).exit();
      expect(await vault.liquidity()).to.equal(0n);
      const [i0, i1] = await vault.idle();
      const tokIdle = tokenIs0 ? i0 : i1;
      const hypeIdle = tokenIs0 ? i1 : i0;
      const tokBefore = await token.balanceOf(owner.address);
      await vault.connect(owner).withdraw(P.token, ethers.MaxUint256, owner.address);
      const ethBefore = await ethers.provider.getBalance(owner.address);
      const tx = await vault.connect(owner).withdrawNative(ethers.MaxUint256, owner.address);
      const r = await tx.wait();
      const gas = r.gasUsed * r.gasPrice;
      expect((await token.balanceOf(owner.address)) - tokBefore).to.equal(tokIdle);
      expect((await ethers.provider.getBalance(owner.address)) + gas - ethBefore).to.equal(hypeIdle);
      const [z0, z1] = await vault.idle();
      expect(z0 + z1).to.equal(0n);
    });

    it("keeps one vault per wallet per pair", async () => {
      await expect(factory.connect(owner).createVault(WIDTH, WIDTH, 3600, MAX_DEV)).to.be.revertedWithCustomError(factory, "VaultExists");
      await factory.connect(stranger).createVault(WIDTH, WIDTH, 3600, MAX_DEV);
      expect(await factory.vaultCount()).to.equal(2n);
    });
  });
}
