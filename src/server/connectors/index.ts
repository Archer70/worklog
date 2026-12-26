import type { Config } from '../config.ts';
import { createGoogleAuth } from '../google-auth.ts';
import type { Secrets } from '../secrets.ts';
import { githubConnector } from './github.ts';
import { calendarConnector } from './google-calendar.ts';
import { jiraConnector } from './jira.ts';
import type { Connector } from './types.ts';

export function configuredConnectors(config: Config, secrets: Secrets) {
  const google = config.google && createGoogleAuth({ clientId: config.google.clientId, port: config.port, secrets });
  const connectors: Connector[] = [];
  if (config.github) connectors.push(githubConnector(config.github));
  if (config.jira) connectors.push(jiraConnector(config.jira, secrets));
  if (google) connectors.push(calendarConnector(google));
  return { connectors, google };
}
