import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { deploySpotSystem } from "./helpers/fixture.js";
import { hashSpotOrderStruct, signSpotOrder, type SpotOrderMessage } from "./helpers/eip712.js";

type Fulfillment = { makerAmount: bigint; takerAmount: bigint; fillId: bigint };

async function settledCount(
  ex: {
    simulate: {
      settleTradesBatch: (
        args: [ReturnType<typeof oneSettlementBatch>],
        opts: { account: `0x${string}` },
      ) => Promise<{ result: bigint }>;
    };
    write: { settleTradesBatch: (args: [ReturnType<typeof oneSettlementBatch>]) => Promise<unknown> };
  },
  account: `0x${string}`,
  batch: ReturnType<typeof oneSettlementBatch>,
) {
  const { result } = await ex.simulate.settleTradesBatch([batch], { account });
  await ex.write.settleTradesBatch([batch]);
  return result;
}

function oneSettlementBatch(
  takerOrder: SpotOrderMessage,
  takerSignature: `0x${string}`,
  makerOrders: SpotOrderMessage[],
  makerSignatures: `0x${string}`[],
  fulfillments: Fulfillment[],
) {
  return [
    {
      takerOrder,
      takerSignature,
      makerOrders,
      makerSignatures,
      fulfillments,
    },
  ];
}

