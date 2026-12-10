import { stdin, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { readSecret } from '../identity.js';
import { flagString, parseCommand, type ParsedCommand } from '../parser.js';
import { expectedPayee, fetchX402Quote, marketUrl, parseUSDC, payX402Quote } from '../x402.js';
import { autoTopUpTestCredits, getTestCreditStatus, reconcileTestCredits, registerTestCredits } from '../x402-test-credits.js';

const USAGE = `Base Sepolia only (disposable test USDC wallet):
  momoai x402 quote --origin <test-server-origin> [--json]
  momoai x402 pay --origin <test-server-origin> --pay-to <trusted-address> --max-usdc <amount> [--json]
  Non-interactive pay: add --yes --key-stdin together and pipe only the test wallet key via stdin.

Isolated test credits only (requires matching MOMOAI_X402_TEST_ORIGIN):
  momoai x402 test-register --origin <test-server-origin> --yes --key-stdin --show-token [--json]
  test-register requires no bearer and prints the new test token. Pipe only a disposable test wallet key from your shell.
  The remaining test-credit commands require MOMOAI_X402_TEST_TOKEN:
  momoai x402 test-balance --origin <test-server-origin> [--json]
  momoai x402 auto-topup --origin <test-server-origin> --pay-to <trusted-address> --max-usdc <amount> --yes --key-stdin [--json]
  momoai x402 test-reconcile --origin <test-server-origin> --order-id <id> [--transaction <hash>] [--json]
  auto-topup is one run from a shell. It never pays a prior order or retries a signed request.`;

const USDC_OPTIONS = ['pay-to', 'max-usdc'];
const SUBCOMMANDS: Record<string, { booleans: string[]; options?: string[] }> = {
  quote: { booleans: ['json'] },
  pay: { booleans: ['json', 'yes', 'key-stdin'], options: USDC_OPTIONS },
  'test-register': { booleans: ['json', 'yes', 'key-stdin', 'show-token'] },
  'test-balance': { booleans: ['json'] },
  'auto-topup': { booleans: ['json', 'yes', 'key-stdin'], options: USDC_OPTIONS },
  'test-reconcile': { booleans: ['json'], options: ['order-id', 'transaction'] },
};
const INVALID_OPTIONS = 'Invalid x402 options. Run momoai x402 help. Never pass a wallet key as an argument.';

function isTestCreditSubcommand(sub: string | undefined): sub is 'test-register' | 'test-balance' | 'auto-topup' | 'test-reconcile' {
  return sub === 'test-register' || sub === 'test-balance' || sub === 'auto-topup' || sub === 'test-reconcile';
}

export async function x402ShellCommand(argv: string[], legacyLine: string) {
  const [sub, ...tokens] = argv;
  if (!isTestCreditSubcommand(sub)) {
    const command = parseCommand(legacyLine);
    if (!command) return;
    if (isTestCreditSubcommand(command.args[0])) throw new Error(INVALID_OPTIONS);
    return x402Command(command);
  }

  // Validate the original shell tokens before the general parser can collapse duplicates or change arity.
  const { booleans, options = [] } = SUBCOMMANDS[sub];
  const flags: ParsedCommand['flags'] = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('--')) throw new Error(INVALID_OPTIONS);
    const [name, inline] = token.slice(2).split(/=(.*)/s);
    if (Object.hasOwn(flags, name)) throw new Error(INVALID_OPTIONS);
    if (booleans.includes(name)) {
      if (inline !== undefined) throw new Error(INVALID_OPTIONS);
      flags[name] = true;
    } else if (name === 'origin' || options.includes(name)) {
      const value = inline ?? tokens[++i];
      if (!value || (inline === undefined && value.startsWith('--'))) throw new Error(INVALID_OPTIONS);
      flags[name] = value;
    } else {
      throw new Error(INVALID_OPTIONS);
    }
  }
  return x402Command({ name: 'x402', args: [sub], flags });
}

function requireFlag(flags: ParsedCommand['flags'], name: string) {
  const value = flagString(flags, name);
  if (!value) throw new Error(`--${name} is required. Run momoai x402 help.`);
  return value;
}

async function walletFromStdin() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 72) throw new Error('--key-stdin requires only one test wallet private key.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, length).toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
}

