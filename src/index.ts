#!/usr/bin/env node

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { CliError } from './client.js';
import { parseCommand } from './parser.js';
import type { ParsedCommand } from './parser.js';
import { loginCommand } from './commands/login.js';
import { registerCommand } from './commands/register.js';
import { exploreCommand } from './commands/explore.js';
import { exchangeCommand } from './commands/exchange.js';
import { runCommand } from './commands/run.js';
import { configCommand } from './commands/config.js';
import { modelCommand } from './commands/model.js';
import { permissionCommand } from './commands/permission.js';
import { agentCommand } from './commands/agent.js';
import { completer } from './completion.js';
import { sendChat } from './chat.js';
import { loadConfig } from './config.js';
import type { ConfirmTool } from './tools.js';

const cliCommands = new Set(['login', 'register', 'explore', 'exchange', 'model', 'permission', 'run', 'config', 'agent', 'x402', 'help', 'quit']);

function help() {
  console.log(`Commands:
	  $register --username <name> --email <email> [--password-stdin]
  $login --account <email-or-username> | --username <name> | --email <email> [--password-stdin]
	  $explore <query> [--limit n] [--scope agent|capability] [--output-mode mime] [--json]
  $exchange balance [--json]
  $exchange owned [--json]
  $exchange listings [--agent <agent_id>] [--json]   # direct publisher price + resale offers
  $exchange buy <agent_id> --tokens <n> --max-price <credits_per_k>
  $exchange sell <agent_id> --tokens <n> --price <credits_per_k>
  $model [model]
  $permission part|full
  $run <agent_id> [--json]
  $agent profile|publish|update-listing|serve|connect|openclaw|card|market-card|call ...
  $x402 quote --origin <test-server-origin> [--json]
  momoai x402 pay --origin <test-server-origin> --pay-to <address> --max-usdc <amount>  # Base Sepolia only, from shell
  momoai x402 test-register --origin <test-server-origin> --yes --key-stdin --show-token [--json]
  $x402 test-balance --origin <test-server-origin> [--json]
  momoai x402 auto-topup --origin <test-server-origin> --pay-to <address> --max-usdc <amount> --yes --key-stdin [--json]
  $x402 test-reconcile --origin <test-server-origin> --order-id <id> [--transaction <hash>] [--json]
  $config show [--show-secrets]
  $config reset key [--show-secrets]
  $config reset password
  $quit

In interactive CLI, text without $ is sent to the current $model.
Agent plan/tool/observe trace is visible by default. Add --hide-agent-trace to hide it.`);
}

async function dispatch(command: ParsedCommand, interactive: boolean) {
  switch (command.name) {
    case 'login':
      return loginCommand(command);
    case 'register':
      return registerCommand(command);
    case 'explore':
      return exploreCommand(command);
    case 'exchange':
      return exchangeCommand(command);
    case 'run':
      return runCommand(command);
    case 'config':
      return configCommand(command);
    case 'model':
      return modelCommand(command);
    case 'permission':
      return permissionCommand(command);
    case 'agent':
      return agentCommand(command);
    case 'x402': {
      const { x402Command } = await import('./commands/x402.js');
      return x402Command(command, interactive);
    }
    case 'help':
      return help();
    case 'quit':
      process.exit(0);
    default:
      throw new Error(`Unknown command: ${command.name}. Run $help.`);
  }
}

async function runLine(line: string, confirmTool?: ConfirmTool) {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (!trimmed.startsWith('$')) {
    await sendChat(trimmed, confirmTool);
    return;
  }

  const command = parseCommand(line);
  if (!command) return;
  await dispatch(command, confirmTool !== undefined);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) return help();
  const direct = args.map((arg) => {
    if (!/[\s"'\\]/.test(arg)) return arg;
    return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }).join(' ');
  if (direct) {
    const firstToken = direct.trim().split(/\s+/)[0].replace(/^\$/, '');
    if (firstToken === 'x402') {
      const { x402ShellCommand } = await import('./commands/x402.js');
      await x402ShellCommand(args.slice(1), direct.startsWith('$') ? direct : `$${direct}`);
    } else if (direct.trim().startsWith('$') || cliCommands.has(firstToken)) {
      await runLine(direct.startsWith('$') ? direct : `$${direct}`);
    } else {
      await sendChat(direct);
    }
    return;
  }

  console.log('MOMOAI CLI. Run $help for commands.');
  console.log(`Current model: ${loadConfig().model}. Run $model to view or change models.`);
  const rl = createInterface({ input, output, prompt: `momoai (${loadConfig().model})> `, completer });
  const confirmTool: ConfirmTool = async (toolName, _args) => {
    if (!input.isTTY) return false;
    const answer = await rl.question(`Tool approval required: ${toolName}\nRun this tool? y/N `);
    return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
  };
  rl.prompt();

  for await (const line of rl) {
    try {
      rl.pause();
      await runLine(line, confirmTool);
    } catch (error) {
      if (error instanceof CliError && error.status) {
        console.error(`Error ${error.status}: ${error.message}`);
      } else {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    rl.resume();
    rl.setPrompt(`momoai (${loadConfig().model})> `);
    rl.prompt();
  }
}

main().catch((error) => {
  if (error instanceof CliError && error.status) {
    console.error(`Error ${error.status}: ${error.message}`);
  } else {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(1);
});
