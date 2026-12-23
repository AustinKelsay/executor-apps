import {
  defineApp,
  defineProvider,
  number,
  object,
  plain,
  query,
  router,
  secrets,
  string,
} from "apps";
import {
  expandScanDescriptors,
  utxosInventory,
  walletsInventory,
  type BitcoinBlockchainInfo,
  type BitcoinRpc,
  type BitcoinWalletInfo,
} from "./inventory.js";

interface BitcoinWatchFields {
  readonly label: string;
  readonly rpcUrl: string;
  readonly rpcUser: string;
  readonly rpcPassword: string;
  readonly descriptorOrWallet: string;
}

const ALLOWED_METHODS = new Set([
  "getwalletinfo",
  "getbalances",
  "getblockchaininfo",
  "listunspent",
  "scantxoutset",
]);

function parseTarget(raw: string): { mode: "wallet"; wallet: string } | { mode: "descriptor"; descriptor: string } {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("wallet:")) {
    const wallet = trimmed.slice("wallet:".length).trim();
    if (!wallet) throw new Error("Empty watch-only wallet name after wallet:");
    return { mode: "wallet", wallet };
  }
  expandScanDescriptors(trimmed);
  return { mode: "descriptor", descriptor: trimmed };
}

function normalizeEndpoint(rpcUrl: string, wallet?: string): string {
  const url = new URL(rpcUrl.trim());
  const isLoopback =
    url.hostname === "127.0.0.1" ||
    url.hostname === "localhost" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("Bitcoin rpcUrl must use https:// (or http:// only for localhost)");
  }
  const base = url.toString().replace(/\/+$/, "");
  return wallet ? `${base}/wallet/${encodeURIComponent(wallet.trim())}` : base;
}

function makeBitcoinRpc(
  ctx: { readonly fetch: typeof fetch; readonly signal: AbortSignal },
  fields: BitcoinWatchFields,
  wallet?: string,
): BitcoinRpc {
  const endpoint = normalizeEndpoint(fields.rpcUrl, wallet);
  const auth = btoa(`${fields.rpcUser}:${fields.rpcPassword}`);
  return async <T>(method: string, params: readonly unknown[] = []): Promise<T> => {
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(`Disallowed Bitcoin RPC method: ${method}`);
    }
    const response = await ctx.fetch(endpoint, {
      method: "POST",
      signal: ctx.signal,
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "1.0", id: "executor-bitcoin-watch", method, params }),
    });
    const text = await response.text();
    let parsed: { result?: T; error?: { code?: number; message?: string } | null } = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (parsed.error) {
      throw Object.assign(
        new Error(`Bitcoin RPC error ${parsed.error.code ?? ""}: ${parsed.error.message ?? "unknown"}`),
        { status: response.status, rpcCode: parsed.error.code },
      );
    }
    if (!response.ok) {
      throw Object.assign(new Error(`Bitcoin RPC HTTP ${response.status}`), {
        status: response.status,
      });
    }
    return parsed.result as T;
  };
}

const bitcoinWatch = defineProvider({
  name: "Bitcoin Core Watch-Only",
  auth: {
    rpc: secrets({
      label: "Bitcoin Core Watch-Only RPC",
      fields: object({
        label: plain(string({ minLength: 1 })),
        rpcUrl: plain(string({ minLength: 1 })),
        rpcUser: plain(string({ minLength: 1 })),
        rpcPassword: string({ minLength: 1 }),
        descriptorOrWallet: string({ minLength: 1 }),
      }),
    }),
  },
  async health({ account, fetch, signal }) {
    const target = parseTarget(account.fields.descriptorOrWallet);
    const label = account.fields.label.trim();
    if (target.mode === "wallet") {
      const rpc = makeBitcoinRpc({ fetch, signal }, account.fields, target.wallet);
      const info = await rpc<BitcoinWalletInfo>("getwalletinfo", []);
      if (info?.private_keys_enabled !== false) {
        throw new Error("Only watch-only Bitcoin Core wallets (disable_private_keys=true) are allowed");
      }
      const walletName = (info.walletname ?? target.wallet).trim();
      return {
        accountInfo: {
          externalId: `${label}:${walletName}`,
          displayName: label || walletName,
        },
      };
    }

    const rpc = makeBitcoinRpc({ fetch, signal }, account.fields);
    const chain = await rpc<BitcoinBlockchainInfo>("getblockchaininfo", []);
    if (!chain?.chain) {
      throw new Error("Bitcoin Core getblockchaininfo returned no chain");
    }
    return {
      accountInfo: {
        externalId: `${label}:descriptor`,
        displayName: label || "Cold Storage",
      },
    };
  },
});

export default defineApp(
  { user: { accounts: { bitcoin: bitcoinWatch.many() } } },
  async ({ user }) => {
    const selectWallets = (filter?: string) => {
      const linked = user?.accounts.bitcoin ?? [];
      if (linked.length === 0) {
        throw new Error("No watch-only Bitcoin Core target is linked. Connect one first.");
      }
      const needle = filter?.trim().toLowerCase();
      if (!needle) return linked;
      const matches = linked.filter((acct) => {
        const ext = (acct.externalId ?? "").toLowerCase();
        const label = acct.fields.label.trim().toLowerCase();
        return ext === needle || label === needle;
      });
      if (matches.length === 0) {
        throw new Error("No linked watch-only Bitcoin target matches the requested filter.");
      }
      return matches;
    };

    const toCallers = (
      ctx: { readonly fetch: typeof fetch; readonly signal: AbortSignal },
      filter?: string,
    ) =>
      selectWallets(filter).map((acct) => {
        const target = parseTarget(acct.fields.descriptorOrWallet);
        const label = acct.fields.label.trim();
        if (target.mode === "wallet") {
          return {
            label: label || target.wallet,
            wallet: target.wallet,
            rpc: makeBitcoinRpc(ctx, acct.fields, target.wallet),
          };
        }
        return {
          label: label || "Cold Storage",
          descriptor: target.descriptor,
          rpc: makeBitcoinRpc(ctx, acct.fields),
        };
      });

    const wallets = query(
      {
        description:
          "Read-only balances, UTXO counts, and chain height for linked Bitcoin Core watch-only descriptors or wallets.",
        input: object({
          wallet: string().optional(),
          maxRange: number().optional(),
        }),
      },
      async (ctx, input) => walletsInventory(toCallers(ctx, input.wallet), { maxRange: input.maxRange }),
    );

    const utxos = query(
      {
        description:
          "Read-only list of unspent outputs (UTXOs) for linked Bitcoin Core watch-only descriptors or wallets.",
        input: object({
          wallet: string().optional(),
          maxRange: number().optional(),
        }),
      },
      async (ctx, input) => utxosInventory(toCallers(ctx, input.wallet), { maxRange: input.maxRange }),
    );

    const tools = router(
      { wallets, utxos },
      {
        title: "Bitcoin Core Watch-Only",
        description:
          "Strictly read-only Bitcoin Core watch-only descriptor scanner (scantxoutset) and watch-only wallet balances (private keys prohibited).",
      },
    );
    return { tools };
  },
);
