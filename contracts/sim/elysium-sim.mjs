// Simulates the whole Elysium setup on Elysium mainnet state, read-only, through one eth_call:
// deploy feeds + Ramses adapter + vault factory, open a vault, buy and sell HYPE, check the guards.
// Nothing is signed or sent. Run: npx hardhat compile && node sim/elysium-sim.mjs
//
// (Used instead of a Hardhat fork test where the local EVM binary cannot run.)
import fs from "node:fs";
import { ethers } from "ethers";
import { rpc } from "./rpc.mjs";

const cfg = JSON.parse(fs.readFileSync(new URL("../config/elysium.json", import.meta.url)));
const art = JSON.parse(fs.readFileSync(new URL("../artifacts/contracts/sim/ElysiumSim.sol/ElysiumSim.json", import.meta.url)));
const hype = cfg.tokens[0];
const coder = ethers.AbiCoder.defaultAbiCoder();

// The sim contract's address is the creation address of `from` at its current nonce.
const from = "0x000000000000000000000000000000000000dEaD";
const nonce = BigInt(rpc("eth_getTransactionCount", [from, "latest"]).result);
const sim = ethers.getCreateAddress({ from, nonce });
const BALANCE_SLOT = 51n; // found with sim/slot.mjs
const balSlot = ethers.keccak256(coder.encode(["address", "uint256"], [sim, BALANCE_SLOT]));

const args = coder.encode(
  ["address", "address", "address", "address", "uint32", "uint24"],
  [cfg.stable.address, hype.address, hype.pool, cfg.ramsesRouter, cfg.twapWindow, hype.feeTier],
);
const block = rpc("eth_blockNumber", []).result;
const res = rpc("eth_call", [
  { from, data: art.bytecode + args.slice(2), gas: "0x" + (200_000_000).toString(16) },
  block,
  { [cfg.stable.address]: { stateDiff: { [balSlot]: ethers.zeroPadValue(ethers.toBeHex(1_000n * 10n ** 6n), 32) } } },
]);
if (res.error) {
  console.error("Simulation reverted:", JSON.stringify(res.error));
  process.exit(1);
}
const [r] = coder.decode(
  ["tuple(uint256 hypeUsd,uint256 stableUsd,uint256 boughtHype,uint256 soldBackUsdc,bool floorReverted,bool strangerBlocked,uint256 adapterLeftUsdc,uint256 adapterLeftHype,uint256 withdrawn)"],
  res.result,
);
const hypeUsd = Number(ethers.formatEther(r.hypeUsd));
const bought = Number(ethers.formatEther(r.boughtHype));
const back = Number(ethers.formatUnits(r.soldBackUsdc, 6));
console.log(`Elysium block ${BigInt(block)}`);
console.log(`HYPE/USD (30m TWAP via vault): ${hypeUsd.toFixed(4)} · USDC/USD: ${ethers.formatEther(r.stableUsd)}`);
console.log(`200 USDC -> ${bought.toFixed(6)} HYPE (~$${(bought * hypeUsd).toFixed(2)}) -> ${back.toFixed(4)} USDC`);
console.log(`floor above pool reverts: ${r.floorReverted} · stranger blocked: ${r.strangerBlocked}`);
console.log(`left in adapter: ${r.adapterLeftUsdc} USDC units, ${r.adapterLeftHype} HYPE units · owner withdrew ${ethers.formatUnits(r.withdrawn, 6)} USDC`);

const checks = [
  ["HYPE price is sane", hypeUsd > 1 && hypeUsd < 10_000],
  ["USDC is 1.00", r.stableUsd === 10n ** 18n],
  ["buy filled within 1% of the TWAP", bought * hypeUsd > 200 * 0.99],
  ["round trip lost under 2%", back > 196],
  ["operator floor guard", r.floorReverted],
  ["only the operator trades", r.strangerBlocked],
  ["adapter keeps nothing", r.adapterLeftUsdc === 0n && r.adapterLeftHype === 0n],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failed++;
}
process.exit(failed ? 1 : 0);
