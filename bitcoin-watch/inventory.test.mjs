import test from "node:test";
import assert from "node:assert/strict";
import { btcToSats, utxosInventory, walletsInventory } from "./inventory.ts";

test("btcToSats converts BTC amounts to exact integer satoshis", () => {
  assert.equal(btcToSats(0), 0n);
  assert.equal(btcToSats(1.25), 125_000_000n);
  assert.equal(btcToSats(0.00000001), 1n);
  assert.equal(btcToSats(21.12345678), 2_112_345_678n);
});

test("walletsInventory reads watch-only Bitcoin Core wallet balances, UTXO count, and chain height", async () => {
  const methods = [];
  const res = await walletsInventory(
    [
      {
        label: "Cold Storage",
        wallet: "cold-watch",
        rpc: async (method) => {
          methods.push(method);
          if (method === "getwalletinfo") {
            return {
              walletname: "cold-watch",
              private_keys_enabled: false,
              descriptors: true,
            };
          }
          if (method === "getbalances") {
            return {
              mine: {
                trusted: 1.25,
                untrusted_pending: 0.001,
                immature: 0,
              },
            };
          }
          if (method === "getblockchaininfo") {
            return { chain: "main", blocks: 890555 };
          }
          if (method === "listunspent") {
            return [
              { txid: "aaa", vout: 0, amount: 1.0, confirmations: 100, spendable: false },
              { txid: "bbb", vout: 1, amount: 0.25, confirmations: 12, spendable: false },
              { txid: "ccc", vout: 0, amount: 0.001, confirmations: 0, spendable: false },
            ];
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    ],
    { sleep: async () => {} },
  );

  assert.deepEqual(methods, ["getwalletinfo", "getbalances", "getblockchaininfo", "listunspent"]);
  assert.equal(res.total, 1);
  assert.deepEqual(res.wallets[0], {
    id: "Cold Storage:cold-watch",
    label: "Cold Storage",
    wallet: "cold-watch",
    chain: "main",
    blockHeight: "890555",
    balanceBtc: "1.25100000 BTC",
    balanceSats: "125,100,000 sats",
    confirmedBtc: "1.25000000 BTC",
    unconfirmedBtc: "0.00100000 BTC",
    utxos: "3",
    descriptors: "true",
    summary:
      "Cold Storage (cold-watch) • Balance: 1.25100000 BTC (125,100,000 sats) • 3 UTXOs • main @ 890555",
  });
});

test("walletsInventory strictly refuses any wallet with private_keys_enabled: true", async () => {
  await assert.rejects(
    walletsInventory(
      [
        {
          label: "Hot Wallet",
          wallet: "hot",
          rpc: async (method) => {
            if (method === "getwalletinfo") {
              return { walletname: "hot", private_keys_enabled: true, descriptors: true };
            }
            throw new Error("should not call further RPCs");
          },
        },
      ],
      { sleep: async () => {} },
    ),
    /watch-only/i,
  );
});

test("utxosInventory lists watch-only UTXOs and refuses hot wallets", async () => {
  const res = await utxosInventory(
    [
      {
        label: "Cold Storage",
        wallet: "cold-watch",
        rpc: async (method) => {
          if (method === "getwalletinfo") {
            return { walletname: "cold-watch", private_keys_enabled: false };
          }
          if (method === "listunspent") {
            return [
              { txid: "txid123", vout: 2, amount: 0.5, confirmations: 42, spendable: false, label: "vault" },
            ];
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    ],
    { sleep: async () => {} },
  );

  assert.equal(res.total, 1);
  assert.deepEqual(res.utxos[0], {
    id: "txid123:2",
    wallet: "Cold Storage",
    txid: "txid123",
    vout: "2",
    amountBtc: "0.50000000 BTC",
    amountSats: "50,000,000 sats",
    confirmations: "42",
    label: "vault",
    summary: "Cold Storage • 0.50000000 BTC (50,000,000 sats) • 42 confs • vault • txid123:2",
  });
});

test("transient 503 retries with backoff while 401 fails immediately", async () => {
  let attempts = 0;
  const delays = [];
  const res = await walletsInventory(
    [
      {
        label: "Retry Watch",
        wallet: "w1",
        rpc: async (method) => {
          if (method === "getwalletinfo") {
            attempts += 1;
            if (attempts === 1) throw Object.assign(new Error("Busy"), { status: 503 });
            return { walletname: "w1", private_keys_enabled: false, descriptors: true };
          }
          if (method === "getbalances") return { mine: { trusted: 0, untrusted_pending: 0, immature: 0 } };
          if (method === "getblockchaininfo") return { chain: "main", blocks: 890000 };
          return [];
        },
      },
    ],
    { sleep: async (ms) => delays.push(ms) },
  );
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1000]);
  assert.equal(res.wallets[0].balanceBtc, "0.00000000 BTC");

  let authAttempts = 0;
  await assert.rejects(
    walletsInventory(
      [
        {
          label: "Bad Auth",
          wallet: "w1",
          rpc: async () => {
            authAttempts += 1;
            throw Object.assign(new Error("Unauthorized"), { status: 401 });
          },
        },
      ],
      { sleep: async () => {} },
    ),
  );
  assert.equal(authAttempts, 1);
});
