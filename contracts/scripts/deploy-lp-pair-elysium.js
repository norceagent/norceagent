// Deploys one more LP vault factory on Elysium mainnet (chain 99901): the same NorceLPVaultFactory as HYPE/USDC,
// pinned to another Ramses V3 pool that has WHYPE on one side. Writes the address for the app.
//
//   LP_PAIR=montra-hype   (or liquidv-hype)
//   ELYSIUM_DEPLOYER_KEY=0x…   your own deployer key (needs a little HYPE for gas), in contracts/.env
//   KEEPER_ADDRESS=0x…         the keeper key's address (KEEPER_PRIVATE_KEY on Netlify), in contracts/.env
//   npx cross-env LP_PAIR=montra-hype hardhat run scripts/deploy-lp-pair-elysium.js --network elysium
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");

const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const RAMSES_FACTORY = "0x29cd8852FF040CfE74fb20277A121eD1293AFb41";
// Pools checked on 1 Dec 2026: registered in the Ramses V3 factory, 30-minute observe() works.
const PAIRS = {
  "montra-hype": { pool: "0xFAAF52394737A2CcA1853798E5641A6d8E7e4D92", token: "0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327", symbol: "MONTRA", spacing: 100n },
  "liquidv-hype": { pool: "0x3D364901a3d4Cb33597Fc76C60eA2A93a5E413fE", token: "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D", symbol: "LiquidV", spacing: 500n },
  // Created by Norce on 2 Dec 2026 (scripts/create-norce-pool-elysium.js): the launchpad's v4 pool takes no outside liquidity.
  "norce-hype": { pool: "0x9F2C955c9073789f0369AEf041e69FC004762ba9", token: "0x528bd0520a3e568252653115df608058c6f6aaee", symbol: "NORCE", spacing: 200n },
};

async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const id = process.env.LP_PAIR;
  const P = PAIRS[id];
  if (!P) throw new Error(`Set LP_PAIR to one of: ${Object.keys(PAIRS).join(", ")}`);
  const keeper = process.env.KEEPER_ADDRESS;
  if (!keeper || !ethers.isAddress(keeper)) throw new Error("Set KEEPER_ADDRESS in contracts/.env");
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("Set ELYSIUM_DEPLOYER_KEY in contracts/.env");
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 99901n) throw new Error(`Wrong chain ${chainId}`);
  const bal = await ethers.provider.getBalance(deployer);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(bal)} HYPE · keeper ${keeper} · pair ${id}`);
  if (bal === 0n) throw new Error("The deployer has no HYPE on Elysium for gas.");

  const pool = new ethers.Contract(P.pool, [
    "function token0() view returns (address)", "function token1() view returns (address)", "function tickSpacing() view returns (int24)",
    "function observe(uint32[]) view returns (int56[], uint160[])",
  ], ethers.provider);
  const [t0, t1, sp] = await Promise.all([pool.token0(), pool.token1(), pool.tickSpacing()]);
  const pairTokens = [t0, t1].map((a) => a.toLowerCase()).sort().join();
  if (pairTokens !== [P.token, WHYPE].map((a) => a.toLowerCase()).sort().join() || sp !== P.spacing) {
    throw new Error(`Unexpected pool: ${t0} / ${t1} / spacing ${sp}`);
  }
  const official = await new ethers.Contract(RAMSES_FACTORY, ["function getPool(address,address,int24) view returns (address)"], ethers.provider)
    .getPool(P.token, WHYPE, P.spacing);
  if (official.toLowerCase() !== P.pool.toLowerCase()) throw new Error(`Pool is not the Ramses factory's: ${official}`);
  await pool.observe([1800, 0]); // reverts if the pool cannot give a 30-minute average

  const f = await (await ethers.getContractFactory("NorceLPVaultFactory")).deploy(P.pool, WHYPE, keeper);
  const r = await f.deploymentTransaction().wait();
  const address = await f.getAddress();
  console.log(`NorceLPVaultFactory ${P.symbol}/WHYPE ${address} (block ${r.blockNumber})`);

  // The app's copy (this repository) and the public repo's deployments file, whichever exist.
  const targets = [path.join(__dirname, "../../app/src/lib/deployment-elysium.json"), path.join(__dirname, "../../deployments/elysium.json")];
  for (const file of targets.filter((t) => fs.existsSync(t))) {
    const dep = JSON.parse(fs.readFileSync(file, "utf8"));
    dep.lpPairs = { ...(dep.lpPairs ?? {}), [id]: { factory: address, deployBlock: r.blockNumber } };
    fs.writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
    console.log(`Wrote ${path.relative(path.join(__dirname, "../.."), file)}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