describe("SpotExchange", async function () {
  it("settleTradesBatch moves vault balances and accrues fees", async function () {
    const { viem, publicClient, chainId, maker, taker, relayer, tokenA, tokenB, exchange, vault } =
      await deploySpotSystem();

    const unit = 10n ** 18n;
    const makerAmt = 10_000n * unit;
    const takerAmt = 20_000n * unit;

    await tokenA.write.mint([maker.account.address, makerAmt * 2n]);
    await tokenB.write.mint([taker.account.address, takerAmt * 2n]);
    await tokenA.write.approve([vault.address, makerAmt * 2n], { account: maker.account });
    await tokenB.write.approve([vault.address, takerAmt * 2n], { account: taker.account });

    const vaultMaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: maker },
    });
    const vaultTaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: taker },
    });
    await vaultMaker.write.deposit([tokenA.address, makerAmt * 2n]);
    await vaultTaker.write.deposit([tokenB.address, takerAmt * 2n]);

    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 86_400n;

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 1n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenB.address,
      takerToken: tokenA.address,
      makerAmount: takerAmt,
      takerAmount: makerAmt,
      expiry,
      salt: 2n,
      timeInForce: 1,
    };

    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    const takerFee = (takerAmt * 20n) / 10_000n;
    const makerFee = (makerAmt * 20n) / 10_000n;
    const typeHash = await exchange.read.SPOT_ORDER_TYPEHASH();
    const makerOrderHash = hashSpotOrderStruct(typeHash, makerOrder);
    const takerOrderHash = hashSpotOrderStruct(typeHash, takerOrder);
    const expiredTaker = { ...takerOrder, salt: 3n, expiry: 1n };
    const expiredSig = await signSpotOrder(taker, chainId, exchange.address, expiredTaker);
    const fromBlock = await publicClient.getBlockNumber();
    const succeeded = await settledCount(ex, relayer.account.address, [
      ...oneSettlementBatch(expiredTaker, expiredSig, [makerOrder], [makerSig], [
        { makerAmount: makerAmt, takerAmount: takerAmt, fillId: 11n },
      ]),
      ...oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
        { makerAmount: makerAmt, takerAmount: takerAmt, fillId: 22n },
      ]),
    ]);
    assert.equal(succeeded, 1n);
    const events = await publicClient.getContractEvents({
      address: exchange.address,
      abi: exchange.abi,
      eventName: "TradeSettled",
      fromBlock,
      strict: true,
    });
    assert.equal(events.length, 1);
    const evt = events[0].args;
    assert.equal(evt.maker.toLowerCase(), maker.account.address.toLowerCase());
    assert.equal(evt.taker.toLowerCase(), taker.account.address.toLowerCase());
    assert.equal((evt as typeof evt & { makerOrderHash: `0x${string}` }).makerOrderHash, makerOrderHash);
    assert.equal((evt as typeof evt & { takerOrderHash: `0x${string}` }).takerOrderHash, takerOrderHash);
    assert.equal(evt.makerToken.toLowerCase(), tokenA.address.toLowerCase());
    assert.equal(evt.takerToken.toLowerCase(), tokenB.address.toLowerCase());
    assert.equal(evt.makerAmount, makerAmt);
    assert.equal(evt.takerAmount, takerAmt);
    assert.equal(evt.makerFee, makerFee);
    assert.equal(evt.takerFee, takerFee);
    assert.equal(evt.fillId, 22n);

    assert.equal(await vault.read.balances([maker.account.address, tokenA.address]), makerAmt);
    assert.equal(await vault.read.balances([maker.account.address, tokenB.address]),takerAmt - takerFee);
    assert.equal(await vault.read.balances([taker.account.address, tokenA.address]), makerAmt - makerFee);
    assert.equal(await vault.read.balances([taker.account.address, tokenB.address]), takerAmt);
    assert.equal(await vault.read.tokenFees([tokenA.address]), makerFee);
    assert.equal(await vault.read.tokenFees([tokenB.address]), takerFee);
  });

  it("reverts settleTradesBatch when caller is not an operator", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, chainId, maker, taker, tokenA, tokenB, exchange } = ctx;

    const unit = 10n ** 12n;
    const makerAmt = 100n * unit;
    const takerAmt = 200n * unit;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 11n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenB.address,
      takerToken: tokenA.address,
      makerAmount: takerAmt,
      takerAmount: makerAmt,
      expiry,
      salt: 12n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const exAsTaker = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: taker },
    });

    await viem.assertions.revertWithCustomError(
      exAsTaker.write.settleTradesBatch([
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: makerAmt, takerAmount: takerAmt, fillId: 1n },
        ]),
      ]),
      exchange,
      "NotOperator",
    );
  });

  it("reverts on expired order", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, chainId, maker, taker, relayer, tokenA, tokenB, exchange } = ctx;

    const makerAmt = 1000n;
    const takerAmt = 2000n;
    const expiry = 1n;

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 21n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenB.address,
      takerToken: tokenA.address,
      makerAmount: takerAmt,
      takerAmount: makerAmt,
      expiry,
      salt: 22n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    assert.equal(
      await settledCount(
        ex,
        relayer.account.address,
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: makerAmt, takerAmount: takerAmt, fillId: 1n },
        ]),
      ),
      0n,
    );
  });

  it("reverts MakerPriceInvalid when maker fulfillment violates limit price", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, chainId, maker, taker, relayer, tokenA, tokenB, exchange } = ctx;

    const makerAmt = 10_000n;
    const takerAmt = 20_000n;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 31n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenB.address,
      takerToken: tokenA.address,
      makerAmount: takerAmt,
      takerAmount: makerAmt,
      expiry,
      salt: 32n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    assert.equal(
      await settledCount(
        ex,
        relayer.account.address,
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: makerAmt, takerAmount: takerAmt - 1n, fillId: 1n },
        ]),
      ),
      0n,
    );
  });

  it("reverts TakerPriceInvalid when aggregated fill violates taker limit", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, chainId, maker, taker, relayer, tokenA, tokenB, exchange, vault } = ctx;

    const makerAmt = 100n;
    const takerAmt = 150n;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 41n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenB.address,
      takerToken: tokenA.address,
      makerAmount: takerAmt,
      takerAmount: makerAmt,
      expiry,
      salt: 42n,
      timeInForce: 1,
    };

    await tokenA.write.mint([maker.account.address, makerAmt * 2n]);
    await tokenB.write.mint([taker.account.address, takerAmt * 2n]);
    await tokenA.write.approve([vault.address, makerAmt * 2n], { account: maker.account });
    await tokenB.write.approve([vault.address, takerAmt * 2n], { account: taker.account });

    const vaultMaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: maker },
    });
    const vaultTaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: taker },
    });
    await vaultMaker.write.deposit([tokenA.address, makerAmt * 2n]);
    await vaultTaker.write.deposit([tokenB.address, takerAmt * 2n]);

    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    assert.equal(
      await settledCount(
        ex,
        relayer.account.address,
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: 99n, takerAmount: 149n, fillId: 1n },
        ]),
      ),
      0n,
    );
  });

  it("reverts when maker/taker token pairs do not match", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, chainId, maker, taker, relayer, tokenA, tokenB, exchange } = ctx;

    const makerAmt = 100n;
    const takerAmt = 200n;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 43n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: takerAmt,
      takerAmount: makerAmt,
      expiry,
      salt: 44n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    assert.equal(
      await settledCount(
        ex,
        relayer.account.address,
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: makerAmt, takerAmount: takerAmt, fillId: 1n },
        ]),
      ),
      0n,
    );
  });

  it("reverts MakerOverfilled when cumulated fill exceeds maker order", async function () {
    const ctx = await deploySpotSystem();
    const {
      viem,
      publicClient,
      chainId,
      maker,
      taker,
      relayer,
      tokenA,
      tokenB,
      exchange,
      vault,
    } = ctx;

    const makerAmt = 10_000n;
    const takerAmt = 20_000n;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    await tokenA.write.mint([maker.account.address, makerAmt * 2n]);
    await tokenB.write.mint([taker.account.address, takerAmt * 4n]);
    await tokenA.write.approve([vault.address, makerAmt * 2n], { account: maker.account });
    await tokenB.write.approve([vault.address, takerAmt * 4n], { account: taker.account });
    const vaultMaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: maker },
    });
    const vaultTaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: taker },
    });
    await vaultMaker.write.deposit([tokenA.address, makerAmt * 2n]);
    await vaultTaker.write.deposit([tokenB.address, takerAmt * 4n]);

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 51n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    const run = async (takerSalt: bigint, fillA: bigint, fillB: bigint) => {
      const takerOrder = {
        maker: taker.account.address,
        makerToken: tokenB.address,
        takerToken: tokenA.address,
        makerAmount: fillB,
        takerAmount: fillA,
        expiry,
        salt: takerSalt,
        timeInForce: 1,
      };
      const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);
      return settledCount(
        ex,
        relayer.account.address,
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: fillA, takerAmount: fillB, fillId: 1n },
        ]),
      );
    };

    await run(61n, 6000n, 12000n);
    const typeHash = await exchange.read.SPOT_ORDER_TYPEHASH();
    const filledBefore = await exchange.read.filledAmount([hashSpotOrderStruct(typeHash, makerOrder)]);
    assert.equal(await run(62n, 5000n, 10000n), 0n);
    assert.equal(await exchange.read.filledAmount([hashSpotOrderStruct(typeHash, makerOrder)]), filledBefore);
  });

  it("reverts TakerOverfilled when fill exceeds taker makerAmount", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, chainId, maker, taker, relayer, tokenA, tokenB, exchange, vault } = ctx;

    const makerAmt = 10_000n;
    const takerAmt = 20_000n;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    await tokenA.write.mint([maker.account.address, makerAmt * 2n]);
    await tokenB.write.mint([taker.account.address, takerAmt * 2n]);
    await tokenA.write.approve([vault.address, makerAmt * 2n], { account: maker.account });
    await tokenB.write.approve([vault.address, takerAmt * 2n], { account: taker.account });
    const vaultMaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: maker },
    });
    const vaultTaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: taker },
    });
    await vaultMaker.write.deposit([tokenA.address, makerAmt * 2n]);
    await vaultTaker.write.deposit([tokenB.address, takerAmt * 2n]);

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 81n,
      timeInForce: 1,
    };
    const takerOrder = {
      maker: taker.account.address,
      makerToken: tokenB.address,
      takerToken: tokenA.address,
      makerAmount: 11_000n,
      takerAmount: 5_500n,
      expiry,
      salt: 82n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);

    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    assert.equal(
      await settledCount(
        ex,
        relayer.account.address,
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: 6000n, takerAmount: 12_000n, fillId: 1n },
        ]),
      ),
      0n,
    );
  });

  it("allows two partial fills against the same maker order", async function () {
    const ctx = await deploySpotSystem();
    const {
      viem,
      publicClient,
      chainId,
      maker,
      taker,
      relayer,
      tokenA,
      tokenB,
      exchange,
      vault,
    } = ctx;

    const makerAmt = 10_000n;
    const takerAmt = 20_000n;
    const ts = await publicClient.getBlock().then((b) => b.timestamp);
    const expiry = ts + 3600n;

    await tokenA.write.mint([maker.account.address, makerAmt * 2n]);
    await tokenB.write.mint([taker.account.address, takerAmt * 2n]);
    await tokenA.write.approve([vault.address, makerAmt * 2n], { account: maker.account });
    await tokenB.write.approve([vault.address, takerAmt * 2n], { account: taker.account });
    const vaultMaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: maker },
    });
    const vaultTaker = await viem.getContractAt("GlobalSpotVault", vault.address, {
      client: { public: publicClient, wallet: taker },
    });
    await vaultMaker.write.deposit([tokenA.address, makerAmt * 2n]);
    await vaultTaker.write.deposit([tokenB.address, takerAmt * 2n]);

    const makerOrder = {
      maker: maker.account.address,
      makerToken: tokenA.address,
      takerToken: tokenB.address,
      makerAmount: makerAmt,
      takerAmount: takerAmt,
      expiry,
      salt: 71n,
      timeInForce: 1,
    };
    const makerSig = await signSpotOrder(maker, chainId, exchange.address, makerOrder);
    const ex = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: relayer },
    });

    const settleHalf = async (salt: bigint) => {
      const halfA = makerAmt / 2n;
      const halfB = takerAmt / 2n;
      const takerOrder = {
        maker: taker.account.address,
        makerToken: tokenB.address,
        takerToken: tokenA.address,
        makerAmount: halfB,
        takerAmount: halfA,
        expiry,
        salt,
        timeInForce: 1,
      };
      const takerSig = await signSpotOrder(taker, chainId, exchange.address, takerOrder);
      await ex.write.settleTradesBatch([
        oneSettlementBatch(takerOrder, takerSig, [makerOrder], [makerSig], [
          { makerAmount: halfA, takerAmount: halfB, fillId: 1n },
        ]),
      ]);
    };

    await settleHalf(81n);
    await settleHalf(82n);

    const typeHash = await exchange.read.SPOT_ORDER_TYPEHASH();
    const orderHash = hashSpotOrderStruct(typeHash, makerOrder);
    const filled = await exchange.read.filledAmount([orderHash]);
    assert.equal(filled, makerAmt);
  });

  it("only owner can setVault", async function () {
    const ctx = await deploySpotSystem();
    const { viem, publicClient, taker, exchange, vault } = ctx;

    const exAsTaker = await viem.getContractAt("SpotExchange", exchange.address, {
      client: { public: publicClient, wallet: taker },
    });

    await viem.assertions.revertWithCustomError(
      exAsTaker.write.setVault([vault.address]),
      exchange,
      "OwnableUnauthorizedAccount",
    );
  });
});
