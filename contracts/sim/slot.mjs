import { rpc } from "./rpc.mjs";
import { ethers } from "ethers";
const keccak256 = ethers.keccak256; const enc = ethers.AbiCoder.defaultAbiCoder();
const pad = (h) => ethers.zeroPadValue(h, 32); const toHex = (n) => ethers.toBeHex(n);
const holder = "0x00000000000000000000000000000000000c0ffe";
for (const [name, token] of [["USDC", "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"], ["WHYPE", "0xbA876237B0F021A6c6D852d6c26E107997cC5E81"]]) {
  const cands = [...Array(60).keys()].map(BigInt);
  cands.push(BigInt("0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00")); // OZ ERC20 ERC-7201
  for (const s of cands) {
    const slot = keccak256(enc.encode(["address","uint256"], [holder, s]));
    const r = rpc("eth_call", [{ to: token, data: "0x70a08231" + holder.slice(2).padStart(64, "0") }, "latest", { [token]: { stateDiff: { [slot]: pad(toHex(12345n)) } } }]);
    if (r.result && BigInt(r.result) === 12345n) { console.log(name, "balance slot", s.toString()); break; }
  }
}
