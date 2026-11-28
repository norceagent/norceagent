require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// Elysium (99901), Kinetiq's Hyperliquid L2. FORK=1 runs tests against a local copy of mainnet.
const RPC = process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" },
  },
  networks: {
    hardhat: process.env.FORK ? { forking: { url: RPC }, chainId: 99901 } : {},
    // Deploys sign with ELYSIUM_DEPLOYER_KEY from contracts/.env. Use your own key; never commit it.
    elysium: {
      url: RPC,
      chainId: 99901,
      accounts: process.env.ELYSIUM_DEPLOYER_KEY ? [process.env.ELYSIUM_DEPLOYER_KEY] : [],
    },
  },
  mocha: { timeout: 300_000 },
};
