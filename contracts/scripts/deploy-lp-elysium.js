// Deploys the LP vault factory on Elysium mainnet (chain 99901) and writes its address for the app.
//
//   ELYSIUM_DEPLOYER_KEY=0x…   your own deployer key (needs a little HYPE for gas), in contracts/.env
//   KEEPER_ADDRESS=0x…         the keeper key's address (KEEPER_PRIVATE_KEY on Netlify), in contracts/.env
//   npx hardhat run scripts/deploy-lp-elysium.js --network elysium
//
// One factory for the pinned Ramses V3 USDC/WHYPE pool. Each wallet creates its own NorceLPVault from it;
// new vaults get the keeper as operator, and each owner controls (or removes) their own vault's operator.
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");
const cfg = require("../config/elysium.json");

async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const keeper = process.env.KEEPER_ADDRESS;
  if (!keeper || !ethers.isAddress(keeper)) throw new Error("Set KEEPER_ADDRESS in contracts/.env");
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("Set ELYSIUM_DEPLOYER_KEY in contracts/.env");
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 99901n) throw new Error(`Wrong chain ${chainId}`);
  const bal = await ethers.provider.getBalance(deployer);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(bal)} HYPE · keeper ${keeper}`);
  if (bal === 0n) throw new Error("The deployer has no HYPE on Elysium for gas.");

  const hype = cfg.tokens.find((t) => t.symbol === "HYPE");
  const pool = new ethers.Contract(hype.pool, ["function token0() view returns (address)", "function token1() view returns (address)", "function tickSpacing() view returns (int24)"], ethers.provider);
  const [t0, t1, sp] = await Promise.all([pool.token0(), pool.token1(), pool.tickSpacing()]);
  if (t0.toLowerCase() !== cfg.stable.address.toLowerCase() || t1.toLowerCase() !== hype.address.toLowerCase() || sp !== 50n) {
    throw new Error(`Unexpected pool: ${t0} / ${t1} / spacing ${sp}`);
  }

  const f = await (await ethers.getContractFactory("NorceLPVaultFactory")).deploy(hype.pool, hype.address, keeper);
  const r = await f.deploymentTransaction().wait();
  const address = await f.getAddress();
  console.log(`NorceLPVaultFactory ${address} (block ${r.blockNumber})`);

  // The app's copy (this repository) and the public repo's deployments file, whichever exist.
  const targets = [path.join(__dirname, "../../app/src/lib/deployment-elysium.json"), path.join(__dirname, "../../deployments/elysium.json")];
  for (const file of targets.filter((t) => fs.existsSync(t))) {
    const dep = JSON.parse(fs.readFileSync(file, "utf8"));
    dep.lpFactory = address;
    dep.lpDeployBlock = r.blockNumber;
    fs.writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
    console.log(`Wrote ${path.relative(path.join(__dirname, "../.."), file)}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
