import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod';

const ConfigSchema = z.object({
  port: z.number().int().min(1024).max(65534).default(4400),
  staleAfterDays: z.number().positive().default(4),
  syncEveryMinutes: z.number().min(1).default(3),
});
export type Config = z.infer<typeof ConfigSchema>;

/** Everything personal lives here, outside the repository. */
export const homeDir = () => process.env.WORKLOG_HOME ?? join(homedir(), '.worklog');

export function loadConfig(): Config {
  const file = join(homeDir(), 'config.json');
  mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    const defaults = ConfigSchema.parse({});
    writeFileSync(file, JSON.stringify(defaults, null, 2) + '\n');
    return defaults;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} has a problem:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The token Claude Code presents to /mcp. Created on first use. */
export function mcpToken(): string {
  const file = join(homeDir(), 'mcp-token');
  if (existsSync(file)) {
    const token = readFileSync(file, 'utf8').trim();
    if (token) return token;
  }
  mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

/** Demo mode uses the next port, so both can run and be registered side by side. */
export const portFor = (config: Config, demo: boolean) => config.port + (demo ? 1 : 0);

export const claudeCommand = (config: Config, demo: boolean) =>
  `claude mcp add --transport http --scope user ${demo ? 'worklog-demo' : 'worklog'} ` +
  `http://127.0.0.1:${portFor(config, demo)}/mcp --header "Authorization: Bearer ${mcpToken()}"`;
