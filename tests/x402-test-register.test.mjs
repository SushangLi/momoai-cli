import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyMessage } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { x402Command } from '../dist/commands/x402.js';
import { registerTestCredits } from '../dist/x402-test-credits.js';

const origin = 'https://test.momo.example';
const endpointPath = '/api/x402/test-credits/register';
const network = 'eip155:84532';
const key = generatePrivateKey();
const payer = privateKeyToAccount(key).address;
const nonce = 'a0'.repeat(32);
const token = `x402_test_${'Ab-_0'.repeat(8)}XYZ`;
const productionKey = 'production-api-key-fixture';
const now = () => Math.floor(Date.now() / 1000);

function challenge({ canonicalOrigin = origin, ...overrides } = {}) {
  const body = { network, payer: payer.toLowerCase(), nonce, expires_at: now() + 300, ...overrides };
  return {
    ...body,
    message: `MomoAI x402 Test Registration\nOrigin: ${canonicalOrigin}\nNetwork: ${body.network}\nWallet: ${body.payer.toLowerCase()}\nNonce: ${body.nonce}\nExpires: ${body.expires_at}\nThis signature registers or recovers a test account. It does not authorize a payment.`,
  };
}

function registered() {
  return { network, account: 'test-account', payer: payer.toLowerCase(), token, balance: 25, lifetime_limit_usdc: '100', expires_at: now() + 86_400 };
}

function withEnv(t, values) {
  const setEnv = (name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const saved = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) setEnv(name, value);
  t.after(() => { for (const [name, value] of Object.entries(saved)) setEnv(name, value); });
}

function mock(t, respond, canonicalOrigin = origin) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (destination, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.action);
    assert.equal(String(destination), `${canonicalOrigin}${endpointPath}`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { accept: 'application/json', 'content-type': 'application/json' });
    assert.equal(body.payer.toLowerCase(), payer.toLowerCase());
    assert.doesNotMatch(init.body, new RegExp(`${key}|${productionKey}|${token}`));
    return respond(body);
  });
  return calls;
}

const readKey = async () => key;

test('signs the exact canonical UTF-8 message locally, without a bearer or payment', async t => {
  withEnv(t, { MOMOAI_X402_TEST_ORIGIN: 'HTTPS://TEST.MOMO.EXAMPLE:443/', MOMOAI_X402_TEST_TOKEN: token, MOMOAI_KEY: productionKey });
  const registrationChallenge = challenge();
  const result = registered();
  const calls = mock(t, async body => {
    if (body.action === 'challenge') {
      assert.deepEqual(Object.keys(body).sort(), ['action', 'payer']);
      return Response.json(registrationChallenge);
    }
    assert.deepEqual(Object.keys(body).sort(), ['action', 'nonce', 'payer', 'signature']);
    assert.equal(body.nonce, nonce);
    assert.ok(await verifyMessage({ address: payer, message: { raw: new TextEncoder().encode(registrationChallenge.message) }, signature: body.signature }));
    return Response.json({ ...result, extra: 'should not be included' });
  });
  assert.deepEqual(await registerTestCredits(origin, readKey), result);
  assert.deepEqual(calls, ['challenge', 'register']);
});

test('the pin is enforced before reading any key or fetching; HTTP loopback is supported', async t => {
  withEnv(t, { MOMOAI_X402_TEST_ORIGIN: undefined, MOMOAI_X402_TEST_TOKEN: undefined });
  const localOrigin = 'http://127.0.0.1:18888';
  const result = registered();
  const calls = mock(t, body => Response.json(body.action === 'challenge' ? challenge({ canonicalOrigin: localOrigin }) : result), localOrigin);
  const neverRead = async () => assert.fail('wallet stdin must not be read');
  await assert.rejects(registerTestCredits(origin, neverRead), /Set MOMOAI_X402_TEST_ORIGIN/);
  process.env.MOMOAI_X402_TEST_ORIGIN = `${origin}/other`;
  await assert.rejects(registerTestCredits(origin, neverRead), /MOMOAI_X402_TEST_ORIGIN must be an HTTPS origin/);
  process.env.MOMOAI_X402_TEST_ORIGIN = 'https://other.example';
  await assert.rejects(registerTestCredits(origin, neverRead), /--origin must match MOMOAI_X402_TEST_ORIGIN/);
  await assert.rejects(registerTestCredits('http://test.momo.example', neverRead), /HTTP is allowed only on loopback/);
  assert.deepEqual(calls, []);
  process.env.MOMOAI_X402_TEST_ORIGIN = `${localOrigin}/`;
  assert.deepEqual(await registerTestCredits(localOrigin, readKey), result);
  assert.deepEqual(calls, ['challenge', 'register']);
});

