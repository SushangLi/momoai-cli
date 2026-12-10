import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { autoTopUpTestCredits, getTestCreditStatus, reconcileTestCredits } from '../dist/x402-test-credits.js';
import { X402_ASSET, X402_NETWORK } from '../dist/x402.js';

const origin = 'https://test.momo.example';
const endpoint = `${origin}/api/x402/test-credits`;
const token = `x402_test_${'A'.repeat(43)}`;
const recipient = '0x1111111111111111111111111111111111111111';
const account = 'isolated-test-account';
const orderId = 'test-order-123';
const tx = `0x${'a'.repeat(64)}`;
const otherTx = `0x${'b'.repeat(64)}`;
const key = generatePrivateKey();
const payer = privateKeyToAccount(key).address;
const offer = { scheme: 'exact', network: X402_NETWORK, asset: X402_ASSET.toLowerCase(), payTo: recipient,
  amount: '10000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } };
const quote = { x402Version: 2, resource: { url: endpoint, mimeType: 'application/json', description: 'Isolated credits' }, accepts: [offer] };
const status = { network: X402_NETWORK, account, balance: 20, low_credit: true, threshold: 50, pending: null };
const credited = { network: X402_NETWORK, account, state: 'credited', order_id: orderId, balance: 120, credited: 100, transaction: tx };
const receipt = { success: true, network: X402_NETWORK, payer, amount: '10000', transaction: tx };
const neverRead = () => { assert.fail('must not read a wallet key'); };

function order() {
  const now = Math.floor(Date.now() / 1000);
  return { order_id: orderId, nonce: `0x${'c'.repeat(64)}`, valid_after: `${now - 5}`, valid_before: `${now + 30}`, credits: 100 };
}

function challenge(body = order(), requirement = quote) {
  return Response.json(body, { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(requirement) } });
}

function settlement(body = credited, header = receipt, status = 200) {
  return Response.json(body, { status, headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(header) } });
}

function mock(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (destination, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push(body?.action ?? 'status');
    assert.equal(String(destination), endpoint);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    const encoded = headers.get('payment-signature');
    assert.equal(init.method, body ? 'POST' : 'GET');
    assert.equal(headers.get('content-type'), body ? 'application/json' : null);
    assert.equal(Boolean(encoded), body?.action === 'pay');
    return respond(body, encoded);
  });
  return calls;
}

function topUp(readKey = neverRead, cap = '0.01', address = recipient) {
  return autoTopUpTestCredits(origin, address, cap, readKey);
}

process.env.MOMOAI_X402_TEST_TOKEN = token;
process.env.MOMOAI_X402_TEST_ORIGIN = origin;

test('all test-credit operations require a valid canonical origin pin before sending the bearer', async t => {
  const calls = mock(t, () => assert.fail('must not make a request before checking the origin pin'));
  t.after(() => { process.env.MOMOAI_X402_TEST_ORIGIN = origin; });
  for (const [configured, requested] of [
    [undefined, origin], ['', origin], [`${origin}/.`, origin], [`${origin}/?`, origin], [`${origin}/#`, origin],
    [`${origin}\n`, origin], ['https://user:pass@test.momo.example', origin], ['http://test.momo.example', origin],
    ['https://other.example', origin], [`${origin}:8443`, origin], ['https://localhost', 'http://localhost'],
    ['http://127.0.0.1:18888', 'http://localhost:18888'],
  ]) {
    if (configured === undefined) delete process.env.MOMOAI_X402_TEST_ORIGIN;
    else process.env.MOMOAI_X402_TEST_ORIGIN = configured;
    await assert.rejects(async () => getTestCreditStatus(requested), /MOMOAI_X402_TEST_ORIGIN/);
    await assert.rejects(autoTopUpTestCredits(requested, recipient, '0.01', neverRead), /MOMOAI_X402_TEST_ORIGIN/);
    await assert.rejects(reconcileTestCredits(requested, orderId, tx), /MOMOAI_X402_TEST_ORIGIN/);
  }
  assert.deepEqual(calls, []);
});

