export interface BitcoinWalletInfo {
  readonly walletname?: string | null;
  readonly private_keys_enabled?: boolean | null;
  readonly descriptors?: boolean | null;
}

export interface BitcoinBalances {
  readonly mine?: {
    readonly trusted?: number | null;
    readonly untrusted_pending?: number | null;
    readonly immature?: number | null;
  } | null;
  readonly watchonly?: {
    readonly trusted?: number | null;
    readonly untrusted_pending?: number | null;
    readonly immature?: number | null;
  } | null;
}

export interface BitcoinBlockchainInfo {
  readonly chain?: string | null;
  readonly blocks?: number | null;
}

export interface BitcoinUtxo {
  readonly txid?: string | null;
  readonly vout?: number | null;
  readonly amount?: number | null;
  readonly confirmations?: number | null;
  readonly spendable?: boolean | null;
  readonly label?: string | null;
}

export interface ScanTxOutSetUnspent {
  readonly txid?: string | null;
  readonly vout?: number | null;
  readonly amount?: number | null;
  readonly height?: number | null;
}

export interface ScanTxOutSetResult {
  readonly success?: boolean | null;
  readonly height?: number | null;
  readonly total_amount?: number | null;
  readonly unspents?: readonly ScanTxOutSetUnspent[] | null;
}

export type ScanDescriptorObject = string | { readonly desc: string; readonly range: readonly [number, number] };

export type BitcoinRpc = <T>(method: string, params?: readonly unknown[]) => Promise<T>;

export interface BitcoinWalletCaller {
  readonly label?: string;
  readonly wallet?: string;
  readonly descriptor?: string;
  readonly rpc: BitcoinRpc;
}

export interface BitcoinWatchOptions {
  readonly maxRange?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const SATS_PER_BTC = 100_000_000n;
const PRIVATE_KEY_RE =
  /\b[xyzuvtYZUVT]prv[1-9A-HJ-NP-Za-km-z]{20,}\b|\b[59][1-9A-HJ-NP-Za-km-z]{50}\b|\b[KLc][1-9A-HJ-NP-Za-km-z]{51}\b/;
const ALLOWED_DESCRIPTOR_PREFIX_RE =
  /^(?:addr|pk|pkh|sh|wpkh|wsh|tr|combo|multi|sortedmulti|rawtr)\(.+\)(?:#[0-9a-zA-Z]{8})?$/;

function isRetryableError(err: unknown): boolean {
  const rpcCode =
    typeof err === "object" && err !== null && "rpcCode" in err
      ? Number((err as { rpcCode: unknown }).rpcCode)
      : NaN;
  if (Number.isFinite(rpcCode)) {
    // Only retry Bitcoin Core warm-up (-28), never deterministic JSON-RPC errors
    return rpcCode === -28;
  }
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status: unknown }).status)
      : NaN;
  if (Number.isFinite(status)) {
    return status === 429 || status === 502 || status === 503 || status === 504;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|502|503|504)\b/i.test(msg);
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

export function btcToSats(btc: number | null | undefined, required = false): bigint {
  if (btc === null || btc === undefined) {
    if (required) throw new Error("Missing required BTC amount");
    return 0n;
  }
  if (typeof btc !== "number" || !Number.isFinite(btc)) {
    throw new Error("Invalid BTC amount");
  }
  return BigInt(Math.round(btc * 100_000_000));
}

