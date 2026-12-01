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

## Run it locally

```sh
npm install
cp .env.example .env        # fill it in; see "Keys" below
npm run start:dev           # builds, then http://127.0.0.1:3000 with a local dev sign-in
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

## Deploy

Any host that runs a long-lived Node process with WebSockets (Fly, Render, Railway, a
VM, a container):

```sh
npm ci && npm run build
PORT=8080 node --env-file-if-exists=.env server.mjs   # binds 0.0.0.0 by default
```

Set every name in `.env.example` as an environment variable, with
`PUBLIC_URL=https://your.domain` and a fresh `SESSION_SECRET` (`openssl rand -hex 32`).
Set `DATABASE_URL` (Supabase's session pooler string) so reminders and other runs
survive a restart. Apply the schema once: `supabase db push --remote`
(`supabase/migrations/`).

## Keys

All are server-side and read from the environment; none reaches the browser
(`check.sh` fails the build if one does). See `.env.example` for what each is for.

## Checks

```sh
./check.sh          # lint, length, escape hatches, tenancy, secrets, types, tests, build, bundle
./check.sh --fix    # format and lint-fix first
npm run eval        # agent.eval.test.ts: real sessions against a live model (spends money)
```

The `tenancy` gate fails any Supabase query on a per-user table that isn't scoped by
`client_id`; the `server` specs prove the browser can't choose its own user.
