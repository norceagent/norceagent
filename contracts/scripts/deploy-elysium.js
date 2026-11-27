// Deploys Norce to Elysium mainnet (chain 99901) and writes the addresses for the app.
//
//   ELYSIUM_DEPLOYER_KEY=0x…   your own deployer key (needs a little HYPE on Elysium for gas)
//   KEEPER_ADDRESS=0x…         the address of the keeper key you put in Netlify (KEEPER_PRIVATE_KEY);
//                              the same keeper can serve Robinhood Chain and Elysium
//   npx hardhat run scripts/deploy-elysium.js --network elysium
//
// Set both in contracts/.env (git-ignored). Never commit them.
//
// Elysium has no Chainlink feeds yet, so each token gets a PoolTwapFeed (30-minute pool average)
// and USDC a fixed 1 USD feed. Its liquidity is in Ramses V3, so the vaults swap through
// RamsesSwapAdapter. NorceVault itself is the same contract as on Robinhood Chain.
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
  const bal = await ethers.provider.getBalance(deployer);
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 99901n) throw new Error(`Wrong chain ${chainId}`);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(bal)} HYPE · keeper ${keeper}`);
  if (bal === 0n) throw new Error("The deployer has no HYPE on Elysium for gas.");

  const deploy = async (name, ...args) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    const r = await c.deploymentTransaction().wait();
    console.log(`${name} ${await c.getAddress()}`);
    return { c, address: await c.getAddress(), block: r.blockNumber };
  };

  const usdFeed = await deploy("FixedUsdFeed", `${cfg.stable.symbol} / USD (fixed 1.00)`);
  const feeds = {};
  for (const t of cfg.tokens) {
    feeds[t.symbol] = (await deploy("PoolTwapFeed", t.pool, t.address, cfg.twapWindow, ethers.ZeroAddress, `${t.symbol} / USD (${cfg.twapWindow / 60}m TWAP)`)).address;
  }
  const adapter = await deploy("RamsesSwapAdapter", cfg.ramsesRouter);

  const usd = (n) => ethers.parseEther(String(n));
  const vaultFactory = await deploy(
    "NorceVaultFactory",
    adapter.address, cfg.stable.address, usdFeed.address, cfg.stable.maxStaleness, cfg.yieldVault.address,
    cfg.tokens.map((t) => ({ token: t.address, feed: feeds[t.symbol], maxStaleness: t.maxStaleness, feeTier: t.feeTier })),
    keeper, cfg.beta.slippageBps, usd(cfg.beta.dailyLimitUsd), usd(cfg.beta.capUsd),
  );
  const treasuryFactory = await deploy("NorceTreasuryFactory", cfg.stable.address);

  // Read back what the factory will give every vault.
  const tokens = await vaultFactory.c.tokens();
  if (tokens.length !== cfg.tokens.length) throw new Error("Token list mismatch after deploy.");
  if ((await vaultFactory.c.betaCapUsd()) !== usd(cfg.beta.capUsd)) throw new Error("Beta cap mismatch.");

  const out = {
    chainId: 99901,
    vaultFactory: vaultFactory.address,
    treasuryFactory: treasuryFactory.address,
    keeper,
    deployBlock: usdFeed.block,
    router: adapter.address,
    stableFeed: usdFeed.address,
    feeds,
  };
  const file = path.join(__dirname, "..", "..", "deployments", "elysium.json");
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  console.log(`Wrote ${file}. Admin of the vault factory: ${deployer.address} (can only change the beta cap and the operator for new vaults).`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
