import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { githubConnector, type RunGh } from '../src/server/connectors/github.ts';
import { calendarConnector } from '../src/server/connectors/google-calendar.ts';
import { jiraConnector, plainText } from '../src/server/connectors/jira.ts';
import { createGoogleAuth } from '../src/server/google-auth.ts';
import type { Fetch } from '../src/server/http.ts';
import { keychain, secretsFile, type Secrets } from '../src/server/secrets.ts';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const memory = (init: Record<string, string> = {}): Secrets & { all: Record<string, string> } =>
  ({ all: init, get: (n) => init[n] ?? null, set: (n, v) => void (init[n] = v) });

// GitHub

const node = (number: number, extra: object = {}) => ({
  __typename: 'PullRequest', number, title: `PR ${number}`, body: '', url: `https://github.com/o/r/pull/${number}`, state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', isDraft: false,
  updatedAt: '2026-01-02T03:04:05Z', headRefName: 'b', reviewDecision: null, author: { login: 'me' }, repository: { nameWithOwner: 'o/r' },
  commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, reviewRequests: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, ...extra,
});
const page = (nodes: unknown[], endCursor?: string) => ({ data: { viewer: { login: 'me' }, search: { pageInfo: { hasNextPage: !!endCursor, endCursor }, nodes } } });
const gh = (answer: (q: string, cursor?: string) => object, calls: string[][] = []): RunGh => async (args) => {
  calls.push(args);
  const get = (k: string) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
  return { code: 0, stdout: JSON.stringify(answer(get('q')!, get('cursor'))), stderr: '' };
};
const settings = { orgs: [], teamReviews: false };

test('GitHub: works out whose turn it is', async () => {
  const changes = { latestOpinionatedReviews: { nodes: [{ state: 'CHANGES_REQUESTED', author: { login: 'ann' } }] }, reviewDecision: 'CHANGES_REQUESTED' };
  const { items } = await githubConnector(settings, gh((q) => page(
    q.includes('user-review-requested') ? [node(9, { author: null })]
      : q.includes('is:open is:pr') ? [
          node(1, changes),
          node(2, { ...changes, reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'ann' } }] } }),
          node(3, { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }, isDraft: true }),
          node(4, { reviewDecision: 'APPROVED' }),
        ]
      : q.includes('is:issue') ? [{ ...node(6), __typename: 'Issue', state: undefined, issueState: 'OPEN' }] : q.includes('is:closed') ? [node(5, { state: 'MERGED', ...changes })] : [],
  ))).fetch();
  assert.deepEqual(Object.fromEntries(items.map((i) => [i.externalId, [i.status, i.attention, i.mine]])), {
    'o/r#9': ['Waiting for review', ['review_requested'], false],
    'o/r#1': ['Changes requested', ['changes_requested'], true],
    'o/r#2': ['Waiting for review', [], true], // asked ann to look again
    'o/r#3': ['Draft', ['ci_failing'], true],
    'o/r#4': ['Approved', [], true],
    'o/r#5': ['Merged', [], true],
    'o/r#6': ['Open', [], true],
  });
});

test('GitHub: follows pages, applies settings, and never puts them in the query text', async () => {
  const calls: string[][] = [];
  const { items } = await githubConnector({ orgs: ['acme'], teamReviews: true, host: 'git.example.com' }, gh((q, cursor) =>
    q.includes('author:@me') && q.includes('is:open') ? (cursor ? page([node(2)]) : page([node(1)], 'next')) : page([]), calls)).fetch();
  assert.equal(items.length, 2);
  assert.ok(calls.every((c) => c.includes('git.example.com') && c.some((a) => a.startsWith('q=') && a.endsWith(' org:acme'))));
  assert.ok(calls.some((c) => c.some((a) => / review-requested:@me/.test(a))));
});

