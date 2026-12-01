// NorceBurnHook on a local copy of Elysium mainnet, against the live Uniswap v4 PoolManager.
// The hook is deployed on the fork only (CREATE2 with a mined salt so its address carries the hook flags);
// nothing here touches the live chain.
//   npx cross-env FORK=1 FORK_CHAIN=elysium hardhat test test/v4-burn-hook.fork.test.js
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const run = process.env.FORK && process.env.FORK_CHAIN === "elysium" ? describe : describe.skip;

const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1"; // Uniswap v4 PoolManager on Elysium
const NORCE = "0x528bd0520a3e568252653115df608058c6f6aaee";
const WHALE = "0xd5d78f657f0d417d2ac72fbbb046f92c860adf8a"; // holds ~10M NORCE (read 2 Dec 2026)
const WHALE2 = "0xcb35c67b4ce638fe8918d6cebd7bf665e6d04338"; // holds ~24.8M NORCE (read 2 Dec 2026)
const CREATE2 = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const FLAGS = 0x2000n | 0x40n | 0x4n; // beforeInitialize | afterSwap | afterSwapReturnDelta
const LP_FEE = 10000; // 1% to LPs
const BURN_BPS = 100n; // 1% burn fee
const SPACING = 200;
const MIN_TICK = -887200, MAX_TICK = 887200; // full range on spacing 200

const erc20 = ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"];
const pmAbi = ["function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)"];

async function deployHook(owner, keeper) {
  const F = await ethers.getContractFactory("NorceBurnHook");
  const init = F.bytecode + F.interface.encodeDeploy([PM, NORCE, LP_FEE, BURN_BPS, owner, keeper]).slice(2);
  const initHash = ethers.keccak256(init);
  for (let i = 0n; i < 2_000_000n; i++) {
    const salt = ethers.zeroPadValue(ethers.toBeHex(i), 32);
    const addr = ethers.getCreate2Address(CREATE2, salt, initHash);
    if ((BigInt(addr) & 0x3fffn) === FLAGS) {
      const [s] = await ethers.getSigners();
      await (await s.sendTransaction({ to: CREATE2, data: salt + init.slice(2) })).wait();
      return F.attach(addr);
    }
  }
  throw new Error("no salt found");
}

