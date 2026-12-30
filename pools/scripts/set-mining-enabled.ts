import { network } from "hardhat";
import { getAddress, isAddress } from "viem";

/**
 * Call SpotMiningPool.setMiningEnabled(rewardToken, enabled).
 * Must be sent by the pool operator. Pool must not be paused.
 *
 * Usage:
 *   REWARD_TOKEN=0x... MINING_ENABLED=true npx hardhat run scripts/set-mining-enabled.ts --network local_host
 *   REWARD_TOKEN=0x... MINING_ENABLED=false npx hardhat run scripts/set-mining-enabled.ts --network local_host
 * Optional env:
 *   SPOT_MINING_POOL_ADDRESS  - pool (default: local deploy address)
 *   MINING_ENABLED            - true / false (default: true)
 */

const DEFAULT_POOL = "0x67d269191c92caf3cd7723f116c85e6e9bf55933";

function requireAddress(name: string, value: string | undefined): `0x${string}` {
  const raw = value?.trim();
  if (!raw || !isAddress(raw)) {
    throw new Error(`Missing or invalid ${name}`);
  }
  return getAddress(raw);
}

function parseEnabled(value: string | undefined): boolean {
  if (value == null || value.trim() === "") return true;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`MINING_ENABLED must be true or false, got: ${value}`);
}

async function main() {
  const poolAddress = requireAddress(
    "SPOT_MINING_POOL_ADDRESS",
    process.env.SPOT_MINING_POOL_ADDRESS ?? DEFAULT_POOL,
  );
  const rewardToken = requireAddress("REWARD_TOKEN", process.env.REWARD_TOKEN);
  const enabled = parseEnabled(process.env.MINING_ENABLED);

  const { viem } = await network.getOrCreate();
  const publicClient = await viem.getPublicClient();
  const wallets = await viem.getWalletClients();

  const pool = await viem.getContractAt("SpotMiningPool", poolAddress);
  const operator = getAddress(await pool.read.operator());
  const paused = await pool.read.paused();
  const before = await pool.read.miningEnabled([rewardToken]);

  const wallet = wallets.find(
    (client) => client.account.address.toLowerCase() === operator.toLowerCase(),
  );
  if (!wallet) {
    throw new Error(
      `No configured account matches pool operator ${operator}. Add the operator key to hardhat networks.accounts.`,
    );
  }
  if (paused) {
    throw new Error(`SpotMiningPool ${poolAddress} is paused`);
  }

  console.log("Pool:", poolAddress);
  console.log("Operator:", operator);
  console.log("Reward token:", rewardToken);
  console.log("miningEnabled before:", before);
  console.log("setMiningEnabled:", enabled);

  const poolAsOperator = await viem.getContractAt("SpotMiningPool", poolAddress, {
    client: { public: publicClient, wallet },
  });
  const hash = await poolAsOperator.write.setMiningEnabled([rewardToken, enabled]);
  console.log("tx:", hash);

  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`setMiningEnabled failed: ${hash}`);
  }

  const after = await pool.read.miningEnabled([rewardToken]);
  console.log("miningEnabled after:", after);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
