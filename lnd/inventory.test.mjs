import test from "node:test";
import assert from "node:assert/strict";
import {
  assertReadOnlyMacaroon,
  channelsInventory,
  formatBtcFromSats,
  formatSats,
  nodesInventory,
} from "./inventory.ts";

function buildTestLndMacaroonHex(ops) {
  const enc = new TextEncoder();
  const varint = (n) => {
    const out = [];
    let v = n;
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(v);
    return out;
  };
  const lenDelim = (field, data) => [...varint((field << 3) | 2), ...varint(data.length), ...data];
  const proto = [];
  for (const op of ops) {
    const opBuf = [...lenDelim(1, [...enc.encode(op.entity)])];
    for (const act of op.actions) {
      opBuf.push(...lenDelim(2, [...enc.encode(act)]));
    }
    proto.push(...lenDelim(3, opBuf));
  }
  const id = [0x03, ...proto];
  const loc = [...enc.encode("lnd")];
  const sig = new Array(32).fill(0xaa);
  const full = [0x02, 0x01, ...varint(loc.length), ...loc, 0x02, ...varint(id.length), ...id, 0x00, 0x00, 0x06, ...varint(sig.length), ...sig];
  return full.map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("assertReadOnlyMacaroon accepts LND readonly macaroon and refuses admin/write macaroons", () => {
  const roHex = buildTestLndMacaroonHex([
    { entity: "info", actions: ["read"] },
    { entity: "onchain", actions: ["read"] },
    { entity: "offchain", actions: ["read"] },
  ]);
  assert.doesNotThrow(() => assertReadOnlyMacaroon(roHex));

  const adminHex = buildTestLndMacaroonHex([
    { entity: "info", actions: ["read"] },
    { entity: "onchain", actions: ["read", "write"] },
  ]);
  assert.throws(() => assertReadOnlyMacaroon(adminHex), /over-privileged/i);
  assert.throws(() => assertReadOnlyMacaroon("0000deadbeef0000"), /unsupported/i);
});

test("formatSats and formatBtcFromSats format integers and strings accurately without float drift", () => {
  assert.equal(formatSats(0), "0 sats");
  assert.equal(formatSats("42500000"), "42,500,000 sats");
  assert.equal(formatBtcFromSats(100_000_000n), "1.00000000 BTC");
  assert.equal(formatBtcFromSats(42_500_000n), "0.42500000 BTC");
  assert.equal(formatBtcFromSats(123n), "0.00000123 BTC");
  assert.equal(formatBtcFromSats(-500n), "-0.00000500 BTC");
});

test("nodesInventory aggregates two LND nodes with exact satoshi totals and liquidity", async () => {
  const res = await nodesInventory(
    [
      {
        label: "Tower LND 1",
        get: async (path) => {
          if (path === "/v1/getinfo") {
            return {
              identity_pubkey: "02aaaa",
              alias: "alpha-node",
              synced_to_chain: true,
              block_height: 890123,
              num_active_channels: 10,
              num_inactive_channels: 2,
              num_pending_channels: 1,
              num_peers: 12,
            };
          }
          if (path === "/v1/balance/blockchain") {
            return {
              confirmed_balance: "17500000",
              unconfirmed_balance: "50000",
            };
          }
          if (path === "/v1/balance/channels") {
            return {
              local_balance: { sat: "25000000" },
              remote_balance: { sat: "18000000" },
              pending_open_local_balance: { sat: "100000" },
              unsettled_local_balance: { sat: "0" },
            };
          }
          throw new Error(`unexpected ${path}`);
        },
      },
      {
        label: "Tower LND 2",
        get: async (path) => {
          if (path === "/v1/getinfo") {
            return {
              identity_pubkey: "03bbbb",
              alias: "beta-node",
              synced_to_chain: false,
              block_height: 890100,
              num_active_channels: 0,
              num_inactive_channels: 0,
              num_pending_channels: 0,
              num_peers: 3,
            };
          }
          if (path === "/v1/balance/blockchain") {
            return { confirmed_balance: "0", unconfirmed_balance: "0" };
          }
          if (path === "/v1/balance/channels") {
            return { local_balance: { sat: "0" }, remote_balance: { sat: "0" } };
          }
          throw new Error(`unexpected ${path}`);
        },
      },
    ],
    { sleep: async () => {} },
  );

  assert.equal(res.total, 2);
  assert.deepEqual(res.nodes[0], {
    id: "02aaaa",
    label: "Tower LND 1",
    alias: "alpha-node",
    synced: "synced",
    blockHeight: "890123",
    channels: "10 active / 12 total",
    peers: "12",
    totalBtc: "0.42650000 BTC",
    totalSats: "42,650,000 sats",
    lightningLocal: "25,000,000 sats",
    pendingLocal: "100,000 sats",
    lightningRemote: "18,000,000 sats",
    onchainConfirmed: "17,500,000 sats",
    onchainUnconfirmed: "50,000 sats",
    summary:
      "Tower LND 1 (alpha-node) • Total: 0.42650000 BTC • Outbound: 25,000,000 sats • Inbound: 18,000,000 sats • On-chain: 17,500,000 sats • 10 active / 12 total • synced",
  });
  assert.equal(res.nodes[1].synced, "syncing");
  assert.equal(res.nodes[1].totalBtc, "0.00000000 BTC");
});

test("channelsInventory lists channels with capacity and local/remote balances", async () => {
  const res = await channelsInventory(
    [
      {
        label: "Tower LND 1",
        get: async (path) => {
          assert.equal(path, "/v1/channels");
          return {
            channels: [
              {
                chan_id: "900100200300",
                remote_pubkey: "02peer1234567890",
                active: true,
                capacity: "5000000",
                local_balance: "3000000",
                remote_balance: "1990000",
              },
            ],
          };
        },
      },
    ],
    { sleep: async () => {} },
  );

  assert.equal(res.total, 1);
  assert.deepEqual(res.channels[0], {
    id: "Tower LND 1:900100200300",
    node: "Tower LND 1",
    channelId: "900100200300",
    remotePubkey: "02peer1234567890",
    active: "active",
    capacity: "5,000,000 sats",
    localBalance: "3,000,000 sats",
    remoteBalance: "1,990,000 sats",
    summary:
      "Tower LND 1 • Channel 900100200300 • active • Local: 3,000,000 sats / Remote: 1,990,000 sats (Cap: 5,000,000 sats)",
  });
});

test("malformed responses and 401 fail immediately while 503 retries with backoff", async () => {
  await assert.rejects(
    nodesInventory([{ label: "Bad", get: async () => ({ alias: "no-pubkey" }) }], {
      sleep: async () => {},
    }),
  );

  let attempts = 0;
  const delays = [];
  const res = await nodesInventory(
    [
      {
        label: "Retry Node",
        get: async (path) => {
          if (path === "/v1/getinfo") {
            attempts += 1;
            if (attempts === 1) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
            return { identity_pubkey: "02ok", alias: "ok", synced_to_chain: true, block_height: 890000 };
          }
          if (path === "/v1/balance/blockchain") return { confirmed_balance: "1000", unconfirmed_balance: "0" };
          return { local_balance: { sat: "0" }, remote_balance: { sat: "0" } };
        },
      },
    ],
    { sleep: async (ms) => delays.push(ms) },
  );
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1000]);
  assert.equal(res.nodes[0].totalSats, "1,000 sats");

  let authAttempts = 0;
  await assert.rejects(
    nodesInventory(
      [
        {
          label: "Auth Fail",
          get: async () => {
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
