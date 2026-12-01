// Creates the Ramses V3 NORCE/WHYPE pool on Elysium (tick spacing 200) at the current market price of the
// launchpad's Uniswap v4 NORCE/HYPE pool, and widens its price history so a 30-minute average keeps working.
//
//   ELYSIUM_DEPLOYER_KEY=0x…   your own deployer key (needs a little HYPE for gas), in contracts/.env
//   npx hardhat run scripts/create-norce-pool-elysium.js --network elysium
const { ethers, network } = require("hardhat");

const NORCE = "0x528bd0520a3e568252653115df608058c6f6aaee";
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const RAMSES_FACTORY = "0x29cd8852FF040CfE74fb20277A121eD1293AFb41";
const SPACING = 200;
const V4_POOL = "0xa95e9ca9acf544f4fa1f863e032c3caff18c5861755c59b75b17353b7639be8d";
const CARDINALITY = 100;

async function marketPrice() {
  // NORCE priced in HYPE on the launchpad pool, as GeckoTerminal reads it.
  const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/elysium/pools/${V4_POOL}`, { headers: { accept: "application/json" } });
  const a = (await r.json()).data.attributes;
  const p = Number(a.base_token_price_native_currency);
  if (!(p > 1e-9 && p < 1e-4)) throw new Error(`Unexpected NORCE price in HYPE: ${p}`);
  return p;
}

async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("Set ELYSIUM_DEPLOYER_KEY in contracts/.env");
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 99901n) throw new Error(`Wrong chain ${chainId}`);
  console.log(`Deployer ${deployer.address} · ${ethers.formatEther(await ethers.provider.getBalance(deployer))} HYPE`);

  const factory = new ethers.Contract(RAMSES_FACTORY, [
    "function getPool(address,address,int24) view returns (address)",
    "function createPool(address,address,int24,uint160) returns (address)",
  ], deployer);
  let pool = await factory.getPool(NORCE, WHYPE, SPACING);
  if (pool === ethers.ZeroAddress) {
    // token0 is NORCE (lower address), token1 WHYPE: the pool price is WHYPE per NORCE; both have 18 decimals.
    if (NORCE.toLowerCase() > WHYPE.toLowerCase()) throw new Error("Token order changed");
    const price = await marketPrice();
    const sqrt = BigInt(Math.floor(Math.sqrt(price) * 2 ** 48)) * 2n ** 48n;
    console.log(`Creating NORCE/WHYPE spacing ${SPACING} at ${price} HYPE per NORCE`);
    await (await factory.createPool(NORCE, WHYPE, SPACING, sqrt)).wait();
    pool = await factory.getPool(NORCE, WHYPE, SPACING);
  }
  console.log(`Pool ${pool}`);
  const p = new ethers.Contract(pool, [
    "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
    "function increaseObservationCardinalityNext(uint16)",
    "function fee() view returns (uint24)",
  ], deployer);
  const s = await p.slot0();
  if (Number(s.observationCardinalityNext) < CARDINALITY) await (await p.increaseObservationCardinalityNext(CARDINALITY)).wait();
  const s2 = await p.slot0();
  console.log(`tick ${s2.tick} · cardinalityNext ${s2.observationCardinalityNext} · fee ${await p.fee()}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
