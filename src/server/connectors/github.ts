import { execFile } from 'node:child_process';
import type { ActivityInput, Attention, Facts, History, ItemInput } from '../../shared/types.ts';
import type { Config } from '../config.ts';
import type { Connector } from './types.ts';

/** Runs gh, which already knows how to sign in, so no GitHub token ever passes through here. */
export type RunGh = (args: string[]) => Promise<{ code: number | string; stdout: string; stderr: string }>;
const runGh: RunGh = (args) =>
  new Promise((resolve) => {
    execFile('gh', args, { maxBuffer: 32 * 1024 * 1024, timeout: 45_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 'TIMEOUT') : 0, stdout, stderr }));
  });

const TIMELINE = `
  __typename
  ... on IssueComment { id createdAt url bodyText author { ...who } }
  ... on ClosedEvent { id createdAt actor { ...who } }
  ... on ReopenedEvent { id createdAt actor { ...who } }`;

export const QUERY = `query($q: String!, $cursor: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 25, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on Issue {
        number title body url issueState: state createdAt updatedAt author { ...who } repository { nameWithOwner }
        issueTimeline: timelineItems(last: 30, itemTypes: [ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT]) { nodes { ${TIMELINE} } }
      }
      ... on PullRequest {
        number title body url state isDraft createdAt updatedAt mergedAt headRefName reviewDecision
        author { ...who } repository { nameWithOwner }
        commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state contexts(first: 50) { nodes {
          __typename
          ... on CheckRun { name conclusion completedAt }
          ... on StatusContext { context contextState: state createdAt }
        } } } } } }
        reviewRequests(first: 50) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
        latestOpinionatedReviews(first: 50) { nodes { state author { login } } }
        timelineItems(last: 30, itemTypes: [ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT, PULL_REQUEST_REVIEW, REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, MERGED_EVENT]) {
          nodes {
            ${TIMELINE}
            ... on PullRequestReview {
              id submittedAt url bodyText reviewState: state author { ...who }
              comments(first: 1) { totalCount nodes { bodyText } }
            }
            ... on ReviewRequestedEvent { id createdAt actor { ...who } requestedReviewer { __typename ... on User { login } ... on Team { name } } }
            ... on ReadyForReviewEvent { id createdAt actor { ...who } }
            ... on MergedEvent { id createdAt actor { ...who } }
          }
        }
      }
    }
  }
}
fragment who on Actor { __typename login }`;

type Who = { __typename: string; login: string } | null;
interface Reviewer { __typename?: string; login?: string; name?: string }
interface TimelineNode {
  __typename: string; id: string; createdAt?: string; submittedAt?: string | null; url?: string; bodyText?: string; author?: Who; actor?: Who;
  reviewState?: string; comments?: { totalCount: number; nodes: { bodyText: string }[] }; requestedReviewer?: Reviewer | null;
}
interface Check { __typename: string; name?: string; conclusion?: string | null; completedAt?: string | null; context?: string; contextState?: string; createdAt?: string }
interface Node {
  // GraphQL won't return two types under one name, hence the aliases.
  state?: 'OPEN' | 'CLOSED' | 'MERGED'; issueState?: 'OPEN' | 'CLOSED';
  __typename: string; number: number; title: string; body: string; url: string; isDraft?: boolean;
  createdAt: string; updatedAt: string; mergedAt?: string | null; headRefName?: string; reviewDecision?: string | null; author: Who; repository: { nameWithOwner: string };
  commits?: { nodes: { commit: { oid: string; committedDate: string; statusCheckRollup: { state: string; contexts?: { nodes: (Check | null)[] } | null } | null } }[] } | null;
  reviewRequests?: { nodes: { requestedReviewer: Reviewer | null }[] } | null;
  latestOpinionatedReviews?: { nodes: { state: string; author: { login: string } | null }[] } | null;
  timelineItems?: { nodes: (TimelineNode | null)[] } | null;
  issueTimeline?: { nodes: (TimelineNode | null)[] } | null;
}
type Role = NonNullable<Facts['role']>;
const CHECKS: Record<string, Facts['checks']> = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'running', EXPECTED: 'running' };
const nameOf = (r?: Reviewer | null) => r?.login ?? r?.name;
const refOf = (n: Node) => `${n.repository.nameWithOwner}#${n.number}`;

