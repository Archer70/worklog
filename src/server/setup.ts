import { join } from 'node:path';
import { claudeCommand, homeDir, loadConfig } from './config.ts';

const demo = process.argv.includes('--demo');
const config = loadConfig();
console.log(`Your settings and data live in ${homeDir()}, outside this repository.
Change the port or sync timing in ${join(homeDir(), 'config.json')}.

To connect Claude Code${demo ? ' to the demo' : ''}, run this once. It contains a private token, so don't share it:

  ${claudeCommand(config, demo)}

Then start Worklog with ${demo ? 'yarn demo' : 'yarn start'}.`);
