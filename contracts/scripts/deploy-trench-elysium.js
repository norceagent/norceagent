// Deploys the trench vault factory on Elysium mainnet (chain 99901) and writes its address for the app.
//
//   ELYSIUM_DEPLOYER_KEY=0x…   your own deployer key (needs a little HYPE for gas), in contracts/.env
//   KEEPER_ADDRESS=0x…         the keeper key's address (KEEPER_PRIVATE_KEY on Netlify), in contracts/.env
//   NEW_ADMIN=0x…              the admin that may change the keeper (not the keeper), in contracts/.env
//   npx hardhat run scripts/deploy-trench-elysium.js --network elysium
//
// Each wallet creates its own NorceTrenchVault from the factory; new vaults get the keeper as operator. The operator
// can only swap HYPE for tokens and back, and add or remove one-sided HYPE liquidity, within the owner's limits;
// only the owner withdraws.
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");

async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const keeper = process.env.KEEPER_ADDRESS;
  const admin = process.env.NEW_ADMIN;
  if (!keeper || !ethers.isAddress(keeper)) throw new Error("Set KEEPER_ADDRESS in contracts/.env");
  if (!admin || !ethers.isAddress(admin)) throw new Error("Set NEW_ADMIN in contracts/.env");
  if (admin.toLowerCase() === keeper.toLowerCase()) throw new Error("NEW_ADMIN must not be the keeper.");
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("Set ELYSIUM_DEPLOYER_KEY in contracts/.env");
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 99901n) throw new Error(`Wrong chain ${chainId}`);
  const bal = await ethers.provider.getBalance(deployer);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(bal)} HYPE · keeper ${keeper} · admin ${admin}`);
  if (bal === 0n) throw new Error("The deployer has no HYPE on Elysium for gas.");

  const f = await (await ethers.getContractFactory("NorceTrenchFactory")).deploy(admin, keeper);
  const r = await f.deploymentTransaction().wait();
  const address = await f.getAddress();
  console.log(`NorceTrenchFactory ${address} (block ${r.blockNumber})`);
  console.log(`keeper ${await f.keeper()} · admin ${await f.admin()}`);

  const targets = [path.join(__dirname, "../../app/src/lib/deployment-elysium.json"), path.join(__dirname, "../../deployments/elysium.json")];
  for (const file of targets.filter((t) => fs.existsSync(t))) {
    const dep = JSON.parse(fs.readFileSync(file, "utf8"));
    dep.trenchFactory = address;
    dep.trenchDeployBlock = r.blockNumber;
    fs.writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
    console.log(`Wrote ${path.relative(path.join(__dirname, "../.."), file)}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
