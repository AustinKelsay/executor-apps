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

export type BitcoinRpc = <T>(method: string, params?: readonly unknown[]) => Promise<T>;

export interface BitcoinWalletCaller {
  readonly label?: string;
  readonly wallet: string;
  readonly rpc: BitcoinRpc;
}

export interface BitcoinWatchOptions {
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

export function btcToSats(btc: number | null | undefined): bigint {
  if (btc === null || btc === undefined) return 0n;
  if (!Number.isFinite(btc)) throw new Error("Invalid BTC amount");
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
    const info = await assertWatchOnly(caller.rpc, sleep);
    const balances = await withRetry(() => caller.rpc<BitcoinBalances>("getbalances", []), sleep);
    const chainInfo = await withRetry(
      () => caller.rpc<BitcoinBlockchainInfo>("getblockchaininfo", []),
      sleep,
    );
    const unspent = await withRetry(() => caller.rpc<BitcoinUtxo[]>("listunspent", [0]), sleep);
    if (!Array.isArray(unspent)) {
      throw new Error("Malformed Bitcoin Core listunspent response");
    }

    const walletName = (info.walletname ?? caller.wallet).trim() || caller.wallet;
    const label = (caller.label ?? "").trim() || walletName;
    const chain = (chainInfo?.chain ?? "main").trim() || "main";
    const blockHeight = String(chainInfo?.blocks ?? 0);

    const confirmedSats = btcToSats(balances?.mine?.trusted) + btcToSats(balances?.mine?.immature);
    const unconfirmedSats = btcToSats(balances?.mine?.untrusted_pending);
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
    await assertWatchOnly(caller.rpc, sleep);
    const unspent = await withRetry(() => caller.rpc<BitcoinUtxo[]>("listunspent", [0]), sleep);
    if (!Array.isArray(unspent)) {
      throw new Error("Malformed Bitcoin Core listunspent response");
    }
    const walletLabel = (caller.label ?? "").trim() || caller.wallet;

    for (const u of unspent) {
      if (!u?.txid || typeof u.txid !== "string" || typeof u.vout !== "number") {
        throw new Error("Malformed Bitcoin Core UTXO entry");
      }
      const sats = btcToSats(u.amount);
      const amountBtc = formatBtcFromSats(sats);
      const amountSats = formatSats(sats);
      const confirmations = String(u.confirmations ?? 0);
      const label = (u.label ?? "").trim();
      const outpoint = `${u.txid}:${u.vout}`;
      const parts = [walletLabel, `${amountBtc} (${amountSats})`, `${confirmations} confs`];
      if (label) parts.push(label);
      parts.push(outpoint);

      utxos.push({
        id: outpoint,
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
