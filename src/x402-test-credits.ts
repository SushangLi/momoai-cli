import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { expectedPayee, parseUSDC, trustedX402Url, X402_ASSET, X402_NETWORK } from './x402.js';

const PATH = '/api/x402/test-credits';
const REGISTER_PATH = `${PATH}/register`;
const TOKEN = /^x402_test_[A-Za-z0-9_-]{43}(?![\s\S])/;
const REGISTRATION_NONCE = /^[0-9a-f]{64}(?![\s\S])/;
const REGISTRATION_TTL_SECONDS = 300;
const LIFETIME_LIMIT_USDC = '100';
const ADDRESS = /^0x[0-9A-Fa-f]{40}(?![\s\S])/;
const HASH = /^0x[0-9A-Fa-f]{64}(?![\s\S])/;
const AMOUNT = /^[1-9]\d{0,11}(?![\s\S])/;
const MAX_HEADER_LENGTH = 8192;
const MAX_BODY_BYTES = 16 * 1024;
const EIP3009_TYPES = { TransferWithAuthorization: [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' },
  { name: 'validBefore', type: 'uint256' },
  { name: 'nonce', type: 'bytes32' },
] } as const;

type ActiveState = 'open' | 'pending';
type Order = { order_id: string; state: ActiveState };
type Account = { network: typeof X402_NETWORK; account: string };
type Status = Account & { balance: number; low_credit: boolean; threshold: number; pending: Order | null };
type Credited = Account & { state: 'credited'; order_id: string; balance: number; credited: number; transaction: Hex };
type Reconciled = Credited | (Account & Order & { transaction?: Hex }) | (Account & { state: 'expired'; order_id: string });
type Outcome = Reconciled | (Status & { state: 'sufficient' }) | (Account & { state: 'not_opened' });
type Action = { action: 'open' } | { action: 'pay'; order_id: string } | { action: 'reconcile'; order_id: string; transaction?: Hex };
type ExpectedReceipt = { payer: string; amount: string };

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function balance(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function activeState(value: unknown): value is ActiveState {
  return value === 'open' || value === 'pending';
}

function payerAddress(value: unknown): value is Hex {
  return typeof value === 'string' && ADDRESS.test(value) && !/^0x0{40}$/.test(value);
}

function transactionHash(value: unknown): value is Hex {
  return typeof value === 'string' && HASH.test(value) && !/^0x0{64}$/.test(value);
}

function discard(response: Response) {
  if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
}

async function readJson(response: Response) {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return jsonObject(JSON.parse(text + decoder.decode()));
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function pinnedTestCreditUrl(origin: string, path: string) {
  const url = trustedX402Url(origin, path);
  const configuredOrigin = process.env.MOMOAI_X402_TEST_ORIGIN;
  if (!configuredOrigin) throw new Error('Set MOMOAI_X402_TEST_ORIGIN to the trusted test-credit server origin.');
  let pinnedOrigin: string;
  try {
    pinnedOrigin = trustedX402Url(configuredOrigin, path).origin;
  } catch {
    throw new Error('MOMOAI_X402_TEST_ORIGIN must be an HTTPS origin without credentials or a path (HTTP is allowed only on loopback).');
  }
  if (url.origin !== pinnedOrigin) throw new Error('--origin must match MOMOAI_X402_TEST_ORIGIN.');
  return url;
}

function testCreditClient(origin: string) {
  const url = pinnedTestCreditUrl(origin, PATH);
  const token = process.env.MOMOAI_X402_TEST_TOKEN;
  if (!token || !TOKEN.test(token)) {
    throw new Error('Set MOMOAI_X402_TEST_TOKEN to the dedicated x402_test_ bearer token; never use a main API key.');
  }
  const request = (action?: Action, signature?: string) => fetch(url, {
    method: action ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(action ? { 'Content-Type': 'application/json' } : {}),
      ...(signature ? { 'PAYMENT-SIGNATURE': signature } : {}),
    },
    ...(action ? { body: JSON.stringify(action) } : {}),
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(action?.action === 'pay' || action?.action === 'reconcile' ? 125_000 : 20_000),
  });
  return { url, request };
}

type Client = ReturnType<typeof testCreditClient>;

async function fetchStatus(client: Client): Promise<Status> {
  const response = await client.request().catch(() => { throw new Error('Could not reach the x402 test-credit status endpoint directly. No payment was sent.'); });
  if (response.status !== 200) {
    discard(response);
    throw new Error(`x402 test-credit status failed (HTTP ${response.status}). No payment was sent.`);
  }
  const body = await readJson(response);
  const pending = jsonObject(body?.pending);
  if (body?.network !== X402_NETWORK || !identifier(body.account) || !balance(body.balance) ||
      typeof body.low_credit !== 'boolean' || !balance(body.threshold) ||
      (body.pending !== null && (!identifier(pending?.order_id) || !activeState(pending?.state)))) {
    throw new Error('Invalid Base Sepolia test-credit status. No payment was sent.');
  }
  return { network: X402_NETWORK, account: body.account, balance: body.balance, low_credit: body.low_credit,
    threshold: body.threshold, pending: pending ? { order_id: pending.order_id as string, state: pending.state as ActiveState } : null };
}

export function getTestCreditStatus(origin: string) {
  return fetchStatus(testCreditClient(origin));
}

function futureEpoch(value: unknown, now: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > now;
}

function registrationExpiry(value: unknown): value is number {
  const now = Math.floor(Date.now() / 1000);
  return futureEpoch(value, now) && value <= now + REGISTRATION_TTL_SECONDS;
}

function registrationMessage(origin: string, payer: string, nonce: string, expiresAt: number) {
  return [
    'MomoAI x402 Test Registration',
    `Origin: ${origin}`,
    `Network: ${X402_NETWORK}`,
    `Wallet: ${payer.toLowerCase()}`,
    `Nonce: ${nonce}`,
    `Expires: ${expiresAt}`,
    'This signature registers or recovers a test account. It does not authorize a payment.',
  ].join('\n');
}

type RegistrationAction = { action: 'challenge'; payer: Hex } | { action: 'register'; payer: Hex; nonce: string; signature: Hex };

async function requestRegistration(url: URL, action: RegistrationAction) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(20_000),
  }).catch(() => {
    if (action.action === 'challenge') throw new Error('Could not reach the x402 test-registration endpoint directly. No proof was sent.');
    throw new Error('Could not confirm x402 test registration. No automatic retry; registration may have rotated the account token.');
  });
  if (response.status === 200) return readJson(response);
  if (response.status === 409) {
    const body = await readJson(response);
    if (body?.code === 'test_budget_exhausted' || jsonObject(body?.error)?.code === 'test_budget_exhausted') {
      throw new Error('x402 test-credit lifetime budget exhausted for this wallet/account (HTTP 409: test_budget_exhausted).');
    }
  }
  discard(response);
  throw new Error(`x402 test registration ${action.action} failed (HTTP ${response.status}).`);
}