test('the origin pin accepts canonical equivalents in both environment and argv', async t => {
  const sufficient = { ...status, balance: 55, low_credit: false };
  const calls = mock(t, body => body ? Response.json({ order_id: orderId, state: 'pending' }, { status: 202 }) : Response.json(sufficient));
  t.after(() => { process.env.MOMOAI_X402_TEST_ORIGIN = origin; });
  process.env.MOMOAI_X402_TEST_ORIGIN = 'HTTPS://TEST.MOMO.EXAMPLE:443/';
  assert.deepEqual(await getTestCreditStatus(origin), sufficient);
  process.env.MOMOAI_X402_TEST_ORIGIN = origin;
  const alternate = 'https://TEST.MOMO.EXAMPLE:443/';
  assert.equal((await autoTopUpTestCredits(alternate, recipient, '0.01', neverRead)).state, 'sufficient');
  assert.deepEqual(await reconcileTestCredits(alternate, orderId), { network: X402_NETWORK, account, order_id: orderId, state: 'pending' });
  assert.deepEqual(calls, ['status', 'status', 'status', 'reconcile']);
});

test('rejects missing or wrong bearer, unsafe origin, and unbounded consent inputs before any request', async t => {
  const calls = mock(t, () => assert.fail('must not contact an untrusted endpoint'));
  t.after(() => { process.env.MOMOAI_X402_TEST_TOKEN = token; delete process.env.MOMOAI_KEY; });
  process.env.MOMOAI_KEY = 'a-production-api-key-fixture';
  for (const invalid of ['', process.env.MOMOAI_KEY, `${token}\n`, 'x402_test_short']) {
    process.env.MOMOAI_X402_TEST_TOKEN = invalid;
    await assert.rejects(topUp(), /dedicated x402_test_/);
  }
  process.env.MOMOAI_X402_TEST_TOKEN = token;
  for (const value of ['http://test.momo.example', `${origin}/.`, `${origin}/?`, `${origin}/#`, 'https://@test.momo.example']) {
    assert.throws(() => getTestCreditStatus(value), /--origin/);
  }
  await assert.rejects(topUp(neverRead, '0'), /--max-usdc/);
  await assert.rejects(topUp(neverRead, '0.01', `0x${'0'.repeat(40)}`), /--pay-to/);
  assert.deepEqual(calls, []);
});

test('status and a sufficient preflight are read-only; mainnet or malformed status is rejected', async t => {
  const sufficient = { ...status, balance: 55, low_credit: false };
  let responseBody = sufficient;
  const calls = mock(t, () => Response.json(responseBody));
  assert.deepEqual(await getTestCreditStatus(origin), sufficient);
  assert.deepEqual(await topUp(), { ...sufficient, state: 'sufficient' });
  for (const invalid of [{ ...status, network: 'eip155:8453' }, { ...status, pending: { order_id: orderId, state: 'unknown' } },
    { ...status, pending: undefined }, { ...status, balance: -1 }]) {
    responseBody = invalid;
    await assert.rejects(topUp(), /Invalid Base Sepolia test-credit status/);
  }
  assert.deepEqual(calls, Array(6).fill('status'));
});

test('an active order is reconciled once even with sufficient balance, and never paid or replaced', async t => {
  let kind = 'open';
  const calls = mock(t, body => {
    if (!body) return Response.json({ ...status, balance: 80, low_credit: false, pending: { order_id: orderId, state: 'open' } });
    assert.deepEqual(body, { action: 'reconcile', order_id: orderId });
    if (kind === 'credited') return settlement();
    if (kind === 'expired') return new Response(null, { status: 410 });
    return Response.json({ order_id: orderId, state: kind, ...(kind === 'pending' ? { transaction: tx } : {}) }, { status: 202 });
  });
  for (kind of ['open', 'pending', 'expired', 'credited']) {
    const result = await topUp();
    assert.equal(result.state, kind);
    assert.equal(result.order_id, orderId);
    if (['pending', 'credited'].includes(kind)) assert.equal(result.transaction, tx);
  }
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ['status', 'reconcile']).flat());
});

test('explicit reconciliation passes a known Base Sepolia hash without signing and validates the reply', async t => {
  let returnHash = tx;
  const calls = mock(t, body => {
    if (!body) return Response.json(status);
    assert.deepEqual(body, { action: 'reconcile', order_id: orderId, transaction: tx });
    return settlement({ ...credited, transaction: returnHash }, { ...receipt, transaction: returnHash });
  });
  await assert.rejects(reconcileTestCredits(origin, orderId, 'not-a-hash'), /--transaction/);
  assert.deepEqual(await reconcileTestCredits(origin, orderId, tx), credited);
  returnHash = otherTx;
  await assert.rejects(reconcileTestCredits(origin, orderId, tx), /Could not confirm test-credit reconciliation/);
  assert.deepEqual(calls, ['status', 'reconcile', 'status', 'reconcile']);
});

