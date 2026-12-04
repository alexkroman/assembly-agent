// Register "Sign in with AssemblyAI" in Supabase Auth: a custom OIDC provider,
// `custom:assemblyai`, against AssemblyAI's issuer (OIDC discovery at
// https://auth.assemblyai.com/.well-known/openid-configuration). Idempotent: updates
// the provider when it exists.
//
//   ASSEMBLYAI_OAUTH_CLIENT_ID=… ASSEMBLYAI_OAUTH_CLIENT_SECRET=… node scripts/setup-auth.mjs
//
// The Connected App behind that client must list this project's callback as a redirect
// URI: <SUPABASE_URL>/auth/v1/callback. Supabase then redirects back to this app's own
// /auth/callback, which must be allowed in the project's Auth URL configuration.

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { PROVIDER, SCOPES } from "../server/auth.mjs";

let dotenv = {};
try {
  dotenv = parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8"));
} catch {
  // No .env: the environment alone.
}
const env = (k) => process.env[k] || dotenv[k] || "";

const url = env("SUPABASE_URL");
const secret = env("SUPABASE_SECRET_KEY");
const clientId = env("ASSEMBLYAI_OAUTH_CLIENT_ID");
const clientSecret = env("ASSEMBLYAI_OAUTH_CLIENT_SECRET");
const issuer = env("ASSEMBLYAI_OAUTH_ISSUER") || "https://auth.assemblyai.com";
for (const [k, v] of Object.entries({
  SUPABASE_URL: url,
  SUPABASE_SECRET_KEY: secret,
  ASSEMBLYAI_OAUTH_CLIENT_ID: clientId,
  ASSEMBLYAI_OAUTH_CLIENT_SECRET: clientSecret,
})) {
  if (!v) {
    console.error(`${k} is not set`);
    process.exit(1);
  }
}

const admin = createClient(url, secret, { auth: { persistSession: false } }).auth.admin;
const provider = {
  provider_type: "oidc",
  identifier: PROVIDER,
  name: "AssemblyAI",
  client_id: clientId,
  client_secret: clientSecret,
  issuer,
  // The scopes sign-in asks for: `aai:api` for the per-user key exchange, `offline_access`
  // to renew it. A scope missing here is one Supabase never asks AssemblyAI for.
  scopes: SCOPES.split(" "),
  pkce_enabled: true,
  enabled: true,
};

const { data: list, error: listError } = await admin.customProviders.listProviders();
if (listError) throw listError;
const existing = list.providers.find((p) => p.identifier === provider.identifier);
const { provider_type: _type, identifier: _id, ...changes } = provider;
const { error } = existing
  ? await admin.customProviders.updateProvider(provider.identifier, changes)
  : await admin.customProviders.createProvider(provider);
if (error) throw error;
console.log(`${existing ? "updated" : "created"} ${provider.identifier} (issuer ${issuer})`);
console.log(
  `Register this redirect URI on the AssemblyAI Connected App: ${url.replace(/\/+$/, "")}/auth/v1/callback`,
);
