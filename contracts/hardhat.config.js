require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// Robinhood Chain (4663) and Elysium (99901). FORK=1 runs tests against a local copy of mainnet;
// FORK_CHAIN=elysium forks Elysium instead of Robinhood Chain.
const RPC = process.env.ROBINHOOD_RPC_URL || "https://robinhood.drpc.org";
const ELYSIUM_RPC = process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz";
const forkElysium = process.env.FORK_CHAIN === "elysium";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" },
  },
  networks: {
    hardhat: process.env.FORK
      ? { forking: { url: forkElysium ? ELYSIUM_RPC : RPC }, chainId: forkElysium ? 99901 : 4663 }
      : {},
    // Deploys sign with ROBINHOOD_DEPLOYER_KEY from contracts/.env. Use your own key; never commit it.
    robinhood: {
      url: RPC,
      chainId: 4663,
      accounts: process.env.ROBINHOOD_DEPLOYER_KEY ? [process.env.ROBINHOOD_DEPLOYER_KEY] : [],
    },
    // Elysium deploys sign with ELYSIUM_DEPLOYER_KEY (needs a little HYPE on Elysium for gas).
    elysium: {
      url: ELYSIUM_RPC,
      chainId: 99901,
      accounts: process.env.ELYSIUM_DEPLOYER_KEY ? [process.env.ELYSIUM_DEPLOYER_KEY] : [],
    },
  },
  mocha: { timeout: 300_000 },
};