function toItem(n: Node, role: Role): ItemInput {
  const mine = role === 'author';
  const attention: Attention[] = [];
  const state = n.state ?? n.issueState;
  let status = state === 'MERGED' ? 'Merged' : state === 'CLOSED' ? 'Closed' : 'Open';
  const open = state === 'OPEN';
  let facts: Facts = {};

  if (n.__typename === 'PullRequest') {
    const waitingOn = (n.reviewRequests?.nodes ?? []).map((r) => nameOf(r.requestedReviewer)).filter((x) => x !== undefined);
    const reviews = (n.latestOpinionatedReviews?.nodes ?? []).map((r) => ({ state: r.state, by: r.author?.login ?? 'someone' }));
    // GitHub keeps saying "changes requested" after you ask for another look. Then it's their turn, not yours.
    const changesBy = reviews.filter((r) => r.state === 'CHANGES_REQUESTED' && !waitingOn.includes(r.by)).map((r) => r.by);
    const approvedBy = reviews.filter((r) => r.state === 'APPROVED').map((r) => r.by);
    const checks = CHECKS[n.commits?.nodes[0]?.commit.statusCheckRollup?.state ?? ''];
    facts = { role, draft: !!n.isDraft, mergedAt: n.mergedAt ?? undefined, checks, approvedBy, changesBy, waitingOn };
    if (open) {
      const approved = n.reviewDecision ? n.reviewDecision === 'APPROVED' : approvedBy.length > 0;
      status = n.isDraft ? 'Draft' : changesBy.length ? 'Changes requested' : approved ? 'Approved' : 'Waiting for review';
      if (mine && changesBy.length) attention.push('changes_requested');
      if (mine && checks === 'failing') attention.push('ci_failing');
      if (role === 'reviewer') attention.push('review_requested');
    }
  }
  return {
    source: 'github', externalId: refOf(n), kind: n.__typename === 'Issue' ? 'issue' : 'pr',
    title: n.title, body: n.body, url: n.url, status, statusCategory: open ? 'in_progress' : 'done', container: n.repository.nameWithOwner,
    person: n.author?.login ?? 'a deleted account', branch: n.headRefName, mine, attention, updatedAt: n.updatedAt, facts,
  };
}

function toHistory(n: Node, viewer: string): History {
  const by = (who: Who | undefined) => ({ actor: who?.login ?? 'Someone', me: who?.login === viewer, bot: who?.__typename === 'Bot' });
  const nodes = (n.timelineItems ?? n.issueTimeline)?.nodes.filter((t) => t !== null) ?? [];
  const merged = nodes.some((t) => t.__typename === 'MergedEvent');
  const entries: ActivityInput[] = [{ id: `${refOf(n)}:opened`, kind: 'opened', at: n.createdAt, ...by(n.author), url: n.url }];

  for (const t of nodes) {
    const base = { id: t.id, at: t.submittedAt ?? t.createdAt ?? '', url: t.url ?? n.url };
    switch (t.__typename) {
      case 'IssueComment':
        entries.push({ ...base, kind: 'commented', ...by(t.author), body: t.bodyText });
        break;
      case 'PullRequestReview': {
        if (!t.submittedAt) break; // still a draft
        const verdict = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested' }[t.reviewState ?? ''];
        const count = t.comments?.totalCount ?? 0;
        const body = t.bodyText || t.comments?.nodes[0]?.bodyText || '';
        // A reply in a review thread also arrives as a "review", with no verdict.
        entries.push({ ...base, ...by(t.author), kind: verdict ? 'reviewed' : 'commented', detail: verdict, body: count > 1 ? `${body}\n(${count} comments on the code)` : body });
        break;
      }
      case 'ReviewRequestedEvent': {
        const who = nameOf(t.requestedReviewer);
        // Code owners often add several people at once. That is one piece of news.
        const last = entries.at(-1)!;
        const together = last.kind === 'review_requested' && last.actor === by(t.actor).actor && Date.parse(base.at) - Date.parse(last.at) < 60_000;
        if (!who) break;
        if (together) last.detail += `, ${who === viewer ? 'you' : who}`;
        else entries.push({ ...base, kind: 'review_requested', ...by(t.actor), detail: who === viewer ? 'you' : who });
        break;
      }
      case 'ReadyForReviewEvent': entries.push({ ...base, kind: 'ready_for_review', ...by(t.actor) }); break;
      case 'MergedEvent': entries.push({ ...base, kind: 'merged', ...by(t.actor) }); break;
      case 'ReopenedEvent': entries.push({ ...base, kind: 'reopened', ...by(t.actor) }); break;
      case 'ClosedEvent': if (!merged) entries.push({ ...base, kind: 'closed', ...by(t.actor) }); break;
    }
  }

  const commit = n.commits?.nodes[0]?.commit;
  if (commit && CHECKS[commit.statusCheckRollup?.state ?? ''] === 'failing') {
    const failed = (commit.statusCheckRollup!.contexts?.nodes ?? []).filter((c) => c !== null).flatMap((c) => {
      const bad = c.__typename === 'CheckRun' ? ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'].includes(c.conclusion ?? '') : ['FAILURE', 'ERROR'].includes(c.contextState ?? '');
      return bad ? [{ name: c.name ?? c.context ?? 'a check', at: c.completedAt ?? c.createdAt ?? commit.committedDate }] : [];
    });
    entries.push({
      id: `${refOf(n)}:checks:${commit.oid}`, kind: 'checks_failed', actor: 'GitHub', me: false, url: `${n.url}/checks`,
      at: failed.map((f) => f.at).sort()[0] ?? commit.committedDate, detail: [...new Set(failed.map((f) => f.name))].join(', '),
    });
  }
  // `last: 30` may have cut off the start, so only vouch for what's after the oldest one received.
  return { externalId: refOf(n), completeSince: nodes.length < 30 ? '' : (nodes[0].submittedAt ?? nodes[0].createdAt ?? ''), entries };
}

