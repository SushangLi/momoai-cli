import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { completer } from '../dist/completion.js';
import { x402Command } from '../dist/commands/x402.js';
import { fetchX402Quote, marketUrl, expectedPayee, parseUSDC, payX402Quote, X402_ASSET, X402_NETWORK } from '../dist/x402.js';

const url = marketUrl('https://test.momo.example');
const payTo = '0x1111111111111111111111111111111111111111';
const transaction = `0x${'f'.repeat(64)}`;
const offer = { scheme: 'exact', network: X402_NETWORK, asset: X402_ASSET, payTo, amount: '10000',
  maxTimeoutSeconds: 120, extra: { name: 'USDC', version: '2' } };
const paymentRequired = { x402Version: 2, resource: { url: url.href, mimeType: 'application/json' }, accepts: [offer] };
const challenge = (quote = paymentRequired) => new Response(null, { status: 402,
  headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(quote) } });

function stubPay(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (destination, init) => {
    assert.equal(String(destination), url.href);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    const headers = new Headers(init.headers);
    assert.equal(headers.has('authorization'), false);
    const encoded = headers.get('payment-signature');
    calls.push(encoded ? 'signed' : 'quote');
    if (!encoded) return challenge();
    return respond(decodePaymentSignatureHeader(encoded));
  });
  return calls;
}

test('testnet command opts into a trusted origin, recipient, and exact decimal limit', async () => {
  assert.equal(marketUrl('http://127.0.0.1:18888').pathname, '/api/x402/market/models');
  for (const value of ['http://test.momo.example', 'https://test.momo.example/path', 'https://test.momo.example/?q=1', 'https://u:p@test.momo.example']) {
    assert.throws(() => marketUrl(value), /--origin/);
  }
  assert.equal(parseUSDC('0.01'), 10000n);
  assert.equal(parseUSDC('1.000001'), 1000001n);
  for (const value of ['0', '0.0000001', '1e-2', '-1']) assert.throws(() => parseUSDC(value), /--max-usdc/);
  assert.throws(() => expectedPayee(`0x${'0'.repeat(40)}`), /nonzero/);
  await assert.rejects(() => x402Command({ name: 'x402', args: ['pay'], flags: { origin: url.origin, 'max-usdc': '0.01' } }), /--pay-to/);
  await assert.rejects(() => x402Command({ name: 'x402', args: ['pay'], flags: { origin: url.origin } }, true), /directly from your shell/);
  assert.ok(completer('$x402 ')[0].includes('quote '));
});

test('market quote ignores the test-credit origin pin, sends no bearer, and validates the offer', async t => {
  const savedPin = process.env.MOMOAI_X402_TEST_ORIGIN;
  const savedToken = process.env.MOMOAI_X402_TEST_TOKEN;
  t.after(() => {
    if (savedPin === undefined) delete process.env.MOMOAI_X402_TEST_ORIGIN;
    else process.env.MOMOAI_X402_TEST_ORIGIN = savedPin;
    if (savedToken === undefined) delete process.env.MOMOAI_X402_TEST_TOKEN;
    else process.env.MOMOAI_X402_TEST_TOKEN = savedToken;
  });
  process.env.MOMOAI_X402_TEST_ORIGIN = 'https://other.example';
  process.env.MOMOAI_X402_TEST_TOKEN = `x402_test_${'A'.repeat(43)}`;
  let nextQuote = paymentRequired;
  t.mock.method(globalThis, 'fetch', async (destination, init) => {
    assert.equal(String(destination), url.href);
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('payment-signature'), null);
    return challenge(nextQuote);
  });
  const log = t.mock.method(console, 'log', () => {});
  await x402Command({ name: 'x402', args: ['quote'], flags: { origin: url.origin, json: true } });
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).url, url.href);
  const quote = await fetchX402Quote(url);
  assert.deepEqual(quote.summary, { url: url.href, network: X402_NETWORK, asset: X402_ASSET, payTo, amountUSDC: '0.01' });
  for (const inner of [{ ...offer, network: 'eip155:8453' }, { ...offer, asset: payTo }, { ...offer, maxTimeoutSeconds: 1000 },
    { ...offer, extra: { ...offer.extra, assetTransferMethod: 'permit2' } }]) {
    nextQuote = { ...paymentRequired, accepts: [inner] };
    await assert.rejects(() => fetchX402Quote(url), /Base Sepolia exact test USDC/);
  }
  nextQuote = { ...paymentRequired, resource: { ...paymentRequired.resource, url: 'https://other.example/api/x402/market/models' } };
  await assert.rejects(() => fetchX402Quote(url), /mismatched resource URL/);
});

test('payment checks recipient and cap, signs an exact Base Sepolia authorization once, and verifies the receipt', async t => {
  const key = generatePrivateKey();
  const payer = privateKeyToAccount(key).address;
  const calls = stubPay(t, async (payment) => {
    assert.equal(payment.x402Version, 2);
    assert.equal(payment.resource.url, url.href);
    assert.deepEqual(payment.accepted, offer);
    const auth = payment.payload.authorization;
    const { from, to, value, validAfter, validBefore } = auth;
    assert.equal(from.toLowerCase(), payer.toLowerCase());
    assert.equal(to.toLowerCase(), payTo.toLowerCase());
    assert.equal(value, '10000');
    assert.ok(await verifyTypedData({ address: payer, domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: X402_ASSET },
      primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ] }, message: { ...auth, value: BigInt(value), validAfter: BigInt(validAfter), validBefore: BigInt(validBefore) }, signature: payment.payload.signature }));
    return Response.json({ success: true, data: { assembled_at: '2026-12-10T00:00:00Z', models: [{ id: 1 }] } }, {
      headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader({ success: true, transaction, network: X402_NETWORK, payer, amount: '10000' }) },
    });
  });
  const quote = await fetchX402Quote(url);
  await assert.rejects(() => payX402Quote(url, quote, X402_ASSET, 10000n, key), /authorized URL, recipient or amount/);
  await assert.rejects(() => payX402Quote(url, quote, payTo, 9999n, key), /authorized URL, recipient or amount/);
  assert.deepEqual(calls, ['quote']);
  const paid = await payX402Quote(url, quote, payTo, 10000n, key);
  assert.equal(paid.transaction, transaction);
  assert.equal(paid.payer, payer);
  assert.deepEqual(paid.snapshot.models, [{ id: 1 }]);
  assert.deepEqual(calls, ['quote', 'signed']);
});

test('uncertain settlement or a lost snapshot surfaces the hash without a signed retry', async t => {
  const key = generatePrivateKey();
  const payer = privateKeyToAccount(key).address;
  let status = 502;
  const calls = stubPay(t, async () => Response.json({ error: 'test-only fixture' }, {
    status, headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader({ success: status === 200, transaction, network: X402_NETWORK, payer, amount: '10000' }) },
  }));
  const quote = await fetchX402Quote(url);
  for (const next of [502, 200]) {
    status = next;
    await assert.rejects(() => payX402Quote(url, quote, payTo, 10000n, key), error =>
      error.message.includes(transaction) && /before paying again.+No automatic retry/.test(error.message));
  }
  assert.deepEqual(calls, ['quote','signed','signed']);
});