export function formatSats(sats: bigint): string {
  const neg = sats < 0n;
  const digits = (neg ? -sats : sats).toString();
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

export function expandScanDescriptors(raw: string, maxRange = 1000): ScanDescriptorObject[] {
  const text = raw.trim();
  if (!text) {
    throw new Error("Watch-only descriptor input is empty");
  }
  if (PRIVATE_KEY_RE.test(text)) {
    throw new Error("Refusing private key material: only watch-only public descriptors or addresses are permitted");
  }
  const boundedRange = Math.min(Math.max(Math.trunc(maxRange), 1), 100_000);

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const out: ScanDescriptorObject[] = [];
  for (const line of lines) {
    if (!ALLOWED_DESCRIPTOR_PREFIX_RE.test(line)) {
      throw new Error(
        "Unsupported watch-only descriptor syntax: expected a public Bitcoin Core output descriptor (wpkh/sh/wsh/tr/pkh/combo/multi/sortedmulti) or addr(...)",
      );
    }

    const multipathMatches = [...line.matchAll(/<(\d+(?:;\d+)+)>/g)];
    const expanded: string[] = [];
    if (multipathMatches.length > 0) {
      const noChecksum = line.replace(/#[0-9a-zA-Z]{8}$/, "");
      const branchLists = multipathMatches.map((m) => m[1].split(";"));
      const branchCount = branchLists[0].length;
      if (branchLists.some((b) => b.length !== branchCount)) {
        throw new Error("Mismatched BIP 389 multipath branch counts in descriptor");
      }
      for (let i = 0; i < branchCount; i += 1) {
        let idx = 0;
        const candidate = noChecksum.replace(/<(\d+(?:;\d+)+)>/g, () => branchLists[idx++][i]);
        expanded.push(candidate);
      }
    } else {
      expanded.push(line);
    }

    for (const desc of expanded) {
      if (desc.includes("<") || desc.includes(">")) {
        throw new Error("Malformed multipath syntax remained in expanded descriptor");
      }
      if (desc.includes("/*")) {
        out.push({ desc, range: [0, boundedRange] });
      } else {
        out.push(desc);
      }
    }
  }
  if (out.length === 0) {
    throw new Error("No valid watch-only descriptors found");
  }
  return out;
}

async function assertWatchOnly(
  rpc: BitcoinRpc,
  sleep: (ms: number) => Promise<void>,
): Promise<BitcoinWalletInfo> {
  const info = await withRetry(() => rpc<BitcoinWalletInfo>("getwalletinfo", []), sleep);
  if (!info || typeof info !== "object") {
    throw new Error("Malformed Bitcoin Core getwalletinfo response");
  }
  if (info.private_keys_enabled !== false) {
    throw new Error("Refusing Bitcoin Core wallet: only watch-only wallets (disable_private_keys=true) are permitted");
  }
  return info;
}

export async function walletsInventory(
  callers: readonly BitcoinWalletCaller[],
  options: BitcoinWatchOptions = {},
) {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const wallets = [];

  for (const caller of callers) {
    if (caller.descriptor) {
      const maxRange = options.maxRange ?? 1000;
      const scanObjects = expandScanDescriptors(caller.descriptor, maxRange);
      const hasRanged = scanObjects.some((o) => typeof o === "object");
      const scanRange = hasRanged ? `0..${Math.min(Math.max(Math.trunc(maxRange), 1), 100_000)}` : "exact";
      const chainInfo = await withRetry(
        () => caller.rpc<BitcoinBlockchainInfo>("getblockchaininfo", []),
        sleep,
      );
      const scan = await withRetry(
        () => caller.rpc<ScanTxOutSetResult>("scantxoutset", ["start", scanObjects]),
        sleep,
      );
      if (!scan || scan.success !== true || !Array.isArray(scan.unspents)) {
        throw new Error("Bitcoin Core scantxoutset did not succeed");
      }
      const label = (caller.label ?? "").trim() || "Cold Storage";
      const chain = (chainInfo?.chain ?? "main").trim() || "main";
      const blockHeight = String(scan.height ?? chainInfo?.blocks ?? 0);
      const confirmedSats = btcToSats(scan.total_amount, true);
      const balanceBtc = formatBtcFromSats(confirmedSats);
      const balanceSats = formatSats(confirmedSats);
      const utxos = String(scan.unspents.length);

      wallets.push({
        id: `${label}:descriptor`,
        label,
        wallet: "descriptor",
        chain,
        blockHeight,
        scanRange,
        balanceBtc,
        balanceSats,
        confirmedBtc: balanceBtc,
        unconfirmedBtc: "0.00000000 BTC",
        utxos,
        descriptors: "true",
        summary: `${label} (descriptor, range ${scanRange}) • Balance: ${balanceBtc} (${balanceSats}) • ${utxos} UTXOs • ${chain} @ ${blockHeight}`,
      });
      continue;
    }

    const info = await assertWatchOnly(caller.rpc, sleep);
    const balances = await withRetry(() => caller.rpc<BitcoinBalances>("getbalances", []), sleep);
    if (!balances || (balances.mine === undefined && balances.watchonly === undefined)) {
      throw new Error("Malformed Bitcoin Core getbalances response");
    }
    const chainInfo = await withRetry(
      () => caller.rpc<BitcoinBlockchainInfo>("getblockchaininfo", []),
      sleep,
    );
    const unspent = await withRetry(() => caller.rpc<BitcoinUtxo[]>("listunspent", [0]), sleep);
    if (!Array.isArray(unspent)) {
      throw new Error("Malformed Bitcoin Core listunspent response");
    }

    const walletName = (info.walletname ?? caller.wallet ?? "").trim() || "watch";
    const label = (caller.label ?? "").trim() || walletName;
    const chain = (chainInfo?.chain ?? "main").trim() || "main";
    const blockHeight = String(chainInfo?.blocks ?? 0);

    const bucket = balances.watchonly ?? balances.mine;
    const confirmedSats =
      btcToSats(balances.mine?.trusted) +
      btcToSats(balances.mine?.immature) +
      btcToSats(balances.watchonly?.trusted) +
      btcToSats(balances.watchonly?.immature);
    const unconfirmedSats =
      btcToSats(balances.mine?.untrusted_pending) +
      btcToSats(balances.watchonly?.untrusted_pending);
    if (bucket?.trusted === undefined || bucket?.trusted === null) {
      throw new Error("Missing required trusted balance in Bitcoin Core getbalances response");
    }
    const totalSatsVal = confirmedSats + unconfirmedSats;

    const balanceBtc = formatBtcFromSats(totalSatsVal);
    const balanceSats = formatSats(totalSatsVal);
    const confirmedBtc = formatBtcFromSats(confirmedSats);
    const unconfirmedBtc = formatBtcFromSats(unconfirmedSats);
    const utxos = String(unspent.length);
    const descriptors = info.descriptors ? "true" : "false";

    wallets.push({
      id: `${label}:${walletName}`,
      label,
      wallet: walletName,
      chain,
      blockHeight,
      scanRange: "wallet",
      balanceBtc,
      balanceSats,
      confirmedBtc,
      unconfirmedBtc,
      utxos,
      descriptors,
      summary: `${label} (${walletName}) • Balance: ${balanceBtc} (${balanceSats}) • ${utxos} UTXOs • ${chain} @ ${blockHeight}`,
    });
  }

  return {
    wallets,
    total: wallets.length,
  };
}

export async function utxosInventory(
  callers: readonly BitcoinWalletCaller[],
  options: BitcoinWatchOptions = {},
) {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const utxos = [];

  for (const caller of callers) {
    if (caller.descriptor) {
      const scanObjects = expandScanDescriptors(caller.descriptor, options.maxRange ?? 1000);
      const scan = await withRetry(
        () => caller.rpc<ScanTxOutSetResult>("scantxoutset", ["start", scanObjects]),
        sleep,
      );
      if (!scan || scan.success !== true || !Array.isArray(scan.unspents)) {
        throw new Error("Bitcoin Core scantxoutset did not succeed");
      }
      const tipHeight = typeof scan.height === "number" ? scan.height : 0;
      const walletLabel = (caller.label ?? "").trim() || "Cold Storage";
      for (const u of scan.unspents) {
        if (!u?.txid || typeof u.txid !== "string" || typeof u.vout !== "number") {
          throw new Error("Malformed Bitcoin Core scantxoutset UTXO entry");
        }
        const sats = btcToSats(u.amount, true);
        const amountBtc = formatBtcFromSats(sats);
        const amountSats = formatSats(sats);
        const confs =
          typeof u.height === "number" && tipHeight >= u.height ? tipHeight - u.height + 1 : 0;
        const confirmations = String(confs);
        const outpoint = `${u.txid}:${u.vout}`;
        utxos.push({
          id: `${walletLabel}:${outpoint}`,
          wallet: walletLabel,
          txid: u.txid,
          vout: String(u.vout),
          amountBtc,
          amountSats,
          confirmations,
          label: "",
          summary: `${walletLabel} • ${amountBtc} (${amountSats}) • ${confirmations} confs • ${outpoint}`,
        });
      }
      continue;
    }

    await assertWatchOnly(caller.rpc, sleep);
    const unspent = await withRetry(() => caller.rpc<BitcoinUtxo[]>("listunspent", [0]), sleep);
    if (!Array.isArray(unspent)) {
      throw new Error("Malformed Bitcoin Core listunspent response");
    }
    const walletLabel = (caller.label ?? "").trim() || caller.wallet || "watch";

    for (const u of unspent) {
      if (!u?.txid || typeof u.txid !== "string" || typeof u.vout !== "number") {
        throw new Error("Malformed Bitcoin Core UTXO entry");
      }
      const sats = btcToSats(u.amount, true);
      const amountBtc = formatBtcFromSats(sats);
      const amountSats = formatSats(sats);
      const confirmations = String(u.confirmations ?? 0);
      const label = (u.label ?? "").trim();
      const outpoint = `${u.txid}:${u.vout}`;
      const parts = [walletLabel, `${amountBtc} (${amountSats})`, `${confirmations} confs`];
      if (label) parts.push(label);
      parts.push(outpoint);

      utxos.push({
        id: `${walletLabel}:${outpoint}`,
        wallet: walletLabel,
        txid: u.txid,
        vout: String(u.vout),
        amountBtc,
        amountSats,
        confirmations,
        label,
        summary: parts.join(" • "),
      });
    }
  }

  return {
    utxos,
    total: utxos.length,
  };
}