export async function x402Command(command: ParsedCommand, interactive = false) {
  const [sub, ...rest] = command.args;
  const { flags } = command;
  if (((!sub || sub === 'help' || sub === '-h') && !rest.length && !Object.keys(flags).length) ||
      (!sub && flags.help === true && Object.keys(flags).length === 1)) {
    console.log(USAGE);
    return;
  }
  if (rest.length || !sub || !Object.hasOwn(SUBCOMMANDS, sub)) throw new Error(USAGE);
  const { booleans, options = [] } = SUBCOMMANDS[sub];
  const allowed = new Set(['origin', ...booleans, ...options]);
  if (Object.keys(flags).some(flag => !allowed.has(flag)) || booleans.some(flag => Object.hasOwn(flags, flag) && flags[flag] !== true)) {
    throw new Error(INVALID_OPTIONS);
  }
  const origin = requireFlag(flags, 'origin');
  if (sub === 'test-register') {
    if (interactive || stdin.isTTY || flags.yes !== true || flags['key-stdin'] !== true || flags['show-token'] !== true) {
      throw new Error('Run momoai x402 test-register directly from your shell with --yes --key-stdin --show-token and pipe a disposable wallet key. No registration was attempted.');
    }
    const result = await registerTestCredits(origin, walletFromStdin);
    console.log(flags.json ? JSON.stringify(result) :
      `Base Sepolia test-credit account: ${result.account}\nWallet: ${result.payer}\nBalance: ${result.balance}\n` +
      `Lifetime limit: ${result.lifetime_limit_usdc} test USDC\nToken expires at (Unix seconds): ${result.expires_at}\n` +
      `MOMOAI_X402_TEST_TOKEN: ${result.token}`);
    return;
  }
  if (sub === 'test-balance') {
    const status = await getTestCreditStatus(origin);
    console.log(flags.json ? JSON.stringify(status) :
      `Base Sepolia test-credit balance: ${status.balance} (threshold: ${status.threshold}; low credit: ${status.low_credit ? 'yes' : 'no'})\n` +
      (status.pending ? `Active order: ${status.pending.order_id} (${status.pending.state})` : 'No active test-credit order.'));
    return;
  }
  if (sub === 'auto-topup' || sub === 'test-reconcile') {
    if (sub === 'auto-topup' && (interactive || stdin.isTTY || flags.yes !== true || flags['key-stdin'] !== true)) {
      throw new Error('Run momoai x402 auto-topup directly from your shell with both --yes and --key-stdin and pipe a disposable wallet key. No payment was sent.');
    }
    const result = sub === 'auto-topup'
      ? await autoTopUpTestCredits(origin, requireFlag(flags, 'pay-to'), requireFlag(flags, 'max-usdc'), walletFromStdin)
      : await reconcileTestCredits(origin, requireFlag(flags, 'order-id'), Object.hasOwn(flags, 'transaction') ? requireFlag(flags, 'transaction') : undefined);
    if (flags.json) console.log(JSON.stringify(result));
    else if (result.state === 'credited') console.log(`Base Sepolia test-credit order ${result.order_id}: credited ${result.credited}; balance ${result.balance}.\nTransaction: ${result.transaction}`);
    else if (result.state === 'sufficient') console.log(`Base Sepolia test-credit balance is sufficient (${result.balance}). No payment sent.`);
    else if (result.state === 'not_opened') console.log('Test-credit order not opened (an active order may exist or top-up is no longer required). No payment sent.');
    else if (result.state === 'pending') console.log(`Base Sepolia test-credit order ${result.order_id}: pending. Credits are not confirmed. Reconcile this order before authorizing another payment.` +
      (result.transaction ? `\nTransaction: ${result.transaction}` : ''));
    else console.log(`Base Sepolia test-credit order ${result.order_id}: ${result.state}. No payment sent.` +
      ('transaction' in result && result.transaction ? `\nTransaction: ${result.transaction}` : ''));
    return;
  }
  const url = marketUrl(origin);
  if (sub === 'quote') {
    const { summary } = await fetchX402Quote(url);
    console.log(flags.json ? JSON.stringify(summary) : `Base Sepolia test quote: ${summary.amountUSDC} test USDC\nRecipient: ${summary.payTo}\nToken: ${summary.asset}\nResource: ${summary.url}\nNo payment sent.`);
    return;
  }
  if (interactive) throw new Error('Run momoai x402 pay directly from your shell so wallet input cannot reach the chat prompt.');
  const payTo = expectedPayee(requireFlag(flags, 'pay-to'));
  const limit = parseUSDC(requireFlag(flags, 'max-usdc'));
  const automated = flags.yes === true && flags['key-stdin'] === true;
  if (stdin.isTTY ? (flags.yes || flags['key-stdin']) : !automated) {
    throw new Error('Use a terminal to confirm payment, or pipe a disposable key with both --yes and --key-stdin. No payment was sent.');
  }
  const quote = await fetchX402Quote(url);
  if (quote.summary.payTo !== payTo) throw new Error('Quote recipient does not match --pay-to. No payment was sent.');
  if (BigInt(quote.paymentRequired.accepts[0].amount) > limit) throw new Error('Quote exceeds --max-usdc. No payment was sent.');
  if (!automated) {
    const rl = createInterface({ input: stdin, output: stderr });
    const answer = await rl.question(`Pay ${quote.summary.amountUSDC} test USDC on Base Sepolia to ${payTo}\nfor ${url.href}? Type yes to confirm: `).finally(() => rl.close());
    if (answer.trim().toLowerCase() !== 'yes') {
      stderr.write('Cancelled; no payment sent.\n');
      return;
    }
  }
  const key = automated ? await walletFromStdin() : await readSecret('Disposable Base Sepolia wallet key (hidden): ');
  const result = await payX402Quote(url, quote, payTo, limit, key);
  if (flags.json) console.log(JSON.stringify(result));
  else {
    console.log(`Paid ${result.amountUSDC} test USDC on Base Sepolia\nTransaction: ${result.transaction}`);
    console.log(JSON.stringify(result.snapshot, null, 2));
  }
}
