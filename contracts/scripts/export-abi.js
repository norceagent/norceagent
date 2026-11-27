// Writes the contract ABIs to ../abi/*.json. Run after `npx hardhat compile`.
const fs = require("node:fs");
const path = require("node:path");

const OUT = path.join(__dirname, "..", "..", "abi");
const CONTRACTS = [
  ["NorceVault.sol", "NorceVault"],
  ["NorceVaultFactory.sol", "NorceVaultFactory"],
  ["NorceTreasury.sol", "NorceTreasury"],
  ["NorceTreasury.sol", "NorceTreasuryFactory"],
  ["elysium/PoolTwapFeed.sol", "PoolTwapFeed"],
  ["elysium/PoolTwapFeed.sol", "FixedUsdFeed"],
  ["elysium/RamsesSwapAdapter.sol", "RamsesSwapAdapter"],
];

fs.mkdirSync(OUT, { recursive: true });
for (const [file, name] of CONTRACTS) {
  const { abi } = require(path.join(__dirname, "..", "artifacts", "contracts", file, `${name}.json`));
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(abi, null, 2) + "\n");
}
console.log(`ABIs written to ${OUT}`);
