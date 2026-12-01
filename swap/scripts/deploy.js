const { ethers } = require("hardhat");

const name = "Orbix DAO";
const symbol = "OBX";
const totalSupply = ethers.parseUnits("100000000000", 18);
const usdcAmount = ethers.parseUnits("10000000", 18);

function pairCreatedFromReceipt(factory, receipt) {
  for (const log of receipt.logs) {
    try {
      const parsed = factory.interface.parseLog(log);
      if (parsed && parsed.name === "PairCreated") {
        return {
          ercs20: parsed.args.ercs20,
          name: parsed.args.name,
          symbol: parsed.args.symbol,
          decimals: parsed.args.decimals,
          totalSupply: parsed.args.totalSupply,
          usdcSeedAmount: parsed.args.usdcSeedAmount,
          founderAmount: parsed.args.founderAmount,
        };
      }
    } catch {
      /* unrelated log */
    }
  }
  throw new Error("PairCreated event not found in receipt");
}

async function main() {
  const [deployer] = await ethers.getSigners();

  const factory = await ethers.deployContract("ERCS20Factory");
  const factoryAddr = await factory.getAddress();
  console.log("ERCS20Factory:", factoryAddr);

  const tx = await factory.create(name, symbol, totalSupply, usdcAmount, deployer.address);
  const receipt = await tx.wait();
  const created = pairCreatedFromReceipt(factory, receipt);
  console.log("ERCS20 token:", created.ercs20);
  console.log("PairCreated:", {
    name: created.name,
    symbol: created.symbol,
    decimals: created.decimals.toString(),
    totalSupply: created.totalSupply.toString(),
    usdcSeedAmount: created.usdcSeedAmount.toString(),
    founderAmount: created.founderAmount.toString(),
  });

}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
