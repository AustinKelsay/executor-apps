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
  assertReadOnlyMacaroon,
  channelsInventory,
  nodesInventory,
  type LndGet,
  type LndGetInfo,
} from "./inventory.js";

const ALLOWED_PATHS = new Set([
  "/v1/getinfo",
  "/v1/balance/blockchain",
  "/v1/balance/channels",
  "/v1/channels",
]);

interface LndFields {
  readonly label: string;
  readonly restUrl: string;
  readonly macaroonHex: string;
}

function normalizeBaseUrl(raw: string): string {
  const url = new URL(raw.trim());
  const isLoopback =
    url.hostname === "127.0.0.1" ||
    url.hostname === "localhost" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("LND restUrl must use https:// (or http:// only for localhost)");
  }
  return url.toString().replace(/\/+$/, "");
}

function makeLndGetter(
  ctx: { readonly fetch: typeof fetch; readonly signal: AbortSignal },
  fields: LndFields,
): LndGet {
  const base = normalizeBaseUrl(fields.restUrl);
  const mac = fields.macaroonHex.trim();
  assertReadOnlyMacaroon(mac);
  return async <T>(path: string): Promise<T> => {
    if (!ALLOWED_PATHS.has(path)) {
      throw new Error(`Disallowed LND REST path: ${path}`);
    }
    const response = await ctx.fetch(`${base}${path}`, {
      method: "GET",
      signal: ctx.signal,
      headers: {
        "Grpc-Metadata-macaroon": mac,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw Object.assign(new Error(`LND HTTP ${response.status} on ${path}`), {
        status: response.status,
      });
    }
    return (await response.json()) as T;
  };
}

const lnd = defineProvider({
  name: "LND Read-Only",
  auth: {
    macaroon: secrets({
      label: "LND Read-Only Macaroon",
      fields: object({
        label: plain(string({ minLength: 1 })),
        restUrl: plain(string({ minLength: 1 })),
        macaroonHex: string({ minLength: 1 }),
      }),
    }),
  },
  async health({ account, fetch, signal }) {
    const get = makeLndGetter({ fetch, signal }, account.fields);
    const info = await get<LndGetInfo>("/v1/getinfo");
    if (!info?.identity_pubkey) {
      throw new Error("LND /v1/getinfo returned no identity_pubkey");
    }
    return {
      accountInfo: {
        externalId: info.identity_pubkey,
        displayName: account.fields.label.trim() || info.alias || info.identity_pubkey.slice(0, 12),
      },
    };
  },
});

export default defineApp(
  { user: { accounts: { lnd: lnd.many() } } },
  async ({ user }) => {
    const selectNodes = (filter?: string) => {
      const linked = user?.accounts.lnd ?? [];
      if (linked.length === 0) {
        throw new Error("No LND node is linked. Connect a node with its readonly.macaroon first.");
      }
      const needle = filter?.trim().toLowerCase();
      if (!needle) return linked;
      const matches = linked.filter((acct) => {
        const ext = (acct.externalId ?? "").toLowerCase();
        const label = acct.fields.label.trim().toLowerCase();
        return ext === needle || label === needle;
      });
      if (matches.length === 0) {
        throw new Error("No linked LND node matches the requested filter.");
      }
      return matches;
    };

    const nodes = query(
      {
        description:
          "Read-only balances, Lightning outbound/inbound liquidity, channel counts, and sync status for linked LND nodes.",
        input: object({
          node: string().optional(),
        }),
      },
      async (ctx, input) =>
        nodesInventory(
          selectNodes(input.node).map((acct) => ({
            label: acct.fields.label.trim() || acct.externalId,
            get: makeLndGetter(ctx, acct.fields),
          })),
        ),
    );

    const channels = query(
      {
        description:
          "Read-only list of open Lightning channels with local and remote liquidity for linked LND nodes.",
        input: object({
          node: string().optional(),
        }),
      },
      async (ctx, input) =>
        channelsInventory(
          selectNodes(input.node).map((acct) => ({
            label: acct.fields.label.trim() || acct.externalId,
            get: makeLndGetter(ctx, acct.fields),
          })),
        ),
    );

    const tools = router(
      { nodes, channels },
      {
        title: "LND Read-Only",
        description:
          "Strictly read-only LND node balances, Lightning liquidity, and channel status via readonly.macaroon.",
      },
    );
    return { tools };
  },
);