export function githubConnector(config: NonNullable<Config['github']>, gh: RunGh = runGh): Connector {
  let viewer = '';
  async function search(q: string): Promise<Node[]> {
    const nodes: Node[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 12; page++) {
      const { code, stdout, stderr } = await gh([
        'api', 'graphql', ...(config.host ? ['--hostname', config.host] : []),
        '-f', `query=${QUERY}`, '-f', `q=${q}`, ...(cursor ? ['-f', `cursor=${cursor}`] : []),
      ]);
      if (code === 'ENOENT') throw new Error("Can't find the gh command. Install it with brew install gh, then run gh auth login.");
      let result: any;
      try { result = JSON.parse(stdout); } catch { /* gh failed before GitHub answered */ }
      // One unreadable field makes gh exit with an error while the rest of the answer is fine, so go by the data.
      const found = result?.data?.search;
      if (!found) {
        const reason = result?.errors?.[0]?.message ?? result?.message ?? stderr.trim().split('\n')[0];
        throw new Error(/auth|401|credential|not logged/i.test(`${reason} ${stderr}`)
          ? 'gh is not signed in. Run gh auth login.' : `gh: ${reason || `stopped with ${code}`}`);
      }
      viewer = result.data.viewer?.login ?? viewer;
      nodes.push(...found.nodes.filter((n: Node | null) => n?.number));
      if (!found.pageInfo.hasNextPage) break;
      cursor = found.pageInfo.endCursor;
    }
    return nodes;
  }

  return {
    source: 'github',
    async fetch() {
      const scope = config.orgs.map((o) => ` org:${o}`).join('');
      const recent = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
      const [reviewed, reviews, open, issues, closed] = await Promise.all([
        search(`is:open is:pr archived:false reviewed-by:@me -author:@me${scope}`),
        search(`is:open is:pr archived:false ${config.teamReviews ? 'review-requested' : 'user-review-requested'}:@me${scope}`),
        search(`is:open is:pr archived:false author:@me${scope}`),
        search(`is:open is:issue archived:false assignee:@me${scope}`),
        search(`is:closed is:pr author:@me closed:>=${recent}${scope}`), // so a workstream still shows what just merged
      ]);
      // Later ones win: a PR I reviewed can be waiting on me again.
      const found = new Map<string, [Node, Role]>();
      for (const n of reviewed) found.set(n.url, [n, 'reviewed']);
      for (const n of reviews) found.set(n.url, [n, 'reviewer']);
      for (const n of [...open, ...issues, ...closed]) found.set(n.url, [n, 'author']);
      const all = [...found.values()];
      return { items: all.map(([n, role]) => toItem(n, role)), histories: all.map(([n]) => toHistory(n, viewer)) };
    },
  };
}
