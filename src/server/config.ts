import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod';

const ConfigSchema = z.object({
  port: z.number().int().min(1024).max(65534).default(4400),
  staleAfterDays: z.number().positive().default(4),
  syncEveryMinutes: z.number().min(1).default(3),
  // A source is on when its section is present. Secrets are never in here: see secrets.ts.
  github: z.object({
    host: z.string().optional(), // only for a company-hosted server; otherwise gh decides
    orgs: z.array(z.string().regex(/^[\w-]+$/)).default([]), // empty means everywhere
    teamReviews: z.boolean().default(false), // also show reviews requested from a team you're in
  }).optional(),
  jira: z.object({
    site: z.string().regex(/^[a-z0-9.-]+$/i, 'should be a bare host name, like your-company.atlassian.net'),
    email: z.string(),
    jql: z.string().default('assignee = currentUser() AND (statusCategory != Done OR updated >= -14d) ORDER BY updated DESC'),
  }).optional(),
  google: z.object({ clientId: z.string() }).optional(),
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
  return validate(raw);
}

function validate(raw: unknown): Config {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`There is a problem in ${join(homeDir(), 'config.json')}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function saveConfig(config: Config) {
  writeFileSync(join(homeDir(), 'config.json'), JSON.stringify(validate(config), null, 2) + '\n');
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
