// JSON-RPC over curl with retries: the public Elysium RPC sometimes resets TLS connections.
import { execFileSync } from "node:child_process";
export const RPC = process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz";
export function rpc(method, params) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  for (let i = 0; ; i++) {
    try {
      const out = execFileSync("curl", ["-s", "--retry", "3", "-X", "POST", RPC, "-H", "content-type: application/json", "--data-binary", "@-"], { input: body }).toString();
      return JSON.parse(out);
    } catch (e) {
      if (i >= 5) throw e;
    }
  }
}