test('GitHub: explains itself when gh is missing or signed out, and tolerates partial errors', async () => {
  const fails = (r: { code: number | string; stdout: string; stderr: string }) => githubConnector(settings, async () => r).fetch();
  await assert.rejects(fails({ code: 'ENOENT', stdout: '', stderr: '' }), /brew install gh/);
  await assert.rejects(fails({ code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' }), /gh auth login/);
  await assert.rejects(fails({ code: 1, stdout: '{"message":"Bad credentials"}', stderr: '' }), /gh auth login/);
  const partial = { ...page([null, node(1)]), errors: [{ message: 'Resource protected by organization SAML enforcement' }] };
  assert.equal((await fails({ code: 1, stdout: JSON.stringify(partial), stderr: 'gh: ...' })).items.length, 1);
});

test('GitHub: turns a timeline into news', async () => {
  const user = (login: string, __typename = 'User') => ({ __typename, login });
  const { histories } = await githubConnector(settings, gh((q) => page(q.includes('is:closed') ? [node(1, {
    state: 'MERGED', author: user('me'),
    commits: { nodes: [{ commit: { oid: 'abc', committedDate: '2026-01-01T00:00:00Z', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
      { __typename: 'CheckRun', name: 'unit', conclusion: 'FAILURE', completedAt: '2026-01-01T01:00:00Z' }, { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' },
    ] } } } }] },
    timelineItems: { nodes: [
      { __typename: 'ReviewRequestedEvent', id: 'a', createdAt: '2026-01-02T00:00:00Z', actor: user('me'), requestedReviewer: { login: 'ann' } },
      { __typename: 'ReviewRequestedEvent', id: 'b', createdAt: '2026-01-02T00:00:01Z', actor: user('me'), requestedReviewer: { name: 'Platform' } },
      { __typename: 'PullRequestReview', id: 'c', submittedAt: '2026-01-02T01:00:00Z', reviewState: 'COMMENTED', bodyText: '', author: user('ann'), comments: { totalCount: 2, nodes: [{ bodyText: 'why?' }] } },
      { __typename: 'PullRequestReview', id: 'd', submittedAt: '2026-01-02T02:00:00Z', reviewState: 'APPROVED', bodyText: 'ok', author: user('ann'), comments: { totalCount: 0, nodes: [] } },
      { __typename: 'PullRequestReview', id: 'draft', submittedAt: null, reviewState: 'PENDING', author: user('me') },
      { __typename: 'IssueComment', id: 'e', createdAt: '2026-01-02T03:00:00Z', bodyText: 'cov', author: user('codecov', 'Bot') },
      { __typename: 'MergedEvent', id: 'f', createdAt: '2026-01-03T00:00:00Z', actor: user('me') },
      { __typename: 'ClosedEvent', id: 'g', createdAt: '2026-01-03T00:00:00Z', actor: user('me') },
    ] },
  })] : []))).fetch();
  assert.deepEqual(histories![0].entries.map((e) => [e.kind, e.actor, e.detail, e.body]), [
    ['opened', 'me', undefined, undefined], ['review_requested', 'me', 'ann, Platform', undefined],
    ['commented', 'ann', undefined, 'why?\n(2 comments on the code)'], ['reviewed', 'ann', 'approved', 'ok'],
    ['commented', 'codecov', undefined, 'cov'], ['merged', 'me', undefined, undefined], ['checks_failed', 'GitHub', 'unit', undefined],
  ]);
  assert.equal(histories![0].entries[4].bot, true);
});

// Jira

const jira = { site: 'acme.atlassian.net', email: 'me@acme.test', jql: 'assignee = currentUser()' };
const issue = (key: string) => ({ key, fields: {
  summary: `About ${key}`, status: { name: 'Doing', statusCategory: { key: 'indeterminate' } }, updated: '2026-01-02T03:04:05.000-0800',
  reporter: { displayName: 'Ann' }, project: { key: 'WEB' },
  description: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Hi ' }, { type: 'mention', attrs: { text: '@Bo' } }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] },
  ] },
} });

