import { GOOGLE_SIGN_IN, type ItemInput } from '../../shared/types.ts';
import type { GoogleAuth } from '../google-auth.ts';
import { request, type Fetch } from '../http.ts';
import type { Connector } from './types.ts';

const SKIP = new Set(['workingLocation', 'birthday']);
/** Descriptions are often HTML from meeting tools. */
const strip = (html: string) =>
  html.replace(/<br\s*\/?>|<\/(p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_, e) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e as string]!).trim();
/** All-day events have a bare date, which means midnight here, not midnight UTC. */
const when = (t: { dateTime?: string; date?: string }) => new Date(t.dateTime ?? `${t.date}T00:00:00`).toISOString();

export function calendarConnector(auth: Pick<GoogleAuth, 'accessToken' | 'reset'>, fetch: Fetch = globalThis.fetch): Connector {
  return {
    source: 'gcal',
    async fetch() {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 8); // today and a week ahead
      const events: any[] = [];
      let pageToken = '';
      for (let page = 0; page < 5; page++) {
        const res = await request('Google Calendar', fetch, `https://www.googleapis.com/calendar/v3/calendars/primary/events?${new URLSearchParams({
          timeMin: start.toISOString(), timeMax: end.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250',
          ...(pageToken && { pageToken }),
        })}`, { headers: { authorization: `Bearer ${await auth.accessToken()}` } });
        const data: any = await res.json().catch(() => ({}));
        if (res.status === 401) {
          auth.reset();
          throw new Error(GOOGLE_SIGN_IN);
        }
        if (!res.ok) throw new Error(`Google Calendar: ${data.error?.message ?? `answered with an error (${res.status})`}`);
        events.push(...(data.items ?? []));
        pageToken = data.nextPageToken ?? '';
        if (!pageToken) break;
      }
      const items = events
        .filter((e) => e.status !== 'cancelled' && e.start && !SKIP.has(e.eventType) &&
          !e.attendees?.some((a: any) => a.self && a.responseStatus === 'declined'))
        .map((e): ItemInput => ({
          source: 'gcal', externalId: e.id, kind: 'event', title: e.summary ?? 'Busy', body: strip(e.description ?? ''), url: e.htmlLink,
          person: e.organizer?.self ? undefined : (e.organizer?.displayName ?? e.organizer?.email), mine: true,
          updatedAt: e.updated ?? new Date().toISOString(), startsAt: when(e.start), endsAt: when(e.end ?? e.start),
        }));
      return { items };
    },
  };
}
