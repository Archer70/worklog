import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { check } from './check.ts';
import { claudeCommand, homeDir, loadConfig, saveConfig } from './config.ts';
import { configuredConnectors } from './connectors/index.ts';
import { openSecrets, type SecretName } from './secrets.ts';

const demo = process.argv.includes('--demo');
const config = loadConfig();

if (!demo && process.stdin.isTTY) await connect();
console.log(`
To connect Claude Code${demo ? ' to the demo' : ''}, run this once. It contains a private token, so don't share it:

  ${claudeCommand(config, demo)}

Then start Worklog with ${demo ? 'yarn demo' : 'yarn start'}. If it's already running, restart it.`);

async function connect() {
  const secrets = openSecrets();
  let hidden = false;
  const out = new Writable({ write: (chunk, _, done) => { if (!hidden) process.stdout.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output: out, terminal: true });
  rl.on('SIGINT', () => { console.log('\nStopped. Nothing further was saved.'); process.exit(1); });

  const ask = async (label: string, current = '') => (await rl.question(`  ${label}${current ? ` [${current}]` : ''}: `)).trim() || current;
  const yes = async (label: string, on: boolean) => {
    const answer = (await rl.question(`${label} ${on ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
    return answer ? answer.startsWith('y') : on;
  };
  const askSecret = async (label: string, name: SecretName) => {
    const saved = secrets.get(name) !== null;
    process.stdout.write(`  ${label}${saved ? ' [keep the saved one]' : ''} (hidden as you type): `);
    hidden = true;
    const value = (await rl.question('')).trim();
    hidden = false;
    process.stdout.write('\n');
    if (value) secrets.set(name, value);
  };

  console.log(`Settings go in ${homeDir()}, outside this repository. Tokens go in ${process.platform === 'darwin' ? 'Keychain' : 'a private file there'}.
Press Enter to keep what's in [brackets].\n`);

  if (await yes('Connect GitHub, using your gh sign-in?', true)) {
    config.github ??= { orgs: [], teamReviews: false };
    const orgs = await ask('Only these organizations, separated by commas (blank for all)', config.github.orgs.join(', '));
    config.github.orgs = orgs.split(/[\s,]+/).filter(Boolean);
  } else delete config.github;

  if (await yes('\nConnect Jira?', true)) {
    const site = (await ask('Jira address, like your-company.atlassian.net', config.jira?.site)).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const email = await ask('Your Atlassian email', config.jira?.email);
    console.log(`  Make a token at https://id.atlassian.com/manage-profile/security/api-tokens
  Choose "Create API token with scopes", then Jira, then read:jira-work and read:jira-user.`);
    await askSecret('API token', 'jira-token');
    config.jira = {
      jql: 'assignee = currentUser() AND (statusCategory != Done OR updated >= -14d) ORDER BY updated DESC',
      ...config.jira, site, email,
    };
  } else delete config.jira;

  if (await yes('\nConnect Google Calendar? It needs a Google Cloud client ID; the README has the steps.', !!config.google)) {
    config.google = { clientId: await ask('Client ID', config.google?.clientId) };
    await askSecret('Client secret', 'google-client-secret');
  } else delete config.google;

  rl.close();
  try {
    saveConfig(config);
  } catch (e) {
    console.error(`\nNot saved. ${(e as Error).message}\nRun yarn setup again.`);
    process.exit(1);
  }
  console.log('\nChecking the connections');
  await check(configuredConnectors(config, secrets).connectors);
}