test('Jira: a token without scopes uses the site, with paging', async () => {
  const urls: string[] = [];
  const fetch: Fetch = async (url, init) => {
    urls.push(url);
    assert.equal(new Headers(init!.headers).get('authorization'), `Basic ${btoa('me@acme.test:tok')}`);
    if (url.endsWith('/myself')) return json({ accountId: 'u-me' });
    if (url.includes('/comment?')) return json({ total: 0, comments: [] });
    if (url.includes('/changelog?')) return json({ total: 0, values: [] });
    return JSON.parse(init!.body as string).nextPageToken ? json({ issues: [issue('WEB-2')], isLast: true }) : json({ issues: [issue('WEB-1')], nextPageToken: 'n' });
  };
  const { items } = await jiraConnector(jira, memory({ 'jira-token': 'tok' }), fetch).fetch();
  assert.deepEqual(items.map((i) => i.externalId), ['WEB-1', 'WEB-2']);
  assert.equal(items[0].body, 'Hi @Bo\n- one');
  assert.equal(items[0].url, 'https://acme.atlassian.net/browse/WEB-1');
  assert.equal(items[0].updatedAt, '2026-01-02T11:04:05.000Z');
  assert.ok(urls.every((u) => u.startsWith('https://acme.atlassian.net/')));
});

test('Jira: a token with scopes finds the gateway, even though the site fakes an empty result', async () => {
  const fetch: Fetch = async (url) => {
    if (url === 'https://acme.atlassian.net/_edge/tenant_info') return json({ cloudId: 'c-1' });
    if (url.startsWith('https://api.atlassian.com/ex/jira/c-1/')) return url.endsWith('/myself') ? json({}) : json({ issues: [issue('WEB-1')], isLast: true });
    return url.endsWith('/myself') ? json({}, 401) : json({ issues: [] });
  };
  const { items } = await jiraConnector(jira, memory({ 'jira-token': 'tok' }), fetch).fetch();
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://acme.atlassian.net/browse/WEB-1');
});

test('Jira: a token that expires mid-session is an error, not an empty board', async () => {
  let expired = false;
  const connector = jiraConnector(jira, memory({ 'jira-token': 'tok' }), async (url) => {
    if (url.endsWith('/myself')) return json({}, expired ? 401 : 200);
    if (url.endsWith('tenant_info')) return json({ cloudId: 'c-1' });
    return json({ issues: expired ? [] : [issue('WEB-1')] });
  });
  assert.equal((await connector.fetch()).items.length, 1);
  expired = true;
  await assert.rejects(connector.fetch(), /did not accept/);
  await assert.rejects(jiraConnector(jira, memory(), async () => json({})).fetch(), /yarn setup/);
  assert.equal(plainText(null), '');
});

test('Jira: reads comments and changes, only for tickets that changed, and from the end of a long history', async () => {
  const urls: string[] = [];
  let updated = '2026-01-02T03:04:05.000-0800';
  const at = '2026-01-02T03:00:00.000+0000';
  const change = (id: string, items: object[]) => ({ id, created: at, author: { displayName: 'Ann', accountId: 'u-ann' }, items });
  const connector = jiraConnector(jira, memory({ 'jira-token': 'tok' }), async (url) => {
    urls.push(url);
    if (url.endsWith('/myself')) return json({ accountId: 'u-me' });
    if (url.includes('/comment?')) return json({ total: 1, comments: [{ id: '7', created: at, author: { displayName: 'Me', accountId: 'u-me' }, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] } }] });
    if (url.includes('startAt=150')) return json({ total: 250, values: [
      change('1', [{ field: 'status', fieldId: 'status', fromString: 'To do', toString: 'Doing' }, { field: 'labels', toString: 'x' }]),
      change('2', [{ field: 'assignee', fieldId: 'assignee', to: 'u-me', toString: 'Me' }]),
    ] });
    if (url.includes('/changelog?')) return json({ total: 250, values: Array(100).fill(change('0', [])) });
    const one = issue('WEB-1');
    return json({ issues: [{ ...one, fields: { ...one.fields, updated } }], isLast: true });
  });
  const [h] = (await connector.fetch()).histories!;
  assert.deepEqual(h.entries.map((e) => [e.kind, e.me, e.detail, e.previous, e.body]), [
    ['commented', true, undefined, undefined, 'hello'], ['status_changed', false, 'Doing', 'To do', undefined], ['assigned', false, 'you', undefined, undefined],
  ]);
  assert.equal(h.entries[0].url, 'https://acme.atlassian.net/browse/WEB-1?focusedCommentId=7');
  assert.equal(h.completeSince, '2026-01-02T03:00:00.000Z');
  const before = urls.length;
  assert.equal((await connector.fetch()).histories!.length, 0);
  assert.equal(urls.length, before + 1); // just the search
  updated = '2026-01-03T00:00:00.000-0800';
  assert.equal((await connector.fetch()).histories!.length, 1);
});

