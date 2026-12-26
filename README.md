# Worklog

One local board for the work you have in flight. It groups Jira tickets, GitHub pull requests and calendar events into workstreams, lets you attach notes and todos, and gives Claude Code the same view over MCP.

## Run it

You need Node 22.18 or later (24 is a good choice) and Yarn 1.22 (`brew install yarn`, or `npm install -g yarn`).

```bash
yarn install
yarn demo     # invented data, http://127.0.0.1:4401, resets on every start
yarn setup    # connect your accounts
yarn start    # your own board, http://127.0.0.1:4400
```

`yarn setup` asks which sources you want, and Enter keeps what you had before, so run it again whenever something changes. `yarn doctor` tests each connection. It prints counts and errors only, never titles or tokens.

To update: `git pull && yarn install`, then restart.

## Connect your accounts

All three are read-only: Worklog never changes anything in them.

**GitHub** uses the [`gh`](https://cli.github.com) command you're already signed in to, so there is no token to manage. If `gh auth status` is happy, so is Worklog. It shows your open pull requests, reviews requested from you, and issues assigned to you. For a company-hosted server, or to include reviews requested from your teams, see `config.json` below.

**Jira** uses an API token. [Create one](https://id.atlassian.com/manage-profile/security/api-tokens) with scopes, for Jira, and pick `read:jira-work` and `read:jira-user`. It shows tickets assigned to you.

**Google Calendar** uses a Google sign-in, which needs a client ID. To make one:

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Google Calendar API**.
2. Under **Google Auth Platform**, set the audience to **Internal** if your work account offers it. Otherwise choose External and add yourself as a test user.
3. Create a client of type **Desktop app**, and give its ID and secret to `yarn setup`.
4. Start Worklog and click **Sign in to Google** on the board.

With an External app, Google ends the sign-in every seven days. The button comes back when that happens.

## Connect Claude Code

```bash
yarn setup          # ends with the `claude mcp add` command for your board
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
- `config.json`: the settings below
- API tokens and the Google sign-in: in Keychain on a Mac, under `worklog`. On other systems they're in `secrets.json`, readable only by you.
- `mcp-token`: delete it and rerun `yarn setup` to get a new one

The server listens on `127.0.0.1` only. It also rejects requests with an unexpected `Host` or `Origin`, so web pages you visit can't reach it.

Restart Worklog after editing `config.json`:

| Setting | Meaning |
|---|---|
| `port`, `syncEveryMinutes`, `staleAfterDays` | Defaults: 4400, 3 and 4 |
| `github.orgs` | Only show these organizations. Empty means all |
| `github.teamReviews` | `true` also shows reviews requested from your teams |
| `github.host` | A company-hosted GitHub server |
| `jira.site`, `jira.email` | Which Jira, and who you are there |
| `jira.jql` | Which tickets to show |
| `google.clientId` | The client ID from the steps above |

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

To add a source, implement `Connector` (`src/server/connectors/types.ts`) and add it to `src/server/connectors/index.ts`. The server runs its TypeScript directly, so stick to syntax Node can strip: no enums or parameter properties.
