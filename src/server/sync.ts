import type { Connector } from './connectors/types.ts';
import { relink } from './linker.ts';
import type { Store } from './store.ts';

export function createSync(store: Store, connectors: Connector[]) {
  let running: Promise<void> | null = null;

  async function once() {
    await Promise.all(
      connectors.map(async ({ source, fetch }) => {
        try {
          const items = await fetch();
          store.transaction(() => {
            store.replaceItems(source, items);
            store.setSync(source, null);
          });
        } catch (e) {
          // Keep the last good copy: old data plus a visible error beats an empty screen.
          console.error(`Sync failed for ${source}:`, e);
          store.setSync(source, (e as Error).message);
        }
      }),
    );
    store.transaction(() => relink(store));
  }

  /** Overlapping calls share one run. */
  return () => (running ??= once().finally(() => (running = null)));
}