// Google

test('Google: full sign-in with PKCE, then refresh, then expiry', async () => {
  const secrets = memory({ 'google-client-secret': 's' });
  const bodies: Record<string, string>[] = [];
  let expired = false;
  const auth = createGoogleAuth({ clientId: 'id', port: 4400, secrets, fetch: async (_, init) => {
    const body = Object.fromEntries(init!.body as URLSearchParams);
    bodies.push(body);
    if (expired) return json({ error: 'invalid_grant' }, 400);
    return json({ access_token: `a${bodies.length}`, expires_in: 3600, ...(body.code && { refresh_token: 'r' }) });
  } });
  await assert.rejects(auth.accessToken(), /sign-in needed/);
  const url = new URL(auth.start());
  const state = url.searchParams.get('state')!;
  await assert.rejects(auth.finish({ state: 'forged', code: 'c', error: '' }), /not started here/);
  await auth.finish({ state, code: 'c', error: '' });
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(bodies[0].code_verifier).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(bodies[0].redirect_uri, 'http://127.0.0.1:4400/auth/google/callback');
  assert.equal(secrets.all['google-refresh-token'], 'r');
  await assert.rejects(auth.finish({ state, code: 'c', error: '' }), /not started here/); // one use only
  assert.equal(await auth.accessToken(), 'a1');
  auth.reset();
  assert.equal(await auth.accessToken(), 'a2');
  auth.reset();
  expired = true;
  await assert.rejects(auth.accessToken(), /sign-in needed/);
});

test('Google Calendar: leaves out noise, and puts all-day events on the right local day', async () => {
  const base = { id: 'x', summary: 'Talk', start: { dateTime: '2026-01-02T10:00:00-08:00' }, end: { dateTime: '2026-01-02T10:30:00-08:00' }, updated: '2026-01-01T00:00:00Z' };
  const auth = { accessToken: async () => 't', reset() {} };
  const { items } = await calendarConnector(auth, async () => json({ items: [
    { ...base, description: '<p>WEB-1 &amp; more</p><a href="x">join</a>', organizer: { email: 'ann@acme.test' } },
    { ...base, id: 'declined', attendees: [{ self: true, responseStatus: 'declined' }] },
    { ...base, id: 'office', eventType: 'workingLocation' },
    { ...base, id: 'day', summary: undefined, start: { date: '2026-01-02' }, end: { date: '2026-01-03' }, organizer: { self: true } },
  ] })).fetch();
  assert.deepEqual(items.map((i) => i.externalId), ['x', 'day']);
  assert.equal(items[0].body, 'WEB-1 & more\njoin');
  assert.equal(items[1].title, 'Busy');
  assert.equal(new Date(items[1].startsAt!).getHours(), 0);
  assert.equal(new Date(items[1].startsAt!).getDate(), 2);
  await assert.rejects(calendarConnector(auth, async () => json({}, 401)).fetch(), /sign-in needed/);
});

// Secrets

test('secrets: Keychain never sees a value on the command line, and a failed save is noticed', () => {
  const store: Record<string, string> = {};
  let broken = false;
  const chain = keychain((args, input) => {
    if (args[0] === '-i') {
      const m = input!.match(/^add-generic-password -U -s worklog -a (\S+) -w (\S+)\n$/)!;
      if (!broken) store[m[1]] = m[2];
      return '';
    }
    assert.ok(!args.join(' ').includes('hunter'));
    const value = store[args[4]];
    if (!value) throw Object.assign(new Error(), { status: 44 });
    return `${value}\n`;
  });
  assert.equal(chain.get('jira-token'), null);
  chain.set('jira-token', 'hunter "2" \\ $x');
  assert.equal(chain.get('jira-token'), 'hunter "2" \\ $x');
  broken = true;
  assert.throws(() => chain.set('jira-token', 'new'), /Couldn't save/);

  const file = join(mkdtempSync(join(tmpdir(), 'wl-')), 'secrets.json');
  secretsFile(file).set('jira-token', 'x');
  assert.equal(secretsFile(file).get('jira-token'), 'x');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});