export async function registerTestCredits(origin: string, readKey: () => Promise<string>) {
  const url = pinnedTestCreditUrl(origin, REGISTER_PATH);
  const key = await readKey();
  if (!HASH.test(key)) throw new Error('Expected a disposable testnet wallet private key (0x followed by 64 hex digits).');
  let wallet;
  try {
    wallet = privateKeyToAccount(key as Hex);
  } catch {
    throw new Error('Could not load that disposable testnet wallet. No proof was sent.');
  }
  const payer = wallet.address;
  const challenge = await requestRegistration(url, { action: 'challenge', payer });
  if (challenge?.network !== X402_NETWORK || !payerAddress(challenge.payer) ||
      challenge.payer.toLowerCase() !== payer.toLowerCase() || !registrationExpiry(challenge.expires_at) ||
      typeof challenge.nonce !== 'string' || !REGISTRATION_NONCE.test(challenge.nonce)) {
    throw new Error('Invalid or expired Base Sepolia test-registration challenge. No proof was sent.');
  }
  const { nonce, expires_at: expiresAt } = challenge;
  const message = registrationMessage(url.origin, payer, nonce, expiresAt);
  if (challenge.message !== message) throw new Error('Invalid Base Sepolia test-registration message. No proof was sent.');

  let signature: Hex;
  try {
    signature = await wallet.signMessage({ message });
  } catch {
    throw new Error('Could not sign with that disposable testnet wallet. No proof was sent.');
  }
  if (!registrationExpiry(expiresAt)) throw new Error('Invalid or expired Base Sepolia test-registration challenge. No proof was sent.');
  const result = await requestRegistration(url, { action: 'register', payer, nonce, signature });
  if (result?.network !== X402_NETWORK || !payerAddress(result.payer) || result.payer.toLowerCase() !== payer.toLowerCase() ||
      !identifier(result.account) || !balance(result.balance) || result.lifetime_limit_usdc !== LIFETIME_LIMIT_USDC ||
      !futureEpoch(result.expires_at, Math.floor(Date.now() / 1000)) || typeof result.token !== 'string' || !TOKEN.test(result.token)) {
    throw new Error('Invalid Base Sepolia test-registration result. The account token may have been rotated.');
  }
  return { network: X402_NETWORK, account: result.account, payer: result.payer, token: result.token,
    balance: result.balance, lifetime_limit_usdc: LIFETIME_LIMIT_USDC, expires_at: result.expires_at };
}

