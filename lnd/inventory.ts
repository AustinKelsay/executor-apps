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
  if (Number.isFinite(status)) {
    return status === 429 || (status >= 500 && status <= 504);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504)\b/i.test(msg);
}

function readVarint(bytes: Uint8Array, pos: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let i = pos;
  while (i < bytes.length) {
    const b = bytes[i++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: value >>> 0, next: i };
    shift += 7;
    if (shift > 35) throw new Error("Invalid varint in LND macaroon");
  }
  throw new Error("Truncated varint in LND macaroon");
}

function parseOpActions(opBytes: Uint8Array): string[] {
  const actions: string[] = [];
  const dec = new TextDecoder("utf-8", { fatal: true });
  let pos = 0;
  while (pos < opBytes.length) {
    const { value: tag, next } = readVarint(opBytes, pos);
    pos = next;
    const field = tag >>> 3;
    const wire = tag & 0x7;
    if (wire === 2) {
      const { value: len, next: dStart } = readVarint(opBytes, pos);
      const dEnd = dStart + len;
      if (dEnd > opBytes.length) throw new Error("Truncated LND macaroon op");
      if (field === 2) actions.push(dec.decode(opBytes.subarray(dStart, dEnd)));
      pos = dEnd;
    } else if (wire === 0) {
      pos = readVarint(opBytes, pos).next;
    } else {
      throw new Error("Unsupported wire type in LND macaroon op");
    }
  }
  return actions;
}

/**
 * Decodes an LND v2 binary macaroon's unencrypted identifier packet and refuses
 * any macaroon that grants non-read actions (such as admin.macaroon or invoice.macaroon).
 */
export function assertReadOnlyMacaroon(macaroonHex: string): void {
  const hex = macaroonHex.trim();
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0 || hex.length < 16) {
    throw new Error("Invalid LND readonly macaroon hex");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  if (bytes[0] !== 0x02) {
    throw new Error("Unsupported LND macaroon version (expected v2 binary macaroon)");
  }
  // Parse v2 binary packets until end-of-section (0x00) to locate identifier (field 0x02)
  let pos = 1;
  let identifier: Uint8Array | null = null;
  while (pos < bytes.length) {
    const field = bytes[pos++];
    if (field === 0x00) break;
    const { value: len, next } = readVarint(bytes, pos);
    const end = next + len;
    if (end > bytes.length) throw new Error("Truncated LND macaroon packet");
    if (field === 0x02) {
      identifier = bytes.subarray(next, end);
      break;
    }
    pos = end;
  }
  if (!identifier || identifier.length < 3 || identifier[0] !== 0x03) {
    throw new Error("Unrecognized LND macaroon identifier format (expected LND v3 MacaroonId)");
  }
  // LND prefixes MacaroonId protobuf with 0x03 (version byte)
  const proto = identifier.subarray(1);
  let p = 0;
  let totalActions = 0;
  while (p < proto.length) {
    const { value: tag, next } = readVarint(proto, p);
    p = next;
    const field = tag >>> 3;
    const wire = tag & 0x7;
    if (wire === 2) {
      const { value: len, next: dStart } = readVarint(proto, p);
      const dEnd = dStart + len;
      if (dEnd > proto.length) throw new Error("Truncated LND MacaroonId protobuf");
      if (field === 3) {
        for (const action of parseOpActions(proto.subarray(dStart, dEnd))) {
          totalActions += 1;
          if (action !== "read") {
            throw new Error(
              `Refusing over-privileged LND macaroon (contains "${action}" permission); supply readonly.macaroon only`,
            );
          }
        }
      }
      p = dEnd;
    } else if (wire === 0) {
      p = readVarint(proto, p).next;
    } else {
      throw new Error("Unsupported wire type in LND MacaroonId");
    }
  }
  if (totalActions === 0) {
    throw new Error("LND macaroon declares no read permissions; supply readonly.macaroon");
  }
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

export function parseSats(
  value: string | number | bigint | null | undefined,
  required = false,
): bigint {
  if (value === null || value === undefined || value === "") {
    if (required) throw new Error("Missing required satoshi balance");
    return 0n;
  }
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

    const onchainConfirmedSats = parseSats(walletBal?.confirmed_balance, true);
    const onchainUnconfirmedSats = parseSats(walletBal?.unconfirmed_balance);
    const lightningLocalSats = parseSats(chanBal?.local_balance?.sat, true);
    const pendingLocalSats =
      parseSats(chanBal?.pending_open_local_balance?.sat) +
      parseSats(chanBal?.unsettled_local_balance?.sat);
    const lightningRemoteSats = parseSats(chanBal?.remote_balance?.sat, true);
    const totalSatsVal =
      onchainConfirmedSats + onchainUnconfirmedSats + lightningLocalSats + pendingLocalSats;

    const totalBtc = formatBtcFromSats(totalSatsVal);
    const totalSats = formatSats(totalSatsVal);
    const lightningLocal = formatSats(lightningLocalSats);
    const pendingLocal = formatSats(pendingLocalSats);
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
      pendingLocal,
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