test('open conflict and malformed, over-cap or unauthorized quotes do not read the key', async t => {
  let next;
  const calls = mock(t, body => {
    if (!body) return Response.json(status);
    assert.deepEqual(body, { action: 'open' });
    return next();
  });
  next = () => new Response(null, { status: 409 });
  assert.equal((await topUp()).state, 'not_opened');
  for (const invalid of [
    { ...quote, resource: { url: `${endpoint}?not-canonical=1` } }, { ...quote, accepts: [offer, offer] },
    { ...quote, accepts: [{ ...offer, network: 'eip155:8453' }] }, { ...quote, accepts: [{ ...offer, asset: recipient }] },
    { ...quote, accepts: [{ ...offer, maxTimeoutSeconds: 121 }] }, { ...quote, accepts: [{ ...offer, scheme: 'upto' }] },
    { ...quote, accepts: [{ ...offer, extra: { name: 'USDC', version: '1' } }] },
    { ...quote, accepts: [{ ...offer, extra: { ...offer.extra, assetTransferMethod: 'permit2' } }] },
    { ...quote, accepts: [{ ...offer, amount: '10001' }] }, { ...quote, accepts: [{ ...offer, payTo: X402_ASSET }] },
  ]) {
    next = () => challenge(order(), invalid);
    await assert.rejects(topUp(), /No payment was sent/);
  }
  for (const extra of [{ nonce: '0xff' }, { nonce: `${order().nonce}\n` }, { valid_after: 1 }, { valid_after: '1e9' },
    { valid_before: '1' }, { valid_before: `${Math.floor(Date.now() / 1000) + 120}` }, { valid_after: `${Math.floor(Date.now() / 1000) + 20}` },
    { order_id: '' }, { credits: 0 }]) {
    next = () => challenge({ ...order(), ...extra });
    await assert.rejects(topUp(), /No payment was sent/);
  }
  next = () => new Response('x'.repeat(17 * 1024), { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(quote) } });
  await assert.rejects(topUp(), /Invalid x402 test-credit order/);
  assert.ok(calls.every((action, index) => action === (index % 2 ? 'open' : 'status')));
});

test('one pay signs precisely the accepted Base Sepolia quote and the order-issued EIP-3009 nonce and window', async t => {
  const issued = order();
  const calls = mock(t, async (body, header) => {
    if (!body) return Response.json(status);
    if (body.action === 'open') return challenge(issued, {
      ...quote, resource: { ...quote.resource, tags: ['not forwarded'], serviceName: 'not forwarded' },
      accepts: [{ ...offer, unknown: 'not forwarded' }],
    });
    assert.deepEqual(body, { action: 'pay', order_id: orderId });
    const payment = decodePaymentSignatureHeader(header);
    assert.equal(payment.x402Version, 2);
    assert.deepEqual(payment.resource, quote.resource);
    assert.deepEqual(payment.accepted, offer);
    const auth = payment.payload.authorization;
    assert.deepEqual(auth, { from: payer, to: recipient, value: offer.amount, nonce: issued.nonce,
      validAfter: issued.valid_after, validBefore: issued.valid_before });
    assert.equal(await verifyTypedData({ address: payer, domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: X402_ASSET },
      primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ] }, message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) },
      signature: payment.payload.signature }), true);
    return settlement();
  });
  let read = 0;
  assert.deepEqual(await topUp(async () => { read++; return key; }), credited);
  assert.equal(read, 1);
  assert.deepEqual(calls, ['status', 'open', 'pay']);
});

test('a valid signed 202 reports pending once, with no credit or automatic reconciliation', async t => {
  let next;
  const calls = mock(t, body => {
    if (!body) return Response.json(status);
    if (body.action === 'open') return challenge();
    assert.deepEqual(body, { action: 'pay', order_id: orderId });
    return next();
  });
  const pending = { order_id: orderId, state: 'pending' };
  for (const [transaction, response] of [
    [undefined, () => Response.json(pending, { status: 202 })],
    [tx, () => Response.json({ ...pending, transaction: tx }, { status: 202 })],
    [tx, () => settlement({ ...credited, ...pending }, receipt, 202)],
  ]) {
    next = response;
    let keyReads = 0;
    assert.deepEqual(await topUp(async () => { keyReads++; return key; }), {
      ...pending, network: X402_NETWORK, account, ...(transaction ? { transaction } : {}),
    });
    assert.equal(keyReads, 1);
    assert.deepEqual(calls.splice(0), ['status', 'open', 'pay']);
  }
});