function decodeQuote(response: Response, url: URL) {
  const header = response.headers.get('PAYMENT-REQUIRED');
  let quote;
  try {
    if (header && header.length <= MAX_HEADER_LENGTH) quote = decodePaymentRequiredHeader(header);
  } catch { /* fail closed through validation below */ }
  if (quote?.x402Version !== 2 || quote.resource?.url !== url.href ||
      (quote.resource.mimeType !== undefined && quote.resource.mimeType !== 'application/json') ||
      quote.extensions != null || !Array.isArray(quote.accepts) || quote.accepts.length !== 1) {
    throw new Error('Invalid x402 test-credit quote or mismatched resource URL. No payment was sent.');
  }
  const offer = quote.accepts[0];
  if (offer?.scheme !== 'exact' || offer.network !== X402_NETWORK || typeof offer.asset !== 'string' ||
      offer.asset.toLowerCase() !== X402_ASSET.toLowerCase() || !payerAddress(offer.payTo) ||
      typeof offer.amount !== 'string' || !AMOUNT.test(offer.amount) || !Number.isSafeInteger(offer.maxTimeoutSeconds) ||
      offer.maxTimeoutSeconds <= 0 || offer.maxTimeoutSeconds > 120 || !offer.extra ||
      offer.extra.name !== 'USDC' || offer.extra.version !== '2' || Object.keys(offer.extra).length !== 2) {
    throw new Error('Only Base Sepolia exact test USDC quotes are supported. No payment was sent.');
  }
  const { description, mimeType } = quote.resource;
  return {
    resource: {
      url: url.href,
      ...(mimeType ? { mimeType } : {}),
      ...(typeof description === 'string' && description.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(description) ? { description } : {}),
    },
    accepted: {
      scheme: offer.scheme, network: offer.network, asset: offer.asset, payTo: offer.payTo,
      amount: offer.amount, maxTimeoutSeconds: offer.maxTimeoutSeconds, extra: { name: 'USDC', version: '2' },
    } satisfies PaymentRequirements,
  };
}

function digits(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,78}(?![\s\S])/.test(value);
}

