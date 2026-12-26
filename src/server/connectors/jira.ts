import type { ItemInput, StatusCategory } from '../../shared/types.ts';
import type { Config } from '../config.ts';
import { request, type Fetch } from '../http.ts';
import type { Secrets } from '../secrets.ts';
import type { Connector } from './types.ts';

const CATEGORY: Record<string, StatusCategory> = { new: 'todo', indeterminate: 'in_progress', done: 'done' };
const BLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'listItem', 'blockquote', 'tableRow', 'rule', 'panel']);

/** Jira descriptions are a document tree. Only the words matter here. */
export function plainText(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention' || node.type === 'emoji' || node.type === 'status') return node.attrs?.text ?? node.attrs?.shortName ?? '';
  if (node.type === 'inlineCard' || node.type === 'blockCard') return node.attrs?.url ?? '';
  const inner = (node.content ?? []).map(plainText).join(node.type === 'tableRow' ? ' ' : '');
  const text = node.type === 'listItem' ? `- ${inner.trim()}` : inner;
  return BLOCKS.has(node.type) ? `${text.replace(/\n+$/, '')}\n` : text;
}

export function jiraConnector(config: NonNullable<Config['jira']>, secrets: Secrets, fetch: Fetch = globalThis.fetch): Connector {
  const site = `https://${config.site}`;
  let base: string | undefined;
  const rejected = () => new Error(
    'Jira did not accept the email and API token. It may have expired, or be missing the read:jira-work or read:jira-user scope. Run yarn setup to enter a new one.');

  const send = (root: string, token: string, path: string, body?: object) => request('Jira', fetch, `${root}/rest/api/3/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Basic ${Buffer.from(`${config.email}:${token}`).toString('base64')}`,
      accept: 'application/json', ...(body && { 'content-type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });

  /**
   * A token without scopes works on the site's own address; one with scopes only works through Atlassian's
   * gateway. This asks for the profile to find out which, because a search with the wrong pairing can come
   * back as a success with no results (JRACLOUD-96181).
   */
  async function findBase(token: string): Promise<string> {
    const direct = await send(site, token, 'myself');
    if (direct.ok) return site;
    if (direct.status === 404) throw new Error(`There is no Jira at ${config.site}. Check the address with yarn setup.`);
    if (direct.status !== 401 && direct.status !== 403) throw new Error(`Jira answered with an error (${direct.status}).`);
    const tenant = await request('Jira', fetch, `${site}/_edge/tenant_info`);
    const { cloudId } = (tenant.ok ? await tenant.json().catch(() => ({})) : {}) as { cloudId?: string };
    const gateway = `https://api.atlassian.com/ex/jira/${encodeURIComponent(cloudId ?? '')}`;
    if (!cloudId || !(await send(gateway, token, 'myself')).ok) throw rejected();
    return gateway;
  }

  return {
    source: 'jira',
    async fetch() {
      const token = secrets.get('jira-token');
      if (!token) throw new Error('There is no Jira API token yet. Run yarn setup to add one.');
      base ??= await findBase(token);
      const issues = new Map<string, any>();
      let nextPageToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await send(base, token, 'search/jql', {
          jql: config.jql, maxResults: 100, fields: ['summary', 'status', 'description', 'updated', 'reporter', 'project'],
          ...(nextPageToken && { nextPageToken }),
        });
        if (res.status === 401 || res.status === 403) {
          base = undefined;
          throw rejected();
        }
        if (res.status === 429) throw new Error('Jira asked us to slow down. It will be tried again shortly.');
        const data: any = await res.json().catch(() => null);
        if (!res.ok || !data) throw new Error(`Jira: ${data?.errorMessages?.[0] ?? `answered with an error (${res.status})`}`);
        const before = issues.size;
        for (const i of data.issues ?? []) issues.set(i.key, i);
        // Jira has been known to hand back the same page forever.
        if (!data.nextPageToken || data.isLast || issues.size === before) break;
        nextPageToken = data.nextPageToken;
      }
      // An expired token can also look like "no results". Check before clearing the board on the strength of that.
      if (!issues.size) base = await findBase(token);

      return [...issues.values()].map(({ key, fields: f }): ItemInput => ({
        source: 'jira', externalId: key, kind: 'ticket', title: f.summary ?? key, body: plainText(f.description).trim(), url: `${site}/browse/${key}`,
        status: f.status?.name, statusCategory: CATEGORY[f.status?.statusCategory?.key] ?? 'in_progress',
        container: f.project?.key, person: f.reporter?.displayName, mine: true,
        updatedAt: new Date(f.updated).toISOString(),
      }));
    },
  };
}
