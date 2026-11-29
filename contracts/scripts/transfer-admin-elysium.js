// Moves the Elysium vault factory's admin role from the deployer to NEW_ADMIN (contracts/.env).
// The admin can only change the beta cap and the keeper for new vaults; it never touches vault funds.
// transferAdmin is one step with no undo, so this script checks the address first and only sends with CONFIRM=yes.
//
//   npx hardhat run scripts/transfer-admin-elysium.js --network elysium              (check only)
//   CONFIRM=yes npx hardhat run scripts/transfer-admin-elysium.js --network elysium   (send)
const { ethers, network } = require("hardhat");
const dep = require("../../app/src/lib/deployment-elysium.json");

async function main() {
  if (network.name !== "elysium") throw new Error("Run with --network elysium.");
  const raw = (process.env.NEW_ADMIN || "").trim();
  if (!raw) throw new Error("Set NEW_ADMIN in contracts/.env to the address of the new admin wallet.");
  if (!ethers.isAddress(raw)) throw new Error(`NEW_ADMIN is not a valid address: ${raw}`);
  const to = ethers.getAddress(raw);
  if (to === ethers.ZeroAddress) throw new Error("NEW_ADMIN is the zero address; that would give up admin for good.");
  const [signer] = await ethers.getSigners();
  const factory = await ethers.getContractAt("NorceVaultFactory", dep.vaultFactory, signer);
  const admin = await factory.admin();
  const keeper = await factory.defaultOperator();
  if (admin.toLowerCase() !== signer.address.toLowerCase()) throw new Error(`The key in .env (${signer.address}) is not the admin (${admin}).`);
  if (to.toLowerCase() === admin.toLowerCase()) throw new Error("NEW_ADMIN is already the admin.");
  if (to.toLowerCase() === keeper.toLowerCase()) throw new Error("NEW_ADMIN is the keeper; use a different wallet, that is the point of moving it.");
  const code = await ethers.provider.getCode(to);
  console.log(`Factory   ${dep.vaultFactory}`);
  console.log(`Admin now ${admin}`);
  console.log(`New admin ${to}${code !== "0x" ? " (a contract)" : " (a normal wallet)"}`);
  if (process.env.CONFIRM !== "yes") {
    console.log("\nCheck only: nothing was sent. If the new admin address is right, run again with CONFIRM=yes.");
    return;
  }
  const tx = await factory.transferAdmin(to);
  console.log(`Sent ${tx.hash}`);
  await tx.wait();
  const after = await factory.admin();
  if (after !== to) throw new Error(`Admin is ${after}, expected ${to}`);
  console.log(`Done. The factory admin is now ${after}.`);
}

main().catch((e) => { console.error(e.message ?? e); process.exitCode = 1; });
