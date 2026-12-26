import { check } from './check.ts';
import { loadConfig } from './config.ts';
import { configuredConnectors } from './connectors/index.ts';
import { openSecrets } from './secrets.ts';

const { connectors } = configuredConnectors(loadConfig(), openSecrets());
console.log(`Node ${process.versions.node} on ${process.platform}`);
if (!connectors.length) console.log('Nothing is connected yet. Run yarn setup.');
process.exitCode = (await check(connectors)) ? 0 : 1;
