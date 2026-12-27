import { GOOGLE_SIGN_IN, type ItemKind, type Source } from '../shared/types.ts';
import type { Connector } from './connectors/types.ts';

export const NAMES: Record<Source, string> = { github: 'GitHub', jira: 'Jira', gcal: 'Google Calendar' };
const KINDS: Record<ItemKind, string> = { ticket: 'ticket', pr: 'pull request', issue: 'issue', event: 'meeting' };

/** Tries each source once. Prints counts only, never titles, so the output is safe to share. */
export async function check(connectors: Connector[]): Promise<boolean> {
  const lines = await Promise.all(connectors.map(async (c) => {
    try {
      const { items } = await c.fetch();
      const kinds = Object.entries(Object.groupBy(items, (i) => i.kind)).map(([kind, list]) => `${list!.length} ${KINDS[kind as ItemKind]}${list!.length === 1 ? '' : 's'}`);
      return { ok: true, text: `ok    ${NAMES[c.source]}: ${kinds.join(', ') || 'connected, nothing in flight'}` };
    } catch (e) {
      const { message } = e as Error;
      if (message === GOOGLE_SIGN_IN) return { ok: true, text: `to do ${NAMES[c.source]}: sign in from the board after you start Worklog` };
      return { ok: false, text: `FAIL  ${NAMES[c.source]}: ${message}` };
    }
  }));
  for (const { text } of lines) console.log(text);
  return lines.every((l) => l.ok);
}