run("NorceBurnHook (Elysium fork)", function () {
  let hook, whale, keeper, other, norce, key;
  const dead = () => norce.balanceOf(DEAD);

  before(async () => {
    [, keeper, other] = await ethers.getSigners();
    await network.provider.request({ method: "hardhat_impersonateAccount", params: [WHALE] });
    await network.provider.send("hardhat_setBalance", [WHALE, ethers.toBeHex(ethers.parseEther("1000"))]);
    whale = await ethers.getSigner(WHALE);
    norce = new ethers.Contract(NORCE, erc20, whale);
    hook = await deployHook(WHALE, keeper.address);
    expect((BigInt(await hook.getAddress()) & 0x3fffn)).to.equal(FLAGS);

    key = [ethers.ZeroAddress, NORCE, LP_FEE, SPACING, await hook.getAddress()];
    // About 3.4e-7 HYPE per NORCE: price = NORCE per HYPE ≈ 2.94e6 (currency0 HYPE, currency1 NORCE).
    const price = 1 / 3.4e-7;
    const sqrt = BigInt(Math.floor(Math.sqrt(price) * 2 ** 48)) * 2n ** 48n;
    await (await new ethers.Contract(PM, pmAbi, whale).initialize(key, sqrt)).wait();
  });

  it("accepts only its own pool", async () => {
    const pm = new ethers.Contract(PM, pmAbi, whale);
    await expect(pm.initialize([ethers.ZeroAddress, NORCE, 3000, SPACING, await hook.getAddress()], 2n ** 96n)).to.be.reverted;
    expect(await hook.poolSet()).to.equal(true);
  });

  it("lets the owner add protocol liquidity, refunding unused HYPE", async () => {
    await (await norce.approve(await hook.getAddress(), ethers.MaxUint256)).wait();
    const hypeBefore = await ethers.provider.getBalance(WHALE);
    const norceBefore = await norce.balanceOf(WHALE);

    const L = 5_000n * 10n ** 18n; // about 2.9 HYPE and 8.6M NORCE at the price above
    await (await hook.connect(whale).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, L, { value: ethers.parseEther("20") })).wait();
    const usedNorce = norceBefore - (await norce.balanceOf(WHALE));
    const usedHype = hypeBefore - (await ethers.provider.getBalance(WHALE));
    expect(usedNorce).to.be.gt(0n);
    expect(usedHype).to.be.lt(ethers.parseEther("20")); // rest refunded
    expect(await hook.pendingHype()).to.equal(0n);
    await expect(hook.connect(other).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, 1n)).to.be.revertedWithCustomError(hook, "NotOwner");
  });

  it("burns 1% of a buy in NORCE inside the swap", async () => {
    const d0 = await dead();
    const out = await hook.connect(other).swap.staticCall(true, ethers.parseEther("0.3"), 0, other.address, { value: ethers.parseEther("0.3") });
    await (await hook.connect(other).swap(true, ethers.parseEther("0.3"), 0, other.address, { value: ethers.parseEther("0.3") })).wait();
    const burned = (await dead()) - d0;
    expect(await norce.balanceOf(other.address)).to.equal(out);
    // burn = 1% of the gross output, so burned / (out + burned) = 1%
    expect(Number(burned * 1000000n / (out + burned))).to.be.closeTo(10000, 1); // 1.0000%
    expect(await hook.totalBurnedDirect()).to.equal(burned);
  });

  it("keeps 1% of a sell in HYPE for buy-and-burn", async () => {
    const amt = await norce.balanceOf(other.address);
    await (await new ethers.Contract(NORCE, erc20, other).approve(await hook.getAddress(), amt)).wait();
    const hypeBefore = await ethers.provider.getBalance(other.address);
    const tx = await hook.connect(other).swap(false, amt, 0, other.address);
    const r = await tx.wait();
    const gas = r.gasUsed * r.gasPrice;
    const got = (await ethers.provider.getBalance(other.address)) - hypeBefore + gas;
    const pending = await hook.pendingHype();
    expect(pending).to.be.gt(0n);
    expect(Number(pending * 1000000n / (got + pending))).to.be.closeTo(10000, 1);
  });

  it("buys NORCE with the collected HYPE and burns all of it, fee-free", async () => {
    const pending = await hook.pendingHype();
    await expect(hook.connect(other).buyAndBurn(0, 0)).to.be.revertedWithCustomError(hook, "NotKeeper");
    await expect(hook.connect(keeper).buyAndBurn(0, ethers.MaxUint256)).to.be.revertedWithCustomError(hook, "Slippage");
    const d0 = await dead();
    const direct0 = await hook.totalBurnedDirect();
    await (await hook.connect(keeper).buyAndBurn(0, 1)).wait();
    expect(await hook.pendingHype()).to.equal(0n);
    expect(await hook.totalHypeSpent()).to.equal(pending);
    const bought = await hook.totalBurnedBought();
    expect((await dead()) - d0).to.equal(bought); // no extra burn fee on the hook's own swap
    expect(await hook.totalBurnedDirect()).to.equal(direct0);
    await expect(hook.connect(keeper).buyAndBurn(0, 0)).to.be.revertedWithCustomError(hook, "NothingToBurn");
  });

  it("never pays out collected HYPE through a refund", async () => {
    // collect some HYPE again, then add liquidity: the refund must not include it
    await (await hook.connect(other).swap(true, ethers.parseEther("0.5"), 0, other.address, { value: ethers.parseEther("0.5") })).wait();
    const amt = await norce.balanceOf(other.address);
    await (await new ethers.Contract(NORCE, erc20, other).approve(await hook.getAddress(), amt)).wait();
    await (await hook.connect(other).swap(false, amt, 0, other.address)).wait();
    const pending = await hook.pendingHype();
    expect(pending).to.be.gt(0n);
    await (await hook.connect(whale).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, 10n ** 18n, { value: ethers.parseEther("1") })).wait();
    expect(await hook.pendingHype()).to.equal(pending);
  });

  it("lets the owner remove liquidity until it is locked, then never", async () => {
    const before = await norce.balanceOf(WHALE);
    await (await hook.connect(whale).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, -(10n ** 18n))).wait();
    expect(await norce.balanceOf(WHALE)).to.be.gt(before);
    await (await hook.connect(whale).lockLiquidity()).wait();
    await expect(hook.connect(whale).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, -(10n ** 18n))).to.be.revertedWithCustomError(hook, "Locked");
    // adding is still allowed
    await (await hook.connect(whale).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, 10n ** 18n, { value: ethers.parseEther("1") })).wait();
  });

  it("rejects a swap below minOut and wrong HYPE value", async () => {
    await expect(hook.connect(other).swap(true, ethers.parseEther("1"), ethers.MaxUint256, other.address, { value: ethers.parseEther("1") })).to.be.revertedWithCustomError(hook, "Slippage");
    await expect(hook.connect(other).swap(true, ethers.parseEther("1"), 0, other.address, { value: ethers.parseEther("0.5") })).to.be.revertedWithCustomError(hook, "BadParams");
  });
});

