export type Source = 'jira' | 'github' | 'gcal';
export type ItemKind = 'ticket' | 'pr' | 'issue' | 'event';
export type StatusCategory = 'todo' | 'in_progress' | 'done';
export type Attention = 'review_requested' | 'changes_requested' | 'ci_failing' | 'mentioned';
export type Author = 'me' | 'claude';

/** What a connector returns. `externalId` must be stable: links hang off it. */
export interface ItemInput {
  source: Source;
  externalId: string; // PROJ-123, owner/repo#45, calendar event id
  kind: ItemKind;
  title: string;
  body?: string;
  url?: string;
  status?: string; // as the source words it
  statusCategory?: StatusCategory;
  container?: string; // project or repository
  person?: string; // who wrote it or organised it
  branch?: string;
  mine: boolean; // assigned to me or written by me
  attention?: Attention[];
  updatedAt: string; // ISO 8601
  startsAt?: string;
  endsAt?: string;
}

export interface Item extends Required<Omit<ItemInput, 'statusCategory' | 'startsAt' | 'endsAt'>> {
  id: string;
  statusCategory: StatusCategory | null;
  startsAt: string | null;
  endsAt: string | null;
  gone: boolean; // the source stopped returning it
}

export interface Note { id: string; body: string; author: Author; createdAt: string; updatedAt: string }
export interface Todo {
  id: string; title: string; due: string | null; author: Author; createdAt: string; completedAt: string | null;
}

export interface Workstream {
  id: string;
  label: string | null; // ticket key or owner/repo#n
  title: string;
  archived: boolean;
  open: boolean;
  stale: boolean;
  needsMe: boolean;
  lastActivityAt: string;
  tickets: Item[];
  code: Item[]; // pull requests and issues
  events: Item[];
  suggested: Item[]; // possible matches waiting for a yes or no
  notes: Note[];
  todos: Todo[];
}

export interface About { id: string; label: string }
/** The error a calendar without a working sign-in reports. The board turns it into a button. */
export const GOOGLE_SIGN_IN = 'Google sign-in needed';
export interface SourceStatus { source: Source; lastSuccessAt: string | null; error: string | null }

export interface Overview {
  demo: boolean;
  needsMe: (Item & { workstream: About | null })[];
  workstreams: Workstream[]; // open ones, most recently active first
  today: Item[];
  todos: (Todo & { about: About[] })[]; // open ones, soonest due first
  notes: (Note & { about: About[] })[]; // most recent
  sources: SourceStatus[];
  staleAfterDays: number;
}

export interface SearchHit { id: string; type: 'item' | 'note' | 'todo' | 'workstream'; title: string; detail: string; url: string; workstream: About | null }