test('expiry while reading stdin prevents pay; signed timeout or malformed responses never retry, redirect or reconcile', async t => {
  let next;
  const calls = mock(t, body => {
    if (!body) return Response.json(status);
    if (body.action === 'open') return challenge();
    assert.deepEqual(body, { action: 'pay', order_id: orderId });
    return next();
  });
  const now = Date.now;
  try {
    await assert.rejects(topUp(async () => { Date.now = () => now() + 120_000; return key; }), /expired/);
  } finally { Date.now = now; }
  assert.deepEqual(calls.splice(0), ['status', 'open']);
  const pending = { order_id: orderId, state: 'pending' };
  for (next of [
    ...[{ ...pending, order_id: orderId.toUpperCase() }, { ...pending, order_id: undefined },
      { ...pending, state: 'open' }, { ...pending, state: 'Pending' }, { ...pending, state: undefined },
      { ...pending, transaction: null }, { ...pending, transaction: 1 }, { ...pending, transaction: '0xff' },
      { ...pending, transaction: `0x${'0'.repeat(64)}` }, { ...pending, transaction: `${tx}\n` },
    ].map(body => () => Response.json(body, { status: 202 })),
    () => new Response(null, { status: 202 }), () => new Response('not valid JSON', { status: 202 }),
    () => new Response(JSON.stringify(pending) + ' '.repeat(17 * 1024), { status: 202 }),
    () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('simulated response body loss')); } }), { status: 202 }),
    () => { throw new Error('simulated timeout or blocked redirect'); }, () => settlement(credited, receipt, 502),
    () => settlement(credited, { ...receipt, network: 'eip155:8453' }), () => settlement(credited, { ...receipt, payer: recipient }),
    () => settlement(credited, { ...receipt, amount: '10001' }), () => settlement({ ...credited, account: 'other' }),
    () => settlement({ ...credited, order_id: 'other' }), () => settlement({ ...credited, credited: 500 }),
    () => settlement({ ...credited, transaction: otherTx }), () => new Response(null, { status: 200 })]) {
    await assert.rejects(topUp(async () => key), error => error.message.includes(orderId) && /No automatic retry/.test(error.message));
    assert.deepEqual(calls.splice(0), ['status', 'open', 'pay']);
  }
});

