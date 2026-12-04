# assembly-agent

A voice assistant on the web: one orb, live or off, and one long conversation per
person. It runs the aai-device agent (`agent.ts`, `tools/`, `workflows/`,
`system-prompt.md`) on the [aai SDK](https://github.com/alexkroman/agent), served by a
small Node server that holds every API key.

- **Sign in with AssemblyAI** (Supabase Auth, custom OIDC provider). Everyone gets their
  own agent: memory, profile, connected apps, reminders and history are keyed to their
  user, and the server, not the browser, decides who is asking.
- **Each user's own AssemblyAI key** (`server/assemblyai-keys.mjs`): sign-in trades their
  AssemblyAI tokens for an API key of their own, kept server-side and renewed before it
  rotates; sign-out revokes it. Their voice sessions and every background run they start
  are billed to it (the SDK's per-client `credentials`), never to a key of the server's.
- **Memory in Markdown**: Markdown files per user in Supabase —
  `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, and `memory/YYYY-MM-DD.md` daily
  notes — loaded at every session start, written by the agent during and after each
  conversation, and editable on the page (the Memory icon, a CodeMirror editor).
- **Apps** (Gmail, Calendar, Slack… via Composio) connect from the Apps icon.
- **Artifacts**: ask for something to keep ("write me a packing list for Lisbon", "put
  those quotes in a table") and a background run, with web search, writes it as Markdown
  to `artifacts/<name>.md` among the memory files (`src/artifacts/artifacts.ts`,
  `workflows/artifact.ts`, the `*_artifact` tools). The agent tells them when it's saved;
  it is viewed, edited and deleted on the Memory page like any other file, and changed by
  voice too.
- **Background news, told by the agent** (`src/messaging/notices.ts`): a reminder coming due, a
  finished job, a call's outcome or a watch firing is queued in the `notices` table,
  never spoken by the run itself. The live agent words it (the SDK's
  `speech.announce`, via `POST /api/announce`) as soon as it arrives while the orb is on,
  or the next time the orb is turned on. Nothing plays while the orb is off.

## Layout

```text
agent.ts, client.tsx,     the aai entry points: the aai CLI looks for these, and for
system-prompt.md,         tools/ (one file per tool) and workflows/, at the root
index.html
tools/  workflows/        the agent's tools and background workflows
ui/                       the page's components
src/                      what tools/ and workflows/ share, by domain (memory/, calls/,
                          reminders/, apps/, messaging/, search/, artifacts/)
server/                   the Node server in front of the agent: sign-in, tenancy, keys
test/helpers/             what the specs share
evals/                    agent.eval.test.ts's cases (it stays at the root for `aai eval`)
scripts/                  check.sh, the guards, one-off setup
supabase/                 migrations
caller/                   the calling agent: its own project, deployed on its own
```

Each spec sits beside the code it covers (`src/memory/memory.test.ts`). `src/` and
`test/` are imported as `#src/…` and `#test/…` (`package.json` `imports`), and
same-folder imports stay relative.

## Run it locally

```sh
npm install
cp .env.example .env # fill it in; see "Keys" below
npm run start:dev    # builds, then http://127.0.0.1:3000 with a local dev sign-in
```

`start:dev` adds a "Local dev sign-in" button (one fixed local user), so the app runs
before the AssemblyAI Connected App exists. It refuses to start unless bound to
127.0.0.1.

## Sign in with AssemblyAI

1. Get a **Connected App** on AssemblyAI's auth (issuer `https://auth.assemblyai.com`)
   with redirect URI `<SUPABASE_URL>/auth/v1/callback` and scopes
   `openid email profile offline_access aai:api` (`aai:api` is what the API-key exchange
   checks; `offline_access` gives the refresh token that renews the key). Put its id and
   secret in `ASSEMBLYAI_OAUTH_CLIENT_ID` and `ASSEMBLYAI_OAUTH_CLIENT_SECRET`.
2. `node scripts/setup-auth.mjs` registers it in Supabase as `custom:assemblyai`.
3. In Supabase → Authentication → URL Configuration, allow
   `<PUBLIC_URL>/auth/callback` as a redirect URL.
4. `supabase db push` creates `assemblyai_connections`, where each user's key and
   refresh token are kept (service role only). Users who signed in before the scopes
   changed are asked to sign in again: that is what makes their key.

## Deploy (Fly.io)

Live at <https://heyblurt.fly.dev>: ONE always-on machine (`fly.toml`), because the
voice sessions, the inbox socket that wakes a live page and the reminder timers all live
in that process (durable in Postgres via `DATABASE_URL`). Serverless hosts freeze idle
instances and cap WebSocket lifetimes, which breaks exactly those.

```sh
fly deploy --remote-only --ha=false # builds the Dockerfile on Fly's builder
fly logs                            # what the server prints
fly secrets set NAME=value          # every name in .env.example; restarts the machine
```

Secrets are set from `.env` (plus `PUBLIC_URL=https://heyblurt.fly.dev` and a
production `SESSION_SECRET`); `ALLOW_DEV_LOGIN` is never set there. Schema changes:
`supabase db push --remote` (`supabase/migrations/`).

## Keys

All are server-side and read from the environment; none reaches the browser
(`check.sh` fails the build if one does). See `.env.example` for what each is for.

## Checks

```sh
scripts/check.sh          # every gate below, fastest first; CI runs exactly this
scripts/check.sh --fix    # format and lint-fix first
scripts/check.sh sql yaml # just those gates
npm run eval              # agent.eval.test.ts: real sessions against a live model (spends money)
```

Every file is linted and formatted. Biome covers TypeScript, JavaScript, JSON and CSS;
`format` runs Prettier over Markdown, YAML, shell, dotfiles, Dockerfiles and HTML; and
`markdown`, `yaml`, `shell`, `toml`, `sql`, `dockerfile` and `html` lint them with
markdownlint, yamllint, ShellCheck, Taplo, sqlfluff, hadolint and html-validate.
`.env.example` and the ignore files are formatted only. `filetypes` fails on any file
whose kind no gate reads. Coverage has floors too: `coverage` for the agent and browser
(vitest.config.ts), `server` for the sign-in server.

Locally that needs, beyond `npm install`, **pipx** (sqlfluff and yamllint run pinned
through it) and **curl** once (hadolint's native binary, checksum-pinned, cached in
`~/.cache/hadolint`; no Docker). GitHub's runners have both.

The `tenancy` gate fails any Supabase query on a per-user table that isn't scoped by
`client_id`; the `server` specs prove the browser can't choose its own user.
