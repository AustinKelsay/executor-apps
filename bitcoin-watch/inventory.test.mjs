import test from "node:test";
import assert from "node:assert/strict";
import {
  btcToSats,
  expandScanDescriptors,
  utxosInventory,
  walletsInventory,
} from "./inventory.ts";

test("btcToSats converts BTC amounts to exact integer satoshis", () => {
  assert.equal(btcToSats(0), 0n);
  assert.equal(btcToSats(1.25), 125_000_000n);
  assert.equal(btcToSats(0.00000001), 1n);
  assert.equal(btcToSats(21.12345678), 2_112_345_678n);
});

test("expandScanDescriptors handles multipath <0;1>, ranged descriptors, addresses, and refuses private keys", () => {
  assert.deepEqual(
    expandScanDescriptors("wpkh([deadbeef/84h/0h/0h]xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz/<0;1>/*)"),
    [
      {
        desc: "wpkh([deadbeef/84h/0h/0h]xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz/0/*)",
        range: [0, 1000],
      },
      {
        desc: "wpkh([deadbeef/84h/0h/0h]xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz/1/*)",
        range: [0, 1000],
      },
    ],
  );
  assert.deepEqual(expandScanDescriptors("addr(bc1qexampleaddress123)\naddr(bc1qexampleaddress456)"), [
    "addr(bc1qexampleaddress123)",
    "addr(bc1qexampleaddress456)",
  ]);
  assert.deepEqual(
    expandScanDescriptors(
      "wsh(sortedmulti(2,xpubA/<0;1>/*,xpubB/<0;1>/*))#abcd1234",
      2000,
    ),
    [
      { desc: "wsh(sortedmulti(2,xpubA/0/*,xpubB/0/*))", range: [0, 2000] },
      { desc: "wsh(sortedmulti(2,xpubA/1/*,xpubB/1/*))", range: [0, 2000] },
    ],
  );
  assert.throws(() => expandScanDescriptors("arbitrary text not a descriptor"), /unsupported/i);
  assert.throws(
    () => expandScanDescriptors("wpkh(92Pg46rUhgTT7romnV7iGW6W1gbGdeezqdbJCzShkCsYNzyyNcc)"),
    /private key/i,
  );
  assert.throws(
    () => expandScanDescriptors("wpkh(xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi/0/*)"),
    /private key/i,
  );
  assert.throws(
    () => expandScanDescriptors("wpkh(zprvAWgYBBk7JR8Gjrh4UJQ2uJdG1r3WNRRfURiABBE3RvMXYSrRJL62XuezvGdPvG6GFBZduosCc1YP5wixPox7zhZLfiUm8aunE96BBa4Kei5/0/*)"),
    /private key/i,
  );
});

test("walletsInventory scans descriptors via scantxoutset on pruned wallet-less nodes", async () => {
  const calls = [];
  const res = await walletsInventory(
    [
      {
        label: "Cold Vault",
        descriptor: "wpkh(xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz/<0;1>/*)",
        rpc: async (method, params) => {
          calls.push({ method, params });
          if (method === "getblockchaininfo") {
            return { chain: "main", blocks: 981252 };
          }
          if (method === "scantxoutset") {
            return {
              success: true,
              height: 981252,
              total_amount: 1.75,
              unspents: [
                { txid: "aaa", vout: 0, amount: 1.25, height: 700000 },
                { txid: "bbb", vout: 1, amount: 0.5, height: 850000 },
              ],
            };
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    ],
    { sleep: async () => {} },
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "getblockchaininfo");
  assert.equal(calls[1].method, "scantxoutset");
  assert.equal(calls[1].params[0], "start");
  assert.equal(calls[1].params[1].length, 2);
  assert.equal(res.total, 1);
  assert.deepEqual(res.wallets[0], {
    id: "Cold Vault:descriptor",
    label: "Cold Vault",
    wallet: "descriptor",
    chain: "main",
    blockHeight: "981252",
    scanRange: "0..1000",
    balanceBtc: "1.75000000 BTC",
    balanceSats: "175,000,000 sats",
    confirmedBtc: "1.75000000 BTC",
    unconfirmedBtc: "0.00000000 BTC",
    utxos: "2",
    descriptors: "true",
    summary:
      "Cold Vault (descriptor, range 0..1000) • Balance: 1.75000000 BTC (175,000,000 sats) • 2 UTXOs • main @ 981252",
  });
});

test("utxosInventory scans descriptors via scantxoutset and computes confirmations", async () => {
  const res = await utxosInventory(
    [
      {
        label: "Cold Vault",
        descriptor: "addr(bc1qexampleaddress123)",
        rpc: async (method) => {
          if (method === "scantxoutset") {
            return {
              success: true,
              height: 981252,
              total_amount: 0.5,
              unspents: [{ txid: "txscan1", vout: 0, amount: 0.5, height: 981200 }],
            };
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    ],
    { sleep: async () => {} },
  );

  assert.equal(res.total, 1);
  assert.deepEqual(res.utxos[0], {
    id: "Cold Vault:txscan1:0",
    wallet: "Cold Vault",
    txid: "txscan1",
    vout: "0",
    amountBtc: "0.50000000 BTC",
    amountSats: "50,000,000 sats",
    confirmations: "53",
    label: "",
    summary: "Cold Vault • 0.50000000 BTC (50,000,000 sats) • 53 confs • txscan1:0",
  });
});

test("utxosInventory scopes IDs per watch target and legacy watchonly balances are summed", async () => {
  const utxos = await utxosInventory(
    [
      {
        label: "Vault A",
        descriptor: "addr(bc1qexampleaddress123)",
        rpc: async () => ({
          success: true,
          height: 900000,
          total_amount: 0.25,
          unspents: [{ txid: "sharedtx", vout: 0, amount: 0.25, height: 899990 }],
        }),
      },
      {
        label: "Vault B",
        descriptor: "addr(bc1qexampleaddress123)",
        rpc: async () => ({
          success: true,
          height: 900000,
          total_amount: 0.25,
          unspents: [{ txid: "sharedtx", vout: 0, amount: 0.25, height: 899990 }],
        }),
      },
    ],
    { sleep: async () => {} },
  );
  assert.deepEqual(
    utxos.utxos.map((u) => u.id),
    ["Vault A:sharedtx:0", "Vault B:sharedtx:0"],
  );

  const legacy = await walletsInventory(
    [
      {
        label: "Legacy Watch",
        wallet: "legacy-w",
        rpc: async (method) => {
          if (method === "getwalletinfo") return { walletname: "legacy-w", private_keys_enabled: false, descriptors: false };
          if (method === "getbalances") return { watchonly: { trusted: 1.5, untrusted_pending: 0, immature: 0 } };
          if (method === "getblockchaininfo") return { chain: "main", blocks: 900000 };
          return [{ txid: "t1", vout: 0, amount: 1.5, confirmations: 10 }];
        },
      },
    ],
    { sleep: async () => {} },
  );
  assert.equal(legacy.wallets[0].balanceBtc, "1.50000000 BTC");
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
    scanRange: "wallet",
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