function runCli(mode, args, { env = process.env, input } = {}) {
  // Preload the actual executable with an in-process fetch stub. Keep stdin open on unsigned paths
  // so any unexpected wallet key read causes the subprocess test to fail.
  const fixture = `
    const status = ${JSON.stringify(status)}; const calls = [];
    const mode = ${JSON.stringify(mode)};
    process.on('exit', () => console.error('MOCK_REQUESTS=' + calls.join(',')));
    globalThis.fetch = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push(body?.action ?? 'status');
      const headers = new Headers(init.headers);
      const signed = mode === 'signed-pending' && body?.action === 'pay';
      if (String(url) !== ${JSON.stringify(endpoint)} || headers.has('payment-signature') !== signed ||
        headers.get('authorization') !== ${JSON.stringify(`Bearer ${token}`)} || init.redirect !== 'error') {
        throw Error('unsafe request');
      }
      if (body?.action === 'open') return mode === 'signed-pending'
        ? Response.json(${JSON.stringify(order())}, { status: 402, headers: { 'PAYMENT-REQUIRED': ${JSON.stringify(encodePaymentRequiredHeader(quote))} } })
        : new Response(null, { status: 409 });
      if (signed) return Response.json({ order_id: ${JSON.stringify(orderId)}, state: 'pending', transaction: ${JSON.stringify(tx)} }, { status: 202 });
      if (body?.action === 'reconcile') return Response.json({ order_id: ${JSON.stringify(orderId)}, state: 'pending' }, { status: 202 });
      if (mode === 'sufficient') return Response.json({ ...status, balance: 55, low_credit: false });
      if (mode === 'pending') return Response.json({ ...status, pending: { order_id: ${JSON.stringify(orderId)}, state: 'open' } });
      return Response.json(status);
    };`;
  const preload = `data:text/javascript;base64,${Buffer.from(fixture).toString('base64')}`;
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', preload, cli, 'x402', ...args], { env, stdio: 'pipe' });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`CLI did not exit (${mode}): ${stdout}${stderr}`)); }, 15_000);
    if (input !== undefined) proc.stdin.end(input);
    proc.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    proc.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    proc.on('error', error => { clearTimeout(timer); reject(error); });
    proc.on('exit', () => proc.stdin.destroy());
    proc.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('executable requires explicit automation flags and reports unsigned no-key outcomes', async () => {
  const common = ['auto-topup', '--origin', origin, '--pay-to', recipient, '--max-usdc', '0.01', '--json'];
  for (const flags of [[], ['--yes'], ['--yes=', '--key-stdin'], ['--yes=false', '--key-stdin']]) {
    const { code, stdout, stderr } = await runCli('sufficient', [...common, ...flags]);
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /--yes.+--key-stdin|Invalid x402 options/);
    assert.match(stderr, /MOCK_REQUESTS=\s*$/);
  }
  for (const [mode, state, calls] of [['sufficient', 'sufficient', 'status'], ['pending', 'pending', 'status,reconcile'],
    ['race', 'not_opened', 'status,open']]) {
    const { code, stdout, stderr } = await runCli(mode, [...common, '--yes', '--key-stdin']);
    assert.equal(code, 0, stderr);
    assert.equal(JSON.parse(stdout).state, state);
    assert.equal(stderr.trim(), `MOCK_REQUESTS=${calls}`);
  }
  const { code, stdout, stderr } = await runCli('pending', ['test-balance', '--origin', origin, '--json']);
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).pending.order_id, orderId);
  assert.equal(stderr.trim(), 'MOCK_REQUESTS=status');
});

test('executable rejects duplicate options and incorrect raw option arity before fetch', async () => {
  const balance = ['test-balance', '--origin', origin];
  const auto = ['auto-topup', '--origin', origin, '--pay-to', recipient, '--max-usdc', '0.01', '--yes', '--key-stdin'];
  for (const args of [
    [...balance, `--origin=${origin}`], [...balance, '--json', '--json'], [...balance, '--json', 'true'],
    ['test-balance', '--origin', '--json'], ['test-balance', '--origin='], ['test-balance', '--origin', ''],
    ['--origin', origin, 'test-balance', '--json'], [...auto, '--yes'], [...auto, '--max-usdc', '0.02'],
    ['test-reconcile', '--origin', origin, '--order-id', orderId, '--transaction', '--json'],
  ]) {
    const { code, stdout, stderr } = await runCli('sufficient', args);
    assert.equal(code, 1, stderr);
    assert.equal(stdout, '');
    assert.match(stderr, /Invalid x402 options/);
    assert.match(stderr, /MOCK_REQUESTS=\s*$/);
  }
  const { code, stdout, stderr } = await runCli('sufficient', ['test-balance', `--origin=${origin}`, '--json']);
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).balance, 55);
  assert.equal(stderr.trim(), 'MOCK_REQUESTS=status');
});

test('executable reports an origin mismatch before fetch and signed pending without claiming credit', async () => {
  const denied = await runCli('sufficient', ['test-balance', '--origin', origin], {
    env: { ...process.env, MOMOAI_X402_TEST_ORIGIN: 'https://other.example' },
  });
  assert.equal(denied.code, 1, denied.stderr);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /--origin must match MOMOAI_X402_TEST_ORIGIN/);
  assert.match(denied.stderr, /MOCK_REQUESTS=\s*$/);

  const args = ['auto-topup', '--origin', origin, '--pay-to', recipient, '--max-usdc', '0.01', '--yes', '--key-stdin'];
  const text = await runCli('signed-pending', args, { input: `${key}\n` });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /pending\. Credits are not confirmed\. Reconcile this order/);
  assert.match(text.stdout, new RegExp(tx));
  assert.doesNotMatch(text.stdout, /No payment sent/);
  assert.equal(text.stderr.trim(), 'MOCK_REQUESTS=status,open,pay');

  const json = await runCli('signed-pending', [...args, '--json'], { input: `${key}\n` });
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { network: X402_NETWORK, account, order_id: orderId, state: 'pending', transaction: tx });
  assert.equal(json.stderr.trim(), 'MOCK_REQUESTS=status,open,pay');
});
