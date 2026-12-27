import type { Connector } from './connectors/types.ts';
import { relink } from './linker.ts';
import type { Store } from './store.ts';

export function createSync(store: Store, connectors: Connector[]) {
  let running: Promise<void> | null = null;

  async function once() {
    await Promise.all(
      connectors.map(async ({ source, fetch }) => {
        try {
          const { items, histories = [] } = await fetch();
          store.transaction(() => {
            store.replaceItems(source, items);
            store.recordHistory(source, histories);
            store.setSync(source, null);
          });
        } catch (e) {
          // Keep the last good copy: old data plus a visible error beats an empty screen.
          const { message } = e as Error;
          if (store.syncState().find((s) => s.source === source)?.error !== message) console.error(`${source}: ${message}`);
          store.setSync(source, message);
        }
      }),
    );
    store.transaction(() => relink(store));
  }

  /** Overlapping calls share one run. */
  return () => (running ??= once().finally(() => (running = null)));
}
