import { execFile } from 'node:child_process';
import type { Attention, ItemInput } from '../../shared/types.ts';
import type { Config } from '../config.ts';
import type { Connector } from './types.ts';

/** Runs gh, which already knows how to sign in, so no GitHub token ever passes through here. */
export type RunGh = (args: string[]) => Promise<{ code: number | string; stdout: string; stderr: string }>;
const runGh: RunGh = (args) =>
  new Promise((resolve) => {
    execFile('gh', args, { maxBuffer: 32 * 1024 * 1024, timeout: 45_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 'TIMEOUT') : 0, stdout, stderr }));
  });

export const QUERY = `query($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 50, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on Issue { number title body url issueState: state updatedAt author { login } repository { nameWithOwner } }
      ... on PullRequest {
        number title body url state isDraft updatedAt headRefName reviewDecision
        author { login } repository { nameWithOwner }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        reviewRequests(first: 50) { nodes { requestedReviewer { __typename ... on User { login } } } }
        latestOpinionatedReviews(first: 50) { nodes { state author { login } } }
      }
    }
  }
}`;

interface Node {
  state?: 'OPEN' | 'CLOSED' | 'MERGED'; issueState?: 'OPEN' | 'CLOSED'; // GraphQL won't return two types under one name
  __typename: string; number: number; title: string; body: string; url: string; isDraft?: boolean;
  updatedAt: string; headRefName?: string; reviewDecision?: string | null; author: { login: string } | null; repository: { nameWithOwner: string };
  commits?: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] } | null;
  reviewRequests?: { nodes: { requestedReviewer: { login?: string } | null }[] } | null;
  latestOpinionatedReviews?: { nodes: { state: string; author: { login: string } | null }[] } | null;
}

function toItem(n: Node, role: 'mine' | 'reviewer'): ItemInput {
  const mine = role === 'mine';
  const attention: Attention[] = [];
  const state = n.state ?? n.issueState;
  let status = state === 'MERGED' ? 'Merged' : state === 'CLOSED' ? 'Closed' : 'Open';
  const open = state === 'OPEN';

  if (n.__typename === 'PullRequest' && open) {
    const asked = new Set(n.reviewRequests?.nodes.map((r) => r.requestedReviewer?.login));
    const reviews = n.latestOpinionatedReviews?.nodes ?? [];
    // GitHub keeps saying "changes requested" after you ask for another look. Then it's their turn, not yours.
    const blocking = reviews.some((r) => r.state === 'CHANGES_REQUESTED' && !asked.has(r.author?.login));
    const approved = n.reviewDecision ? n.reviewDecision === 'APPROVED' : reviews.some((r) => r.state === 'APPROVED');
    status = n.isDraft ? 'Draft' : blocking ? 'Changes requested' : approved ? 'Approved' : 'Waiting for review';
    if (mine && blocking) attention.push('changes_requested');
    const checks = n.commits?.nodes[0]?.commit.statusCheckRollup?.state;
    if (mine && (checks === 'FAILURE' || checks === 'ERROR')) attention.push('ci_failing');
    if (!mine) attention.push('review_requested');
  }
  return {
    source: 'github', externalId: `${n.repository.nameWithOwner}#${n.number}`, kind: n.__typename === 'Issue' ? 'issue' : 'pr',
    title: n.title, body: n.body, url: n.url, status, statusCategory: open ? 'in_progress' : 'done', container: n.repository.nameWithOwner,
    person: n.author?.login ?? 'a deleted account', branch: n.headRefName, mine, attention, updatedAt: n.updatedAt,
  };
}

export function githubConnector(config: NonNullable<Config['github']>, gh: RunGh = runGh): Connector {
  async function search(q: string): Promise<Node[]> {
    const nodes: Node[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 6; page++) {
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
      const [reviews, open, issues, closed] = await Promise.all([
        search(`is:open is:pr archived:false ${config.teamReviews ? 'review-requested' : 'user-review-requested'}:@me${scope}`),
        search(`is:open is:pr archived:false author:@me${scope}`),
        search(`is:open is:issue archived:false assignee:@me${scope}`),
        search(`is:closed is:pr author:@me closed:>=${recent}${scope}`), // so a workstream still shows what just merged
      ]);
      const items = new Map<string, ItemInput>();
      for (const n of reviews) items.set(n.url, toItem(n, 'reviewer'));
      for (const n of [...open, ...issues, ...closed]) items.set(n.url, toItem(n, 'mine'));
      return [...items.values()];
    },
  };
}