function validateWindow(validAfter: string, validBefore: string, timeout: number) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (BigInt(validAfter) > now || BigInt(validBefore) <= now || BigInt(validBefore) > now + BigInt(timeout)) {
    throw new Error('Invalid or expired Base Sepolia authorization window. No payment was sent.');
  }
}

function receiptHash(response: Response, expected?: ExpectedReceipt): Hex | undefined {
  const header = response.headers.get('PAYMENT-RESPONSE');
  if (!header || header.length > MAX_HEADER_LENGTH) return;
  try {
    const receipt = decodePaymentResponseHeader(header);
    if (receipt?.success === true && receipt.network === X402_NETWORK && transactionHash(receipt.transaction) &&
        payerAddress(receipt.payer) && typeof receipt.amount === 'string' && AMOUNT.test(receipt.amount) &&
        (!expected || (receipt.payer.toLowerCase() === expected.payer.toLowerCase() && receipt.amount === expected.amount))) {
      return receipt.transaction;
    }
  } catch { /* invalid settlement header */ }
}

async function credited(response: Response, account: Account, orderId: string, hash: Hex, credits?: number): Promise<Credited | undefined> {
  const body = await readJson(response);
  if (body?.network !== X402_NETWORK || body.account !== account.account || body.order_id !== orderId ||
      body.state !== 'credited' || !balance(body.balance) || !balance(body.credited) || body.credited <= 0 ||
      (credits !== undefined && body.credited !== credits) || !transactionHash(body.transaction) ||
      body.transaction.toLowerCase() !== hash.toLowerCase()) return undefined;
  return { ...account, order_id: orderId, state: 'credited', balance: body.balance, credited: body.credited, transaction: hash };
}

function uncertain(orderId: string, hash?: Hex) {
  return new Error(`Base Sepolia test-credit settlement could not be confirmed for order ${JSON.stringify(orderId)}.${hash ? ` Transaction: ${hash}.` : ''} Reconcile this order before authorizing another payment. No automatic retry.`);
}

async function reconcile(client: Client, account: Account, orderId: string, transaction?: Hex): Promise<Reconciled> {
  const response = await client.request({ action: 'reconcile', order_id: orderId, ...(transaction ? { transaction } : {}) })
    .catch(() => { throw new Error('Could not reach the test-credit reconciliation endpoint directly. No payment was sent.'); });
  if (response.status === 410) {
    discard(response);
    return { ...account, order_id: orderId, state: 'expired' };
  }
  if (response.status === 202) {
    const body = await readJson(response);
    if (body?.order_id === orderId && activeState(body.state) &&
        (body.transaction === undefined || (transactionHash(body.transaction) && (!transaction || body.transaction.toLowerCase() === transaction.toLowerCase())))) {
      return { ...account, order_id: orderId, state: body.state, ...(body.transaction ? { transaction: body.transaction } : {}) };
    }
  }
  if (response.status === 200) {
    const hash = receiptHash(response);
    if (hash && (!transaction || hash.toLowerCase() === transaction.toLowerCase())) {
      const result = await credited(response, account, orderId, hash);
      if (result) return result;
    }
  }
  discard(response);
  throw new Error(`Could not confirm test-credit reconciliation for order ${JSON.stringify(orderId)} (HTTP ${response.status}). No payment was sent.`);
}

export async function reconcileTestCredits(origin: string, orderId: string, transaction?: string): Promise<Reconciled> {
  if (!identifier(orderId)) throw new Error('--order-id must be a valid test-credit order identifier.');
  if (transaction !== undefined && !transactionHash(transaction)) throw new Error('--transaction must be a nonzero 0x-prefixed Base Sepolia transaction hash.');
  const client = testCreditClient(origin);
  const { network, account } = await fetchStatus(client);
  return reconcile(client, { network, account }, orderId, transaction);
}

