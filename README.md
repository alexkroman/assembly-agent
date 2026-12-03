# assembly-agent

A voice assistant on the web: one orb, live or off, and one long conversation per
person. It runs the aai-device agent (`agent.ts`, `tools/`, `workflows/`,
`system-prompt.md`) on the [aai SDK](https://github.com/alexkroman/agent), served by a
small Node server that holds every API key.

- **Sign in with AssemblyAI** (Supabase Auth, custom OIDC provider). Everyone gets their
  own agent: memory, profile, connected apps, reminders and history are keyed to their
  user, and the server, not the browser, decides who is asking.
- **Memory works like Meta's Muse**: Markdown files per user in Supabase —
  `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, and `memory/YYYY-MM-DD.md` daily
  notes — loaded at every session start, written by the agent during and after each
  conversation, and editable on the page (the Memory icon, a CodeMirror editor).
- **Apps** (Gmail, Calendar, Slack… via Composio) connect from the Apps icon.
- **Artifacts**: ask for something to keep ("make me a printable packing list", "build a
  tip calculator", "put those quotes in a spreadsheet") and a background run, with web
  search, writes it: a web page or small app, a printable document, Markdown, CSV or
  another plain file (`artifacts.ts`, `workflows/artifact.ts`, the `*_artifact` tools).
  The speaker says when it's ready; the Artifacts icon lists them to open, download or
  delete, and changes go by voice too. Each file is served to its owner only, under a
  sandboxing CSP, so model-written script never runs as the site (`server.mjs`).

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
   `openid email profile`. Put its id and secret in `ASSEMBLYAI_OAUTH_CLIENT_ID` and
   `ASSEMBLYAI_OAUTH_CLIENT_SECRET`.
2. `node scripts/setup-auth.mjs` registers it in Supabase as `custom:assemblyai`.
3. In Supabase → Authentication → URL Configuration, allow
   `<PUBLIC_URL>/auth/callback` as a redirect URL.

## Deploy (Fly.io)

Live at <https://heyblurt.fly.dev>: ONE always-on machine (`fly.toml`), because the
voice sessions, the inbox socket that plays reminders and the reminder timers all live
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
./check.sh          # every gate below, fastest first; CI runs exactly this
./check.sh --fix    # format and lint-fix first
./check.sh sql yaml # just those gates
npm run eval        # agent.eval.test.ts: real sessions against a live model (spends money)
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
