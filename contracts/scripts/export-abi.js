// Writes the contract ABIs to ../abi/*.json. Run after `npx hardhat compile`.
const fs = require("node:fs");
const path = require("node:path");

const OUT = path.join(__dirname, "..", "..", "abi");
const CONTRACTS = [
  ["NorceVault.sol", "NorceVault"],
  ["NorceVaultFactory.sol", "NorceVaultFactory"],
  ["elysium/PoolTwapFeed.sol", "PoolTwapFeed"],
  ["elysium/PoolTwapFeed.sol", "FixedUsdFeed"],
  ["elysium/RamsesSwapAdapter.sol", "RamsesSwapAdapter"],
  ["elysium/NorceLPVault.sol", "NorceLPVault"],
  ["elysium/NorceLPVault.sol", "NorceLPVaultFactory"],
];

fs.mkdirSync(OUT, { recursive: true });
for (const [file, name] of CONTRACTS) {
  const art = path.join(__dirname, "..", "artifacts", "contracts", file, `${name}.json`);
  if (!fs.existsSync(art)) continue; // not in this copy
  const { abi } = require(art);
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(abi, null, 2) + "\n");
}
console.log(`ABIs written to ${OUT}`);