export async function autoTopUpTestCredits(origin: string, recipient: string, maxUsdc: string, readKey: () => Promise<string>): Promise<Outcome> {
  const payTo = expectedPayee(recipient);
  const limit = parseUSDC(maxUsdc);
  const client = testCreditClient(origin);
  const status = await fetchStatus(client);
  const { network, account } = status;
  const scope = { network, account };
  if (status.pending) return reconcile(client, scope, status.pending.order_id);
  if (!status.low_credit || status.balance >= status.threshold) return { ...status, state: 'sufficient' };

  const response = await client.request({ action: 'open' })
    .catch(() => { throw new Error('Could not open a test-credit order directly. No payment was sent.'); });
  if (response.status !== 402) {
    discard(response);
    if (response.status === 409) return { ...scope, state: 'not_opened' };
    throw new Error(`Expected a test-credit order and quote (HTTP 402); received HTTP ${response.status}. No payment was sent.`);
  }
  let quote;
  try { quote = decodeQuote(response, client.url); } catch (error) { discard(response); throw error; }
  if (getAddress(quote.accepted.payTo) !== payTo || BigInt(quote.accepted.amount) > limit) {
    discard(response);
    throw new Error('x402 test-credit quote does not match --pay-to or exceeds --max-usdc. No payment was sent.');
  }
  const order = await readJson(response);
  if (!identifier(order?.order_id) || typeof order.nonce !== 'string' || !HASH.test(order.nonce) ||
      !digits(order.valid_after) || !digits(order.valid_before) || !balance(order.credits) || order.credits <= 0) {
    throw new Error('Invalid x402 test-credit order. No payment was sent.');
  }
  const { order_id: orderId, valid_after: validAfter, valid_before: validBefore, nonce, credits } = order;
  validateWindow(validAfter, validBefore, quote.accepted.maxTimeoutSeconds);
  const key = await readKey();
  validateWindow(validAfter, validBefore, quote.accepted.maxTimeoutSeconds);
  if (!HASH.test(key)) throw new Error('Expected a disposable testnet wallet private key (0x followed by 64 hex digits).');
  let encoded: string;
  let payer: Hex;
  try {
    const wallet = privateKeyToAccount(key as Hex);
    payer = wallet.address;
    if (payer === payTo) throw new Error('payer cannot be the recipient');
    const authorization = { from: payer, to: payTo, value: quote.accepted.amount, validAfter, validBefore, nonce: nonce as Hex };
    const signature = await wallet.signTypedData({
      domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: X402_ASSET },
      types: EIP3009_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(validAfter), validBefore: BigInt(validBefore) },
    });
    encoded = encodePaymentSignatureHeader({ x402Version: 2, ...quote, payload: { authorization, signature } });
    if (encoded.length > MAX_HEADER_LENGTH) throw new Error('signature exceeds header limit');
  } catch {
    throw new Error('Could not sign with that disposable testnet wallet. No payment was sent.');
  }
  validateWindow(validAfter, validBefore, quote.accepted.maxTimeoutSeconds);

  // Do not retry, follow a redirect, open another order, or reconcile automatically after attempting a signed request.
  const settled = await client.request({ action: 'pay', order_id: orderId }, encoded).catch(() => { throw uncertain(orderId); });
  const hash = receiptHash(settled, { payer, amount: quote.accepted.amount });
  if (settled.status === 200 && hash) {
    const result = await credited(settled, scope, orderId, hash, credits);
    if (result) return result;
  }
  if (settled.status === 202) {
    const pending = await readJson(settled);
    if (pending?.order_id === orderId && pending.state === 'pending' &&
        (pending.transaction === undefined || transactionHash(pending.transaction))) {
      // A hash in a pending reply is only a hint for explicit reconciliation, not proof of finalization.
      return { ...scope, order_id: orderId, state: 'pending', ...(pending.transaction ? { transaction: pending.transaction } : {}) };
    }
  }
  discard(settled);
  throw uncertain(orderId, hash);
}
