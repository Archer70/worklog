import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homeDir } from './config.ts';

export type SecretName = 'jira-token' | 'google-client-secret' | 'google-refresh-token';
export interface Secrets { get(name: SecretName): string | null; set(name: SecretName, value: string): void }

const SERVICE = 'worklog';
type Security = (args: string[], input?: string) => string;
const security: Security = (args, input) =>
  execFileSync('/usr/bin/security', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

/** macOS Keychain. Values are stored as base64 so that nothing in them needs quoting. */
export function keychain(run: Security = security): Secrets {
  const get = (name: SecretName) => {
    try {
      return Buffer.from(run(['find-generic-password', '-s', SERVICE, '-a', name, '-w']).trim(), 'base64').toString('utf8');
    } catch (e) {
      if ((e as { status?: number }).status === 44) return null; // no such item
      throw new Error(`Couldn't read ${name} from Keychain. If your Mac is locked, unlock it and try again.`);
    }
  };
  return {
    get,
    set(name, value) {
      // Sent on stdin, because command-line arguments are visible to every process on the machine.
      const encoded = Buffer.from(value).toString('base64');
      run(['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -w ${encoded}\n`);
      // `security -i` exits with 0 even when the command inside it fails.
      if (get(name) !== value) throw new Error(`Couldn't save ${name} to Keychain.`);
    },
  };
}

/** Everywhere else: a file only this user can read. */
export function secretsFile(file = join(homeDir(), 'secrets.json')): Secrets {
  const read = (): Record<string, string> => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  return {
    get: (name) => read()[name] ?? null,
    set(name, value) {
      writeFileSync(file, JSON.stringify({ ...read(), [name]: value }, null, 2) + '\n', { mode: 0o600 });
      chmodSync(file, 0o600);
    },
  };
}

export const openSecrets = (): Secrets => (process.platform === 'darwin' ? keychain() : secretsFile());