run("NorceBurnHook through an outside router (Elysium fork)", function () {
  it("takes the same 1% burn fee in afterSwap", async () => {
    const [, , trader, keeper] = await ethers.getSigners(); // a different keeper gives a different CREATE2 address
    await network.provider.request({ method: "hardhat_impersonateAccount", params: [WHALE2] });
    await network.provider.send("hardhat_setBalance", [WHALE2, ethers.toBeHex(ethers.parseEther("1000"))]);
    const whale = await ethers.getSigner(WHALE2);
    const norce = new ethers.Contract(NORCE, erc20, whale);
    const hook = await deployHook(WHALE2, keeper.address);
    const key = [ethers.ZeroAddress, NORCE, LP_FEE, SPACING, await hook.getAddress()];
    const sqrt = BigInt(Math.floor(Math.sqrt(1 / 3.4e-7) * 2 ** 48)) * 2n ** 48n;
    await (await new ethers.Contract(PM, pmAbi, whale).initialize(key, sqrt)).wait();
    await (await norce.approve(await hook.getAddress(), ethers.MaxUint256)).wait();
    await (await hook.connect(whale).modifyProtocolLiquidity(MIN_TICK, MAX_TICK, 1_000n * 10n ** 18n, { value: ethers.parseEther("20") })).wait();

    const router = await (await ethers.getContractFactory("PoolSwapTest")).deploy(PM);
    const MIN_SQRT = 4295128739n + 1n, MAX_SQRT = 1461446703485210103287273052203988822378723970342n - 1n;
    // buy: 0.3 HYPE exact in -> NORCE; fee in NORCE goes to DEAD
    const d0 = await norce.balanceOf(DEAD);
    await (await router.connect(trader).swap(key, { zeroForOne: true, amountSpecified: -ethers.parseEther("0.1"), sqrtPriceLimitX96: MIN_SQRT }, { takeClaims: false, settleUsingBurn: false }, "0x", { value: ethers.parseEther("0.1") })).wait();
    const got = await norce.balanceOf(trader.address);
    const burned = (await norce.balanceOf(DEAD)) - d0;
    expect(Number(burned * 1000000n / (got + burned))).to.be.closeTo(10000, 1);
    // sell it back: fee in HYPE stays in the hook
    await (await new ethers.Contract(NORCE, erc20, trader).approve(await router.getAddress(), got)).wait();
    await (await router.connect(trader).swap(key, { zeroForOne: false, amountSpecified: -got, sqrtPriceLimitX96: MAX_SQRT }, { takeClaims: false, settleUsingBurn: false }, "0x")).wait();
    const pending = await hook.pendingHype();
    expect(pending).to.be.gt(0n);
    expect(await ethers.provider.getBalance(await hook.getAddress())).to.equal(pending);
    await (await hook.connect(keeper).buyAndBurn(0, 1)).wait();
    expect(await hook.pendingHype()).to.equal(0n);
  });
});
