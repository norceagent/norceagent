require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// Robinhood Chain (4663). FORK=1 runs tests against a local copy of mainnet.
const RPC = process.env.ROBINHOOD_RPC_URL || "https://robinhood.drpc.org";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" },
  },
  networks: {
    hardhat: process.env.FORK ? { forking: { url: RPC }, chainId: 4663 } : {},
    // Deploys sign with ROBINHOOD_DEPLOYER_KEY from contracts/.env. Use your own key; never commit it.
    robinhood: {
      url: RPC,
      chainId: 4663,
      accounts: process.env.ROBINHOOD_DEPLOYER_KEY ? [process.env.ROBINHOOD_DEPLOYER_KEY] : [],
    },
  },
  mocha: { timeout: 300_000 },
};
