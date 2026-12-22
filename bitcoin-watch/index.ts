import {
  defineApp,
  defineProvider,
  object,
  plain,
  query,
  router,
  secrets,
  string,
} from "apps";
import {
  utxosInventory,
  walletsInventory,
  type BitcoinRpc,
  type BitcoinWalletInfo,
} from "./inventory.js";

interface BitcoinWatchFields {
  readonly label: string;
  readonly rpcUrl: string;
  readonly rpcUser: string;
  readonly rpcPassword: string;
  readonly wallet: string;
}

const ALLOWED_METHODS = new Set([
  "getwalletinfo",
  "getbalances",
  "getblockchaininfo",
  "listunspent",
]);

function normalizeWalletEndpoint(rpcUrl: string, wallet: string): string {
  const url = new URL(rpcUrl.trim());
  const isLoopback =
    url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("Bitcoin rpcUrl must use https:// (or http:// only for localhost)");
  }
  const base = url.toString().replace(/\/+$/, "");
  return `${base}/wallet/${encodeURIComponent(wallet.trim())}`;
}

function makeBitcoinRpc(
  ctx: { readonly fetch: typeof fetch; readonly signal: AbortSignal },
  fields: BitcoinWatchFields,
): BitcoinRpc {
  const endpoint = normalizeWalletEndpoint(fields.rpcUrl, fields.wallet);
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
    if (!response.ok) {
      const msg = parsed.error?.message ? `: ${parsed.error.message}` : "";
      throw Object.assign(new Error(`Bitcoin RPC HTTP ${response.status}${msg}`), {
        status: response.status,
      });
    }
    if (parsed.error) {
      throw new Error(`Bitcoin RPC error ${parsed.error.code ?? ""}: ${parsed.error.message ?? "unknown"}`);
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
        wallet: plain(string({ minLength: 1 })),
        rpcUser: plain(string({ minLength: 1 })),
        rpcPassword: string({ minLength: 1 }),
      }),
    }),
  },
  async health({ account, fetch, signal }) {
    const rpc = makeBitcoinRpc({ fetch, signal }, account.fields);
    const info = await rpc<BitcoinWalletInfo>("getwalletinfo", []);
    if (info?.private_keys_enabled !== false) {
      throw new Error("Only watch-only Bitcoin Core wallets (disable_private_keys=true) are allowed");
    }
    const walletName = (info.walletname ?? account.fields.wallet).trim();
    const label = account.fields.label.trim() || walletName;
    return {
      accountInfo: {
        externalId: `${label}:${walletName}`,
        displayName: label,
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
        throw new Error("No watch-only Bitcoin Core wallet is linked. Connect one first.");
      }
      const needle = filter?.trim().toLowerCase();
      if (!needle) return linked;
      const matches = linked.filter((acct) => {
        const ext = (acct.externalId ?? "").toLowerCase();
        const label = acct.fields.label.trim().toLowerCase();
        const w = acct.fields.wallet.trim().toLowerCase();
        return ext === needle || label === needle || w === needle;
      });
      if (matches.length === 0) {
        throw new Error("No linked watch-only Bitcoin wallet matches the requested filter.");
      }
      return matches;
    };

    const wallets = query(
      {
        description:
          "Read-only balances, UTXO counts, and chain height for linked Bitcoin Core watch-only wallets.",
        input: object({
          wallet: string().optional(),
        }),
      },
      async (ctx, input) =>
        walletsInventory(
          selectWallets(input.wallet).map((acct) => ({
            label: acct.fields.label.trim() || acct.fields.wallet,
            wallet: acct.fields.wallet.trim(),
            rpc: makeBitcoinRpc(ctx, acct.fields),
          })),
        ),
    );

    const utxos = query(
      {
        description:
          "Read-only list of unspent outputs (UTXOs) for linked Bitcoin Core watch-only wallets.",
        input: object({
          wallet: string().optional(),
        }),
      },
      async (ctx, input) =>
        utxosInventory(
          selectWallets(input.wallet).map((acct) => ({
            label: acct.fields.label.trim() || acct.fields.wallet,
            wallet: acct.fields.wallet.trim(),
            rpc: makeBitcoinRpc(ctx, acct.fields),
          })),
        ),
    );

    const tools = router(
      { wallets, utxos },
      {
        title: "Bitcoin Core Watch-Only",
        description:
          "Strictly read-only Bitcoin Core watch-only wallet balances and UTXOs (private keys disabled).",
      },
    );
    return { tools };
  },
);
