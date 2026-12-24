# @beon-tech/ai-score

The CLI behind [AI Workflow Score](https://ai-score.beon.tech), by BEON.tech.
It scans the session data that coding agents already keep on your machine,
derives privacy-safe edit/check evidence, and submits it for scoring. The
server returns one score out of 100 over six dimensions — leverage, craft,
verification, delivery, consistency and customization — and the CLI prints
it with where you sit on the public board and your friend-challenge link.

```sh
npx @beon-tech/ai-score              # sign in if needed, scan, summarize, upload
npx @beon-tech/ai-score --dry-run    # scan and summarize only — never touches the network
npx @beon-tech/ai-score --audit      # print the exact JSON that would be uploaded
```

Uploading requires signing in once per machine. The first upload opens your
browser automatically; you can also do it up front:

```sh
npx @beon-tech/ai-score login        # choose a provider in the browser, then close the tab
npx @beon-tech/ai-score whoami       # show which account this machine submits as
npx @beon-tech/ai-score logout       # forget the cached token
```

**BEONers:** use [`@beon-tech/beoner-ai-score`](beoner/) instead — the same
CLI, signed in with your BEON Google account, so your results show up in AI
Coding Pulse:

```sh
npx @beon-tech/beoner-ai-score       # sign in with BEON Google if needed, scan, upload
```

## Supported harnesses

| Harness           | Source scanned                                                                  |
| ----------------- | ------------------------------------------------------------------------------- |
| Claude Code       | `~/.claude/projects/*/*.jsonl` + each session's `subagents/*.jsonl` (see below) |
| Codex             | `~/.codex/sessions/**/*.jsonl` (+ `archived_sessions`)                          |
| Copilot CLI       | `~/.copilot/session-state/*/events.jsonl`                                       |
| Copilot (VS Code) | VS Code's `workspaceStorage/*/chatSessions/*.json` (stable + Insiders)          |
| Cursor CLI        | `~/.cursor/chats/**/store.db` (`node:sqlite`)                                   |
| Cursor (app)      | Cursor's `globalStorage/state.vscdb` and `workspaceStorage` (`node:sqlite`)     |

Sources marked `node:sqlite` need Node ≥ 22.5; on older Node those harnesses
report a `skippedReason` and the rest of the scan proceeds.

The scanner reads local Git history, including reflogs, for commits by your
configured Git email touching files edited in a session. If you also commit
with another address (such as GitHub noreply), set `AI_SCORE_GIT_EMAILS` to
a comma-separated list of your additional addresses before scanning. Emails,
paths and commit IDs stay local. A scan may include dates of code edits in UTC.
See [WIRE_FORMAT.md](WIRE_FORMAT.md) for coverage and attribution limits.

Codex shares its transcript store between its CLI and desktop app. Claude Code
does for plain desktop sessions, but its agent mode (Cowork) runs in sandboxes
that each keep their own `.claude/projects` tree under
`~/Library/Application Support/Claude/local-agent-mode-sessions/` (Windows:
`%APPDATA%\Claude\…`, Linux: `~/.config/Claude/…`), so those trees are scanned
too. A Claude Code session's subagents are separate files in
`<project>/<session-id>/subagents/`; they are merged back into the session by
timestamp so delegated edits, checks and errors count where they happened.

Cursor ships two products that share a name and nothing else, so they report as
two harnesses — `cursor-cli` and `cursor-ide`. They record different things:
the desktop app tracks tokens, cost and per-session diff stats, while the CLI's
session store keeps neither timestamps per message nor token counts, so
`cursor-cli` sessions carry a model id with an empty usage bucket and no
`longestTurnMs`.

GitHub Copilot splits the same way into `copilot-cli` and `copilot-ide`. The
CLI's event log only records token totals and diff stats in its shutdown
event, so a session that crashed or is still open reports an empty usage
bucket. VS Code's chat files store prompt/completion token counts but almost
never cache reads, and no tool exit codes at all — a command's outcome there
is only as knowable as the persisted result details make it.

Harness data is read-only — the CLI never modifies it. The one thing it writes
outside of `--out` is your access token, cached in
`~/.config/beon/ai-score.json` with `0600` permissions.

## Authentication

Submissions are attributed to an account you sign in to, not to a string your
machine asserts. `login` uses the OAuth 2.0 device authorization grant
(RFC 8628): the CLI asks the server for a code, opens the approval page, and
polls until you approve. Because the browser does the provider handshake, the
CLI never holds a GitHub or GitLab credential — only a Beon-issued token — and
new providers can be added server-side without a new release of this package.

Compare the code in your terminal against the one on the page before
approving. If they differ, someone else sent you that link; deny it.

There is no local HTTP listener, so this works over SSH and inside containers.
Use `--no-browser` to print the URL instead of opening one, and
`AI_SCORE_TOKEN` for CI, where no browser can open at all:

```sh
AI_SCORE_TOKEN=… npx @beon-tech/ai-score --yes
```

### BEONers (`--beon`)

`--beon` runs the same device flow with a second client id,
`ai-score-cli-beon`. The server only lets a BEON Google account (the
`beon.tech` Workspace) claim and approve a code minted for it, and marks every
run submitted with the resulting token as that BEONer's — which is what AI
Coding Pulse reads. GitHub's email cannot say which employee a run belongs
to; the BEON Google account can.

The BEON token is cached apart from the default one (under
`<origin>#beon` in the same credential file), so a BEONer can keep a personal
GitHub login on the same machine: `--beon` always uses, refreshes and clears
only the BEON login, and a plain run never sends the BEON token. `login`,
`whoami` and `logout` all take `--beon`.

BEONers run it through [`@beon-tech/beoner-ai-score`](beoner/), a few-line
wrapper with `--beon` always on, rather than a flag they would have to
remember on every run: a plain `npx @beon-tech/ai-score` from shell history
would upload to their GitHub account and never reach Pulse. It depends on the
exact `@beon-tech/ai-score` version it was released with, and the release
workflow publishes both at one version (see _Releasing_).

## Privacy model

All classification happens on-device. The CLI transiently inspects tool
arguments, structured result statuses, and recorded check output (only to read
a test runner's own pass/fail summary when a pipe hid the exit code) to
recognize edits, tests, typechecks, builds, lint runs and delivery events,
then immediately discards the raw values.
What leaves your machine is structural metadata and derived enums only. **No
code, prompts, message text, file paths, branch names, raw commands, arguments,
or tool outputs are uploaded.** The full field-by-field contract is in
[WIRE_FORMAT.md](./WIRE_FORMAT.md).

Two things leave your machine besides the payload, both only when you sign in:
the device-flow exchange with `ai-score.beon.tech`, and the access token
presented on upload. Your provider account is verified in the browser, so no
provider credential ever reaches this CLI.

You can hold the tool to that promise before anything is sent:

```sh
npx @beon-tech/ai-score --dry-run --audit          # inspect payload in the terminal
npx @beon-tech/ai-score --dry-run --out report.json # or write it to a file
```

`--dry-run` needs no account and touches no network, so it works before you
ever sign in. This package has zero runtime dependencies, so auditing the
code means reading `src/` and nothing else.

## Commands and options

```
(no command)        scan, summarize, upload
login               sign in through the browser
logout              forget the cached token for this server
whoami              print the account this machine submits as
```

```
--harness <names>   comma-separated subset: claude-code,codex,copilot-cli,
                    copilot-ide,cursor-cli,cursor-ide
--url <url>         ai-score server (default: $AI_SCORE_URL or
                    https://ai-score.beon.tech)
--no-browser        print the login URL instead of opening a browser
--beon              BEONers: sign in and submit with your BEON Google account
--audit             print the exact JSON payload
--out <file>        write the payload to a file
--dry-run           never touch the network
--yes               skip remaining interactive prompts
--endpoint <url>    deprecated: exact submissions URL, overrides --url
--verbose           log each session file as it is parsed
```

| Environment variable | Effect                                        |
| -------------------- | --------------------------------------------- |
| `AI_SCORE_TOKEN`     | use this token instead of signing in (for CI) |
| `AI_SCORE_URL`       | default server, same as `--url`               |
| `XDG_CONFIG_HOME`    | where the token is cached, if set             |

### Protected deployments

For a deployment using Vercel Trusted Sources, set `AI_SCORE_VERCEL_OIDC_ORIGIN`
to the exact HTTPS origin you trust. The CLI uses a short-lived `VERCEL_OIDC_TOKEN`
only for that origin. A different target or a redirect stops the request. The
CLI does not save the Vercel token. Leave the origin unset for ordinary use.

From a directory linked to the **AI Score web project**, run the installed
CLI with the Vercel CLI's environment. Use your deployment's origin in place of
the example below. The browser also needs access to that Vercel project.

```sh
export AI_SCORE_URL=https://score.example.org
export AI_SCORE_VERCEL_OIDC_ORIGIN="$AI_SCORE_URL"
vercel env run -- ai-score login
vercel env run -- ai-score whoami
vercel env run -- ai-score
unset AI_SCORE_URL AI_SCORE_VERCEL_OIDC_ORIGIN
```

## Architecture

```
src/
  cli.ts             argument parsing, commands, orchestration
  config.ts          resolves which server to talk to
  types.ts           the beon.ai-score.v2 wire format
  workflow.ts        local command classification and workflow reduction
  adapters/
    claude-code.ts   one adapter per harness — each translates its native
    codex.ts         on-disk format into the common SessionRecord shape
    cursor-cli.ts
    cursor-ide.ts
  auth/
    index.ts         login/logout/whoami orchestration and token resolution
    client.ts        the credential chokepoint (device flow + session lookup)
    store.ts         the token cache, 0600, keyed by server origin
    browser.ts       best-effort browser launch
  summary.ts         human-readable terminal summary
  send.ts            the payload chokepoint (one POST)
```

Design rules:

- **The client derives evidence but never scores it.** It classifies native
  records into fixed workflow enums; all weighting and eligibility remain
  server-side. A classifier change requires engineers to rescan local history,
  while a score-weight change remains fully server-side.
- **Adapters are defensive.** Harness log formats are undocumented internals
  that change between versions. Unparseable records are skipped and counted
  (`parseErrors`), never fatal.
- **Two network chokepoints, with distinct jobs.** `send.ts` is the only file
  that sends a payload, and it never obtains credentials. `auth/client.ts` is
  the only file that obtains or presents credentials, and it never sees a
  payload. Auditing what leaves the machine means reading those two files.
- **The client asserts no identity.** It sends a token; the server decides who
  that is. Nothing in the payload says who you are, which is why provider
  support lives entirely on the server.

### Adding a harness

Implement the `Adapter` interface in `src/adapters/<name>.ts`, register it in
`src/adapters/index.ts`, add the `HarnessName` union member in `types.ts`, and
document any new fields in `WIRE_FORMAT.md`. Raw text may only be inspected
transiently by a local classifier; only names, counts, timestamps, enums and
hashes may enter `SessionRecord`.

### Adding a sign-in provider

Nothing to do here. The CLI has no provider code — it only knows how to run a
device flow against the server, and the server owns which providers exist. Add
the provider to the server's auth config and a button to its approval page;
engineers get it without updating this package.

## Server contract

The CLI POSTs the payload as JSON to `<server>/api/v1/submissions` with an
`Authorization: Bearer <token>` header, and treats any 2xx as success. A 401 or
403 means the token is dead: the CLI drops it and tells the engineer to log in
again. The ingest endpoint validates `schema === "beon.ai-score.v2"`, resolves
the submitter from the token (**never** from the payload), stores the raw
submission, and computes the score server-side so its weights can evolve
independently of the client. The response's `score` carries the merged Overall
Score; its `workflow` field holds the evidence behind the workflow dimensions,
which older clients simply ignore.

Auth endpoints used, all under `<server>/api/auth`:
`POST /device/code`, `POST /device/token`, `GET /get-session`.

## Development

```sh
pnpm install
pnpm build
pnpm test
node dist/cli.js --dry-run --verbose

# against a local server
AI_SCORE_URL=http://localhost:3000 node dist/cli.js login
```

## Releasing

Every push to `main` automatically publishes a patch release via the
[release workflow](.github/workflows/release.yml): CI bumps the version,
builds, smoke-tests, publishes to npm, and pushes the release commit and
`vX.Y.Z` tag back — the tag only lands if the publish succeeded. For a minor
or major release, trigger the workflow manually instead:

```sh
gh workflow run Release --repo BEON-Tech/ai-score -f bump=minor
```

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers)
(GitHub Actions OIDC — no npm tokens anywhere), which attaches a provenance
attestation linking the published tarball to the exact commit and workflow run
that built it. Never bump versions locally.

The same release publishes [`@beon-tech/beoner-ai-score`](beoner/) at the same
version (`scripts/sync-beoner-version.mjs` pins it), after the main package is
out, so a problem with the wrapper never holds back `@beon-tech/ai-score`.
Trusted publishing is configured per package, and npm only allows it once a
package exists: its very first version has to be published by hand by an
`@beon-tech` member (`cd beoner && npm publish --access public`), after which
its trusted publisher is set to this repo's `release.yml`.
