# Worklog

One local board for the work you have in flight. It groups Jira tickets, GitHub pull requests and calendar events into workstreams, lets you attach notes and todos, and gives Claude Code the same view over MCP.

**Status:** the board, notes, todos, search and MCP server work. GitHub, Jira and Calendar are not connected yet, so use the demo to see it full.

## Run it

You need Node 22.18 or later (24 is a good choice) and Yarn 1.22 (`brew install yarn`, or `npm install -g yarn`).

```bash
yarn install
yarn demo     # invented data, http://127.0.0.1:4401, resets on every start
yarn start    # your own board, http://127.0.0.1:4400
```

To update: `git pull && yarn install`, then restart.

## Connect Claude Code

```bash
yarn setup          # prints the `claude mcp add` command for your board
yarn setup --demo   # the same for the demo
```

Run the printed command once. It contains a private token, so don't share or commit it. Worklog has to be running for the tools to work.

Then, on a branch such as `SHIP-412-label-retry`, try "what does my worklog say about this branch?"

| Tool | Does |
|---|---|
| `get_overview` | What needs you, open workstreams, today, todos |
| `get_workstream` | One piece of work in full, by ticket key, PR, URL or git branch |
| `search` | Full text across everything |
| `add_note`, `add_todo`, `update_todo`, `link_items` | Changes to your own notes, todos and links |

Nothing writes to Jira, GitHub or Calendar. Text that other people wrote is returned under `external`, so a session can tell it from your own notes.

## Your data

Everything personal is in `~/.worklog`, never in this repository:

- `worklog.db`: notes, todos and links, plus a cache of the sources. This is the file to back up.
- `config.json`: port, sync interval, and how many days count as quiet
- `mcp-token`: delete it and rerun `yarn setup` to get a new one

The server listens on `127.0.0.1` only. It also rejects requests with an unexpected `Host` or `Origin`, so web pages you visit can't reach it.

## How grouping works

After each sync, `src/server/linker.ts` rebuilds the automatic links:

- Each ticket assigned to you is a workstream.
- A pull request joins a ticket when the key is in its branch or title. The description only counts if those have none.
- Your pull requests without a ticket get their own workstream.
- A meeting joins if it names the key. If it only shares words with the title, you're asked first.

Anything you link or unlink by hand stays that way.

## Work on it

```bash
yarn dev:server   # demo data, restarts on change
yarn dev:web      # http://localhost:5173, in a second terminal
yarn test
yarn typecheck
```

To add a source, implement `Connector` (`src/server/connectors/types.ts`) and add it to the list in `src/server/main.ts`. The server runs its TypeScript directly, so stick to syntax Node can strip: no enums or parameter properties.
