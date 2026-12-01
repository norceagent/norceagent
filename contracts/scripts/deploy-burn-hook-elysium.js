// Deploys NorceBurnHook on Elysium mainnet through the CREATE2 deployer (salt mined so the address carries the
// hook flags) and initializes its native HYPE / NORCE pool on the Uniswap v4 PoolManager at the market price.
// Owner and keeper are the deployer; the owner can be moved later with setOwner.
//
//   ELYSIUM_DEPLOYER_KEY=0x…   in contracts/.env (needs a little HYPE for gas)
//   npx hardhat run scripts/deploy-burn-hook-elysium.js --network elysium
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");

const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1";
const NORCE = "0x528bd0520a3e568252653115df608058c6f6aaee";
const CREATE2 = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const LAUNCH_POOL = "0xa95e9ca9acf544f4fa1f863e032c3caff18c5861755c59b75b17353b7639be8d";
const FLAGS = 0x2000n | 0x40n | 0x4n; // beforeInitialize | afterSwap | afterSwapReturnDelta
const LP_FEE = 10000; // 1%
const BURN_BPS = 50; // 0.5%
const SPACING = 200;

async function priceHypePerNorce() {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/pairs/elysium/${LAUNCH_POOL}`);
      const p = Number((await r.json()).pairs[0].priceNative);
      if (p > 1e-9 && p < 1e-4) return p;
    } catch {}
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("Could not read the NORCE price");
}

async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const [deployer] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 99901n) throw new Error(`Wrong chain ${chainId}`);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(await ethers.provider.getBalance(deployer))} HYPE`);

  const F = await ethers.getContractFactory("NorceBurnHook");
  const init = F.bytecode + F.interface.encodeDeploy([PM, NORCE, LP_FEE, BURN_BPS, deployer.address, deployer.address]).slice(2);
  const initHash = ethers.keccak256(init);
  let salt, addr;
  for (let i = BigInt(Date.now()); ; i++) {
    salt = ethers.zeroPadValue(ethers.toBeHex(i), 32);
    addr = ethers.getCreate2Address(CREATE2, salt, initHash);
    if ((BigInt(addr) & 0x3fffn) === FLAGS) break;
  }
  console.log(`Hook address ${addr} (salt ${salt})`);
  if ((await ethers.provider.getCode(addr)) === "0x") {
    const tx = await deployer.sendTransaction({ to: CREATE2, data: salt + init.slice(2) });
    const r = await tx.wait();
    console.log(`Deployed in block ${r.blockNumber}`);
  }
  const hook = F.attach(addr);
  if ((await ethers.provider.getCode(addr)) === "0x") throw new Error("Hook not deployed");

  if (!(await hook.poolSet())) {
    const p = await priceHypePerNorce();
    const sqrt = BigInt(Math.floor(Math.sqrt(1 / p) * 2 ** 48)) * 2n ** 48n; // currency1 (NORCE) per currency0 (HYPE)
    console.log(`Initializing at ${p} HYPE per NORCE`);
    const pm = new ethers.Contract(PM, ["function initialize((address,address,uint24,int24,address) key, uint160 sqrtPriceX96) returns (int24)"], deployer);
    await (await pm.initialize([ethers.ZeroAddress, NORCE, LP_FEE, SPACING, addr], sqrt)).wait();
  }
  const key = await hook.poolKey();
  const poolId = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], [key[0], key[1], key[2], key[3], key[4]]));
  console.log(`Pool ${poolId} · burn ${await hook.burnBps()} bps · LP fee ${await hook.lpFee()}`);

  const block = await ethers.provider.getBlockNumber();
  for (const file of [path.join(__dirname, "../../app/src/lib/deployment-elysium.json"), path.join(__dirname, "../../deployments/elysium.json")].filter((f) => fs.existsSync(f))) {
    const dep = JSON.parse(fs.readFileSync(file, "utf8"));
    dep.burnHook = { hook: addr, poolId, poolManager: PM, lpFee: LP_FEE, burnBps: BURN_BPS, tickSpacing: SPACING, deployBlock: block };
    fs.writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
    console.log(`Wrote ${path.relative(path.join(__dirname, "../.."), file)}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