test('malformed and non-scalar private keys are rejected before any request without echoing them', async t => {
  withEnv(t, { MOMOAI_X402_TEST_ORIGIN: origin });
  const calls = mock(t, () => assert.fail('must not fetch'));
  for (const fixture of ['', 'secret-not-hex', `0x${'0'.repeat(64)}`, `0x${'f'.repeat(64)}`, `${key}\n`]) {
    await assert.rejects(registerTestCredits(origin, async () => fixture), error => {
      assert.match(error.message, /disposable testnet wallet/);
      if (fixture) assert.ok(!error.message.includes(fixture));
      return true;
    });
  }
  assert.deepEqual(calls, []);
});

test('challenges with the wrong scope, nonce, expiry or exact message never produce a registration proof', async t => {
  withEnv(t, { MOMOAI_X402_TEST_ORIGIN: origin });
  let body;
  const calls = mock(t, request => {
    assert.equal(request.action, 'challenge');
    return Response.json(body);
  });
  const real = challenge();
  // Freeze time so the 301-second fixture cannot become valid while this loop runs.
  t.mock.method(Date, 'now', () => (real.expires_at - 300) * 1000);
  const malformed = [
    challenge({ network: 'eip155:8453' }), challenge({ payer: `0x${'1'.repeat(40)}` }), challenge({ nonce: `0x${nonce}` }),
    challenge({ nonce: nonce.toUpperCase() }), challenge({ nonce: `${nonce}\n` }), challenge({ nonce: nonce.slice(1) }),
    challenge({ expires_at: `${now() + 30}` }), challenge({ expires_at: now() * 1000 }), challenge({ expires_at: now() + 0.5 }),
    challenge({ expires_at: now() }), challenge({ expires_at: now() + 301 }), challenge({ canonicalOrigin: `${origin}/` }),
    { ...real, message: real.message.replaceAll('\n', '\r\n') }, { ...real, message: `${real.message}\n` },
    { ...real, message: real.message.replace(payer.toLowerCase(), payer.toUpperCase()) },
    { ...real, message: 'Authorize a payment' }, { ...real, message: null },
  ];
  for (const fixture of malformed) {
    body = fixture;
    await assert.rejects(registerTestCredits(origin, readKey), /Invalid (?:or expired )?Base Sepolia test-registration (?:challenge|message). No proof was sent/);
  }
  assert.deepEqual(calls, Array(malformed.length).fill('challenge'));
});

test('invalid registration results do not expose tokens or trigger a retry', async t => {
  withEnv(t, { MOMOAI_X402_TEST_ORIGIN: origin });
  let body;
  const calls = mock(t, request => Response.json(request.action === 'challenge' ? challenge() : body));
  const result = registered();
  const malformed = [
    { network: 'eip155:8453' }, { payer: `0x${'1'.repeat(40)}` }, { account: '' }, { balance: -1 },
    { token: `${token}\n` }, { token: 'x402_test_too_short' }, { token: productionKey }, { lifetime_limit_usdc: 100 },
    { lifetime_limit_usdc: '200' }, { expires_at: `${result.expires_at}` }, { expires_at: now() - 1 },
  ];
  for (const override of malformed) {
    body = { ...result, ...override };
    await assert.rejects(registerTestCredits(origin, readKey), { message: 'Invalid Base Sepolia test-registration result. The account token may have been rotated.' });
  }
  assert.deepEqual(calls, malformed.flatMap(() => ['challenge', 'register']));
});

