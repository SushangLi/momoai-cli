import { stdin, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { readSecret } from '../identity.js';
import { flagString, type ParsedCommand } from '../parser.js';
import { expectedPayee, fetchX402Quote, marketUrl, parseUSDC, payX402Quote } from '../x402.js';

const USAGE = `Base Sepolia only (disposable test USDC wallet):
  momoai x402 quote --origin <test-server-origin> [--json]
  momoai x402 pay --origin <test-server-origin> --pay-to <trusted-address> --max-usdc <amount> [--json]
  Non-interactive: add --yes --key-stdin together and pipe only the test wallet key via stdin.`;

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
  if (rest.length || (sub !== 'quote' && sub !== 'pay')) throw new Error(USAGE);
  const booleans = sub === 'quote' ? ['json'] : ['json', 'yes', 'key-stdin'];
  const allowed = new Set(['origin', ...booleans, ...(sub === 'pay' ? ['pay-to', 'max-usdc'] : [])]);
  if (Object.keys(flags).some(flag => !allowed.has(flag)) || booleans.some(flag => Object.hasOwn(flags, flag) && flags[flag] !== true)) {
    throw new Error('Invalid x402 options. Run momoai x402 help. Never pass a wallet key as an argument.');
  }
  const url = marketUrl(requireFlag(flags, 'origin'));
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
