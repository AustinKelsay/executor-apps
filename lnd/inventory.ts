export interface LndGetInfo {
  readonly identity_pubkey?: string | null;
  readonly alias?: string | null;
  readonly synced_to_chain?: boolean | null;
  readonly block_height?: number | null;
  readonly num_active_channels?: number | null;
  readonly num_inactive_channels?: number | null;
  readonly num_pending_channels?: number | null;
  readonly num_peers?: number | null;
}

export interface LndWalletBalance {
  readonly confirmed_balance?: string | number | null;
  readonly unconfirmed_balance?: string | number | null;
}

export interface LndChannelBalance {
  readonly local_balance?: { readonly sat?: string | number | null } | null;
  readonly remote_balance?: { readonly sat?: string | number | null } | null;
  readonly pending_open_local_balance?: { readonly sat?: string | number | null } | null;
  readonly unsettled_local_balance?: { readonly sat?: string | number | null } | null;
}

export interface LndChannel {
  readonly chan_id?: string | null;
  readonly remote_pubkey?: string | null;
  readonly active?: boolean | null;
  readonly capacity?: string | number | null;
  readonly local_balance?: string | number | null;
  readonly remote_balance?: string | number | null;
}

export interface LndChannelsResponse {
  readonly channels?: readonly LndChannel[] | null;
}

export type LndGet = <T>(path: string) => Promise<T>;

export interface LndNodeCaller {
  readonly label?: string;
  readonly get: LndGet;
}

export interface LndOptions {
  readonly sleep?: (ms: number) => Promise<void>;
}

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const SATS_PER_BTC = 100_000_000n;

function isRetryableError(err: unknown): boolean {
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status: unknown }).status)
      : NaN;
  if (status === 429 || (status >= 500 && status <= 504)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504)\b/i.test(msg);
}

async function withRetry<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length || !isRetryableError(err)) throw err;
      await sleep(RETRY_DELAYS_MS[attempt++]);
    }
  }
}

export function parseSats(value: string | number | bigint | null | undefined): bigint {
  if (value === null || value === undefined || value === "") return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Invalid satoshi number");
    return BigInt(Math.trunc(value));
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error("Invalid satoshi string");
  }
  return BigInt(trimmed);
}

export function formatSats(value: string | number | bigint | null | undefined): string {
  const n = parseSats(value);
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped} sats`;
}

export function formatBtcFromSats(sats: bigint): string {
  const neg = sats < 0n;
  const abs = neg ? -sats : sats;
  const whole = abs / SATS_PER_BTC;
  const frac = (abs % SATS_PER_BTC).toString().padStart(8, "0");
  return `${neg ? "-" : ""}${whole.toString()}.${frac} BTC`;
}

export async function nodesInventory(
  callers: readonly LndNodeCaller[],
  options: LndOptions = {},
) {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nodes = [];

  for (const node of callers) {
    const info = await withRetry(() => node.get<LndGetInfo>("/v1/getinfo"), sleep);
    if (!info?.identity_pubkey || typeof info.identity_pubkey !== "string") {
      throw new Error("Malformed LND getinfo response (missing identity_pubkey)");
    }
    const walletBal = await withRetry(
      () => node.get<LndWalletBalance>("/v1/balance/blockchain"),
      sleep,
    );
    const chanBal = await withRetry(
      () => node.get<LndChannelBalance>("/v1/balance/channels"),
      sleep,
    );

    const label = (node.label ?? "").trim() || (info.alias ?? "").trim() || info.identity_pubkey.slice(0, 12);
    const alias = (info.alias ?? "").trim() || label;
    const synced = info.synced_to_chain ? "synced" : "syncing";
    const blockHeight = String(info.block_height ?? 0);
    const active = info.num_active_channels ?? 0;
    const totalChans = active + (info.num_inactive_channels ?? 0);
    const channels = `${active} active / ${totalChans} total`;
    const peers = String(info.num_peers ?? 0);

    const onchainConfirmedSats = parseSats(walletBal?.confirmed_balance);
    const onchainUnconfirmedSats = parseSats(walletBal?.unconfirmed_balance);
    const lightningLocalSats =
      parseSats(chanBal?.local_balance?.sat) +
      parseSats(chanBal?.pending_open_local_balance?.sat) +
      parseSats(chanBal?.unsettled_local_balance?.sat);
    const lightningRemoteSats = parseSats(chanBal?.remote_balance?.sat);
    const totalSatsVal = onchainConfirmedSats + onchainUnconfirmedSats + lightningLocalSats;

    const totalBtc = formatBtcFromSats(totalSatsVal);
    const totalSats = formatSats(totalSatsVal);
    const lightningLocal = formatSats(lightningLocalSats);
    const lightningRemote = formatSats(lightningRemoteSats);
    const onchainConfirmed = formatSats(onchainConfirmedSats);
    const onchainUnconfirmed = formatSats(onchainUnconfirmedSats);

    const summary = `${label} (${alias}) • Total: ${totalBtc} • Outbound: ${lightningLocal} • Inbound: ${lightningRemote} • On-chain: ${onchainConfirmed} • ${channels} • ${synced}`;

    nodes.push({
      id: info.identity_pubkey,
      label,
      alias,
      synced,
      blockHeight,
      channels,
      peers,
      totalBtc,
      totalSats,
      lightningLocal,
      lightningRemote,
      onchainConfirmed,
      onchainUnconfirmed,
      summary,
    });
  }

  return {
    nodes,
    total: nodes.length,
  };
}

export async function channelsInventory(
  callers: readonly LndNodeCaller[],
  options: LndOptions = {},
) {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const channels = [];

  for (const node of callers) {
    const res = await withRetry(() => node.get<LndChannelsResponse>("/v1/channels"), sleep);
    if (!res || !Array.isArray(res.channels)) {
      throw new Error("Malformed LND channels response");
    }
    const nodeLabel = (node.label ?? "").trim() || "LND";

    for (const ch of res.channels) {
      if (!ch?.chan_id || typeof ch.chan_id !== "string") {
        throw new Error("Missing LND channel ID");
      }
      const active = ch.active ? "active" : "inactive";
      const capacity = formatSats(ch.capacity);
      const localBalance = formatSats(ch.local_balance);
      const remoteBalance = formatSats(ch.remote_balance);
      const remotePubkey = (ch.remote_pubkey ?? "").trim();

      channels.push({
        id: `${nodeLabel}:${ch.chan_id}`,
        node: nodeLabel,
        channelId: ch.chan_id,
        remotePubkey,
        active,
        capacity,
        localBalance,
        remoteBalance,
        summary: `${nodeLabel} • Channel ${ch.chan_id} • ${active} • Local: ${localBalance} / Remote: ${remoteBalance} (Cap: ${capacity})`,
      });
    }
  }

  return {
    channels,
    total: channels.length,
  };
}
