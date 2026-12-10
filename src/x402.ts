import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { formatUnits, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const X402_NETWORK = 'eip155:84532';
export const X402_ASSET = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const X402_PATH = '/api/x402/market/models';
const ADDRESS = /^0x[0-9A-Fa-f]{40}$/;
const HASH = /^0x[0-9A-Fa-f]{64}$/;
const MAX_PAYMENT_HEADER = 8192;
const MAX_SNAPSHOT_BYTES = 512 * 1024;

type Quote = {
  paymentRequired: PaymentRequired;
  summary: { url: string; network: typeof X402_NETWORK; asset: string; payTo: string; amountUSDC: string };
};

export function trustedX402Url(origin: string, path: string): URL {
  const error = '--origin must be an HTTPS origin without credentials or a path (HTTP is allowed only on loopback).';
  if (!/^https?:\/\/[^\\/?#@\s]+\/?$/i.test(origin) || /[\u0000-\u001f\u007f]/.test(origin)) throw new Error(error);
  let url: URL;
  try { url = new URL(origin); } catch { throw new Error(error); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error(error);
  }
  return new URL(path, url);
}

export function marketUrl(origin: string): URL {
  return trustedX402Url(origin, X402_PATH);
}

export function expectedPayee(input: string): string {
  if (!ADDRESS.test(input) || /^0x0{40}$/.test(input)) throw new Error('--pay-to must be the trusted nonzero testnet recipient address.');
  return getAddress(input);
}

export function parseUSDC(input: string): bigint {
  if (!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?$/.test(input)) throw new Error('--max-usdc must be a positive USDC amount with at most six decimal places.');
  const [whole, fraction = ''] = input.split('.');
  const amount = BigInt(whole + fraction.padEnd(6, '0'));
  if (amount === 0n) throw new Error('--max-usdc must be greater than zero.');
  return amount;
}

function request(url: URL, signature?: string) {
  return fetch(url, {
    headers: { Accept: 'application/json', ...(signature ? { 'PAYMENT-SIGNATURE': signature } : {}) },
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(signature ? 65_000 : 20_000),
  });
}

function discard(response: Response) {
  if (response.body) void response.body.cancel().catch(() => {});
}

export async function fetchX402Quote(url: URL): Promise<Quote> {
  const response = await request(url).catch(() => { throw new Error('Could not reach the x402 testnet endpoint directly. No payment was sent.'); });
  discard(response);
  if (response.status !== 402) throw new Error(`Expected an x402 testnet quote (HTTP 402); received HTTP ${response.status}. No payment was sent.`);
  const header = response.headers.get('payment-required');
  if (!header || header.length > MAX_PAYMENT_HEADER) throw new Error('Missing or oversized x402 quote.');
  let quote: PaymentRequired;
  try { quote = decodePaymentRequiredHeader(header); } catch { throw new Error('Invalid x402 quote.'); }
  if (quote?.x402Version !== 2 || quote.resource?.url !== url.href || quote.resource.mimeType !== 'application/json' ||
      quote.extensions != null || !Array.isArray(quote.accepts) || quote.accepts.length !== 1) {
    throw new Error('Unsupported x402 quote or mismatched resource URL.');
  }
  const offer = quote.accepts[0];
  if (offer?.scheme !== 'exact' || offer.network !== X402_NETWORK || typeof offer.asset !== 'string' ||
      offer.asset.toLowerCase() !== X402_ASSET.toLowerCase() || typeof offer.payTo !== 'string' ||
      !ADDRESS.test(offer.payTo) || /^0x0{40}$/.test(offer.payTo) || typeof offer.amount !== 'string' ||
      !/^[1-9]\d{0,11}$/.test(offer.amount) || !Number.isSafeInteger(offer.maxTimeoutSeconds) ||
      offer.maxTimeoutSeconds <= 0 || offer.maxTimeoutSeconds > 120 || !offer.extra ||
      offer.extra.name !== 'USDC' || offer.extra.version !== '2' || Object.keys(offer.extra).length !== 2) {
    throw new Error('Only Base Sepolia exact test USDC quotes are supported. No payment was sent.');
  }
  return {
    paymentRequired: {
      x402Version: 2, resource: { url: url.href, mimeType: 'application/json' },
      accepts: [{ scheme: 'exact', network: X402_NETWORK, asset: X402_ASSET, amount: offer.amount,
        payTo: offer.payTo, maxTimeoutSeconds: offer.maxTimeoutSeconds, extra: { name: 'USDC', version: '2' } }],
    },
    summary: { url: url.href, network: X402_NETWORK, asset: X402_ASSET, payTo: getAddress(offer.payTo), amountUSDC: formatUnits(BigInt(offer.amount), 6) },
  };
}

function transactionHash(input: unknown): input is Hex {
  return typeof input === 'string' && HASH.test(input) && !/^0x0{64}$/.test(input);
}

function uncertain(hash?: Hex) {
  const details = hash ? ` Transaction: ${hash}.` : '';
  return new Error(`Testnet payment or delivery could not be confirmed.${details} Check Base Sepolia or ask the operator to reconcile before paying again. No automatic retry.`);
}

async function readSnapshot(response: Response): Promise<{ assembled_at: string; models: unknown[] }> {
  if (!response.body) throw new Error('Missing snapshot');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_SNAPSHOT_BYTES) throw new Error('Snapshot too large');
      text += decoder.decode(value, { stream: true });
    }
    const payload = JSON.parse(text + decoder.decode());
    if (payload?.success !== true || !Array.isArray(payload.data?.models) || payload.data.models.length > 20 ||
        typeof payload.data.assembled_at !== 'string' || !Number.isFinite(Date.parse(payload.data.assembled_at))) throw new Error('Invalid snapshot');
    return { assembled_at: payload.data.assembled_at, models: payload.data.models };
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function payX402Quote(url: URL, quote: Quote, payTo: string, maxUSDC: bigint, key: string) {
  const offer = quote.paymentRequired.accepts[0];
  if (quote.summary.url !== url.href || quote.summary.payTo !== payTo || BigInt(offer.amount) > maxUSDC) {
    throw new Error('Quote no longer matches the authorized URL, recipient or amount. No payment was sent.');
  }
  if (!HASH.test(key)) throw new Error('Expected a disposable testnet wallet private key (0x followed by 64 hex digits).');
  let signature: string;
  let payer: Hex;
  try {
    const account = privateKeyToAccount(key as Hex);
    payer = account.address;
    if (payer === payTo) throw new Error('payer cannot be the recipient');
    const client = new x402Client().register(X402_NETWORK, new ExactEvmScheme(account));
    signature = encodePaymentSignatureHeader(await client.createPaymentPayload(quote.paymentRequired));
    if (signature.length > MAX_PAYMENT_HEADER) throw new Error('signature exceeds header limit');
  } catch {
    throw new Error('Could not sign with that disposable testnet wallet. No payment was sent.');
  }

  let response: Response;
  try { response = await request(url, signature); } catch { throw uncertain(); }
  const encoded = response.headers.get('payment-response');
  let hash: Hex | undefined;
  try {
    const receipt = encoded && encoded.length <= MAX_PAYMENT_HEADER ? decodePaymentResponseHeader(encoded) : undefined;
    hash = receipt?.network === X402_NETWORK && transactionHash(receipt.transaction) ? receipt.transaction : undefined;
    if (response.status !== 200 || !hash || receipt?.success !== true ||
        typeof receipt.payer !== 'string' || receipt.payer.toLowerCase() !== payer.toLowerCase() || receipt.amount !== offer.amount) throw uncertain(hash);
    const snapshot = await readSnapshot(response);
    return { ...quote.summary, payer, transaction: hash, snapshot };
  } catch {
    discard(response);
    throw uncertain(hash);
  }
}
