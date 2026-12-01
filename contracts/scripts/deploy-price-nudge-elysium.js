// Deploys V4PriceNudge on Elysium (moves an EMPTY v4 pool to a target price; used once before the burn pool's first liquidity).
//   npx hardhat run scripts/deploy-price-nudge-elysium.js --network elysium
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");
async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const file = path.join(__dirname, "../../app/src/lib/deployment-elysium.json");
  const dep = JSON.parse(fs.readFileSync(file, "utf8"));
  if (dep.burnHook?.priceNudge) return console.log(`Already deployed: ${dep.burnHook.priceNudge}`);
  const c = await (await ethers.getContractFactory("V4PriceNudge")).deploy(dep.burnHook.poolManager);
  await c.deploymentTransaction().wait();
  dep.burnHook.priceNudge = await c.getAddress();
  fs.writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
  console.log(`V4PriceNudge ${dep.burnHook.priceNudge}`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
