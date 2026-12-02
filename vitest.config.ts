import { defineAgentTestConfig } from "@alexkroman1/aai/testing/vite";

// The agent plugin (`virtual:aai/agent`), `globals: true` and a pinned reporter, each
// argued for in the SDK. Specs live at the root; `.claude/` (tool worktrees, e.g. a
// security review's checkout of this repo) and `caller/` (its own project) are not ours.
//
// Coverage (`./check.sh coverage`) measures the agent (its tools, workflows and the
// modules they share) and the browser (ui/, client.tsx: the ui-*.test specs, under
// jsdom). Not measured here: server.mjs and auth.mjs (their own node:test suite and
// floor, the `server` gate), one-off scripts, and the spec helpers themselves.
export default defineAgentTestConfig({
  test: {
    exclude: ["**/node_modules/**", ".claude/**", "caller/**", ".aai/**"],
    coverage: {
      provider: "v8",
      include: ["*.ts", "client.tsx", "tools/**/*.ts", "workflows/**/*.ts", "ui/**/*.{ts,tsx}"],
      exclude: ["**/*.test.ts", "*.config.ts", "test-*.ts", "_eval-harness.ts"],
      reporter: ["text-summary", ["text", { skipFull: true }]],
      // The whole project, and then every file on its own: a well-covered file can't
      // carry an untested one past the aggregate. Every line runs in some spec; the few
      // branches that don't are defensive (alert.ts's check of an untyped stepDelegate
      // result) and are named in the per-file report.
      thresholds: {
        lines: 100,
        statements: 100,
        functions: 100,
        branches: 99,
        perFile: { lines: 100, statements: 100, functions: 100, branches: 90 },
      },
    },
  },
});
