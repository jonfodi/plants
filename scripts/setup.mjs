#!/usr/bin/env node
// One-time setup: creates the Cloudflare database, fills in wrangler.jsonc,
// applies the database schema, deploys the Worker and stores the secrets.
// Safe to run again: it reuses what already exists and keeps your APP_SECRET.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const DB_NAME = 'planting-backoffice';
const CONFIG = 'wrangler.jsonc';
const rl = createInterface({ input: stdin, output: stdout });

function wrangler(args, { capture = false, input } = {}) {
  const result = spawnSync('npx', ['wrangler', ...args], {
    stdio: capture || input !== undefined ? ['pipe', 'pipe', 'inherit'] : 'inherit',
    input,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    if (capture && result.stdout) console.error(result.stdout);
    throw new Error(`wrangler ${args.join(' ')} failed`);
  }
  return result.stdout ?? '';
}

function parseJsonOutput(text) {
  const start = text.search(/[[{]/);
  return JSON.parse(text.slice(start));
}

async function ask(question, fallback) {
  const answer = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim();
  return answer || fallback || '';
}

function currentVar(config, key) {
  const m = new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`).exec(config);
  return m && !m[1].startsWith('REPLACE_') ? m[1] : '';
}

function setVar(config, key, value) {
  return config.replace(new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`), `$1${JSON.stringify(value)}`);
}

async function main() {
  console.log('\nPlanting back office setup\n');
  let config = readFileSync(CONFIG, 'utf8');

  const ownerEmail = (await ask('Your Gmail address (the only account allowed to sign in)', currentVar(config, 'OWNER_EMAIL'))).toLowerCase();
  const businessName = await ask('Business name', currentVar(config, 'BUSINESS_NAME'));
  const googleClientId = await ask('Google OAuth client ID (ends in .apps.googleusercontent.com)', currentVar(config, 'GOOGLE_CLIENT_ID'));
  if (!/@/.test(ownerEmail) || !googleClientId.endsWith('.apps.googleusercontent.com')) {
    throw new Error('Please enter a valid Gmail address and Google client ID.');
  }

  console.log('\nChecking your Cloudflare login...');
  let who = '';
  try {
    who = wrangler(['whoami'], { capture: true });
  } catch {
    who = '';
  }
  // `wrangler whoami` exits successfully even when logged out, so read what it says.
  if (!who || /not authenticated|not logged in/i.test(who)) {
    console.log('Opening the browser so you can log in to Cloudflare...');
    wrangler(['login']);
  }

  console.log('\nDatabase...');
  let databases = parseJsonOutput(wrangler(['d1', 'list', '--json'], { capture: true }));
  if (!databases.find((d) => d.name === DB_NAME)) {
    wrangler(['d1', 'create', DB_NAME]);
    databases = parseJsonOutput(wrangler(['d1', 'list', '--json'], { capture: true }));
  }
  const database = databases.find((d) => d.name === DB_NAME);
  if (!database) throw new Error('Could not find the database after creating it.');

  config = setVar(config, 'database_id', database.uuid ?? database.id);
  config = setVar(config, 'OWNER_EMAIL', ownerEmail);
  config = setVar(config, 'BUSINESS_NAME', businessName || 'Planting');
  config = setVar(config, 'GOOGLE_CLIENT_ID', googleClientId);
  writeFileSync(CONFIG, config);
  console.log(`Saved ${CONFIG}.`);

  console.log('\nApplying the database schema...');
  wrangler(['d1', 'migrations', 'apply', DB_NAME, '--remote']);

  console.log('\nDeploying the Worker...');
  wrangler(['deploy']);

  console.log('\nSecrets...');
  let existing = [];
  try {
    existing = parseJsonOutput(wrangler(['secret', 'list'], { capture: true })).map((s) => s.name);
  } catch {
    existing = [];
  }
  if (!existing.includes('GOOGLE_CLIENT_SECRET') || (await ask('Replace the stored Google client secret? (y/N)', 'n')).toLowerCase() === 'y') {
    const secret = await ask('Google OAuth client secret');
    if (!secret) throw new Error('The Google client secret is required.');
    wrangler(['secret', 'put', 'GOOGLE_CLIENT_SECRET'], { input: secret });
  }
  if (!existing.includes('APP_SECRET')) {
    wrangler(['secret', 'put', 'APP_SECRET'], { input: randomBytes(32).toString('base64url') });
  }

  const url = (await ask('\nPaste the workers.dev address wrangler printed above (https://...workers.dev)')).replace(/\/+$/, '');
  console.log(`
Done. Two steps left:

1. In Google Cloud, open your OAuth client and add this Authorized redirect URI:
     ${url || 'https://<your-worker>.workers.dev'}/auth/google/callback

2. Open ${url || 'https://<your-worker>.workers.dev'}/admin and sign in with ${ownerEmail}.
   Then add this URL to Claude as a custom connector:
     ${url || 'https://<your-worker>.workers.dev'}/mcp
`);
}

main()
  .catch((error) => {
    console.error(`\nSetup stopped: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => rl.close());
