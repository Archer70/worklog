import type { History, ItemInput, Source } from '../../shared/types.ts';

export interface Connector {
  source: Source;
  /** Everything currently relevant. Anything left out is treated as no longer in flight. Throw on failure. */
  fetch(): Promise<{ items: ItemInput[]; histories?: History[] }>;
}
