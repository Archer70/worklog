import type { ActivityInput, History, ItemInput, StatusCategory } from '../../shared/types.ts';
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
  let me = '';
  const read = new Map<string, string>(); // ticket -> the `updated` its history was last read at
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
    const remember = async (res: Response) => { me = ((await res.json().catch(() => null)) as { accountId?: string } | null)?.accountId ?? ''; };
    if (direct.ok) {
      await remember(direct);
      return site;
    }
    if (direct.status === 404) throw new Error(`There is no Jira at ${config.site}. Check the address with yarn setup.`);
    if (direct.status !== 401 && direct.status !== 403) throw new Error(`Jira answered with an error (${direct.status}).`);
    const tenant = await request('Jira', fetch, `${site}/_edge/tenant_info`);
    const { cloudId } = (tenant.ok ? await tenant.json().catch(() => ({})) : {}) as { cloudId?: string };
    const gateway = `https://api.atlassian.com/ex/jira/${encodeURIComponent(cloudId ?? '')}`;
    const answer = cloudId ? await send(gateway, token, 'myself') : null;
    if (!answer?.ok) throw rejected();
    await remember(answer);
    return gateway;
  }

  async function historyOf(root: string, token: string, key: string, fields: any): Promise<History> {
    const get = async (path: string): Promise<any> => {
      const res = await send(root, token, `issue/${encodeURIComponent(key)}/${path}`);
      if (!res.ok) throw new Error(`${res.status} reading ${path.split('?')[0]}`);
      return res.json();
    };
    const [comments, firstChanges] = await Promise.all([get('comment?orderBy=-created&maxResults=50'), get('changelog?maxResults=100')]);
    // Changes come oldest first, and it's the end that matters.
    const changes = firstChanges.total > firstChanges.values.length ? await get(`changelog?maxResults=100&startAt=${Math.max(0, firstChanges.total - 100)}`) : firstChanges;
    const by = (who: any) => ({ actor: who?.displayName ?? 'Someone', me: !!me && who?.accountId === me, bot: who?.accountType === 'app' });
    const iso = (t: string) => new Date(t).toISOString();
    const url = `${site}/browse/${key}`;

    const entries: ActivityInput[] = [];
    if (fields.created) entries.push({ id: `${key}:created`, kind: 'created', at: iso(fields.created), ...by(fields.creator ?? fields.reporter), url });
    for (const c of comments.comments ?? []) {
      entries.push({ id: `${key}:comment:${c.id}`, kind: 'commented', at: iso(c.created), ...by(c.author), body: plainText(c.body).trim(), url: `${url}?focusedCommentId=${c.id}` });
    }
    for (const change of changes.values ?? []) {
      for (const i of change.items ?? []) {
        const to = typeof i.toString === 'string' ? i.toString : ''; // every object has a toString, so check it's Jira's
        const base = { id: `${key}:change:${change.id}:${i.fieldId ?? i.field}`, at: iso(change.created), ...by(change.author), url };
        if (i.field === 'status') entries.push({ ...base, kind: 'status_changed', detail: to, previous: i.fromString ?? '' });
        if (i.field === 'assignee' && to) entries.push({ ...base, kind: 'assigned', detail: me && i.to === me ? 'you' : to });
      }
    }
    // Only vouch for the stretch that both lists cover in full.
    const starts = [
      ...(comments.total > (comments.comments?.length ?? 0) ? [iso(comments.comments.at(-1).created)] : []),
      ...(firstChanges.total > 100 && changes.values?.length ? [iso(changes.values[0].created)] : []),
    ].sort();
    return { externalId: key, completeSince: starts.at(-1) ?? '', entries };
  }

  /** Reads history only for tickets that changed since last time. One that fails is tried again on the next sync. */
  async function histories(root: string, token: string, issues: any[]): Promise<History[]> {
    const queue = issues.filter((i) => read.get(i.key) !== i.fields.updated);
    const done: History[] = [];
    let failure = '';
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let i = queue.shift(); i; i = queue.shift()) {
        try {
          done.push(await historyOf(root, token, i.key, i.fields));
          read.set(i.key, i.fields.updated);
        } catch (e) {
          failure = (e as Error).message;
          if (failure.startsWith('429')) queue.length = 0; // asked to slow down
        }
      }
    }));
    if (failure) console.error(`jira: some history is missing for now: ${failure}`);
    return done;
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
          jql: config.jql, maxResults: 100, fields: ['summary', 'status', 'description', 'updated', 'reporter', 'creator', 'created', 'project', 'priority', 'issuetype'],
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

      const items = [...issues.values()].map(({ key, fields: f }): ItemInput => ({
        source: 'jira', externalId: key, kind: 'ticket', title: f.summary ?? key, body: plainText(f.description).trim(), url: `${site}/browse/${key}`,
        status: f.status?.name, statusCategory: CATEGORY[f.status?.statusCategory?.key] ?? 'in_progress',
        container: f.project?.key, person: f.reporter?.displayName, mine: true,
        updatedAt: new Date(f.updated).toISOString(), facts: { priority: f.priority?.name, type: f.issuetype?.name },
      }));
      return { items, histories: await histories(base, token, [...issues.values()]) };
    },
  };
}