test('a lifetime budget conflict is reported and an uncertain submission is never retried', async t => {
  withEnv(t, { MOMOAI_X402_TEST_ORIGIN: origin });
  let budget = true;
  const calls = mock(t, request => {
    if (request.action === 'challenge') return Response.json(challenge());
    if (budget) return Response.json({ code: 'test_budget_exhausted', details: token }, { status: 409 });
    throw new Error(`network fixture: ${token}`);
  });
  await assert.rejects(registerTestCredits(origin, readKey), { message: 'x402 test-credit lifetime budget exhausted for this wallet/account (HTTP 409: test_budget_exhausted).' });
  budget = false;
  await assert.rejects(registerTestCredits(origin, readKey), { message: 'Could not confirm x402 test registration. No automatic retry; registration may have rotated the account token.' });
  assert.deepEqual(calls, ['challenge', 'register', 'challenge', 'register']);
});

function runCli(args, input, { tty = false } = {}) {
  const fixture = `
    const calls = [];
    process.on('exit', () => console.error('MOCK_REQUESTS=' + calls.join(',')));
    if (${tty}) Object.defineProperty(process.stdin, 'isTTY', { value: true });
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (String(url) !== ${JSON.stringify(origin + endpointPath)} || init.redirect !== 'error' ||
          new Headers(init.headers).has('authorization')) throw new Error('unsafe mocked request');
      if (body.action === 'challenge') return Response.json(${JSON.stringify(challenge({ expires_at: now() + 60 }))});
      if (body.action === 'register') return Response.json(${JSON.stringify(registered())});
      throw new Error('unexpected mock request');
    };`;
  const preload = `data:text/javascript;base64,${Buffer.from(fixture).toString('base64')}`;
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const env = { ...process.env, MOMOAI_X402_TEST_ORIGIN: origin, MOMOAI_KEY: productionKey };
  delete env.MOMOAI_X402_TEST_TOKEN;
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', preload, cli, 'x402', ...args], { env, stdio: 'pipe' });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('test-register CLI did not exit')); }, 15_000);
    if (input !== undefined) proc.stdin.end(input);
    proc.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    proc.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    proc.on('error', error => { clearTimeout(timer); reject(error); });
    proc.on('exit', () => proc.stdin.destroy());
    proc.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const common = ['test-register', '--origin', origin];
const consent = ['--yes', '--key-stdin', '--show-token'];

test('registration requires all consent flags and non-interactive, piped stdin', async t => {
  const calls = mock(t, () => assert.fail('must not fetch'));
  await assert.rejects(x402Command({ name: 'x402', args: ['test-register'], flags: { origin, yes: true, 'key-stdin': true, 'show-token': true } }, true), /directly from your shell/);
  assert.deepEqual(calls, []);
  const invocations = [
    ...consent.map((_, index) => [[...common, ...consent.filter((_, offset) => index !== offset), '--json'], {}]),
    [[...common, ...consent], { tty: true }],
  ];
  for (const [args, options] of invocations) {
    const result = await runCli(args, undefined, options);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--yes --key-stdin --show-token/);
    assert.match(result.stderr, /MOCK_REQUESTS=\s*$/);
  }
});

test('raw argv rejects duplicates, values for booleans, bare or unknown arguments and attached secrets', async () => {
  for (const args of [
    [...common, ...consent, '--show-token'], [...common, ...consent, `--origin=${origin}`],
    [...common, '--yes', '--key-stdin', '--show-token=true'], [...common, '--yes=false', '--key-stdin', '--show-token'],
    [...common, ...consent, 'true'], [...common, ...consent, `--key=${key}`],
    ['--origin', origin, 'test-register', ...consent], ['test-register', '--origin', '--yes', '--key-stdin', '--show-token'],
  ]) {
    const result = await runCli(args);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Invalid x402 options/);
    assert.match(result.stderr, /MOCK_REQUESTS=\s*$/);
    assert.ok(!result.stderr.includes(key));
  }
});

test('with explicit consent the executable prints the issued token and never the key, in text and JSON', async () => {
  for (const flags of [[], ['--json']]) {
    const result = await runCli(['test-register', `--origin=${origin}`, ...consent, ...flags], `${key}\r\n`);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr.trim(), 'MOCK_REQUESTS=challenge,register');
    assert.ok(!result.stdout.includes(key));
    if (flags.length) {
      const body = JSON.parse(result.stdout);
      assert.equal(body.token, token);
      assert.equal(body.account, 'test-account');
      assert.equal(body.payer, payer.toLowerCase());
    } else {
      assert.ok(result.stdout.includes(`MOMOAI_X402_TEST_TOKEN: ${token}`));
    }
  }
});
