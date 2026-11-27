// Deploys Norce to Robinhood Chain mainnet and writes the addresses for the app.
//
//   ROBINHOOD_DEPLOYER_KEY=0x…   your own deployer key (needs a little ETH on Robinhood Chain for gas)
//   KEEPER_ADDRESS=0x…           the address of the keeper key you will put in Netlify (KEEPER_PRIVATE_KEY)
//   npx hardhat run scripts/deploy-robinhood.js --network robinhood
//
// Set both in contracts/.env (git-ignored). Never commit them.
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");
const cfg = require("../config/robinhood.json");

async function main() {
  if (network.name !== "robinhood" && !process.env.FORK) throw new Error("Run with --network robinhood.");
  const keeper = process.env.KEEPER_ADDRESS;
  if (!keeper || !ethers.isAddress(keeper)) throw new Error("Set KEEPER_ADDRESS in contracts/.env");
  const [deployer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(deployer);
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 4663n) throw new Error(`Wrong chain ${chainId}`);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(bal)} ETH · keeper ${keeper}`);
  if (bal === 0n) throw new Error("The deployer has no ETH on Robinhood Chain for gas.");

  const usd = (n) => ethers.parseEther(String(n));
  const Vaults = await ethers.getContractFactory("NorceVaultFactory");
  const vaultFactory = await Vaults.deploy(
    cfg.router, cfg.stable.address, cfg.stable.feed, cfg.stable.maxStaleness, cfg.yieldVault.address,
    cfg.tokens.map((t) => ({ token: t.address, feed: t.feed, maxStaleness: t.maxStaleness, feeTier: t.feeTier })),
    keeper, cfg.beta.slippageBps, usd(cfg.beta.dailyLimitUsd), usd(cfg.beta.capUsd),
  );
  const vReceipt = await vaultFactory.deploymentTransaction().wait();
  const Treasuries = await ethers.getContractFactory("NorceTreasuryFactory");
  const treasuryFactory = await Treasuries.deploy(cfg.stable.address);
  await treasuryFactory.deploymentTransaction().wait();

  const out = {
    chainId: 4663,
    vaultFactory: await vaultFactory.getAddress(),
    treasuryFactory: await treasuryFactory.getAddress(),
    keeper,
    deployBlock: vReceipt.blockNumber,
  };
  // Read back what the factory will give every vault.
  const tokens = await vaultFactory.tokens();
  if (tokens.length !== cfg.tokens.length) throw new Error("Token list mismatch after deploy.");
  if ((await vaultFactory.betaCapUsd()) !== usd(cfg.beta.capUsd)) throw new Error("Beta cap mismatch.");

  const file = path.join(__dirname, "..", "..", "deployments", "robinhood.json");
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  console.log(`Wrote ${file}. Admin of the vault factory: ${deployer.address} (can only change the beta cap and the operator for new vaults).`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
