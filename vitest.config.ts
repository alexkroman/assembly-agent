import { defineAgentTestConfig } from "@alexkroman1/aai/testing/vite";

// The agent plugin (`virtual:aai/agent`), `globals: true` and a pinned reporter, each
// argued for in the SDK. Specs live at the root; `.claude/` (tool worktrees, e.g. a
// security review's checkout of this repo), `caller/` (its own project) and `server/` (its
// own node:test suite) are not ours.
//
// Coverage (`scripts/check.sh coverage`) measures the agent (its tools, workflows and the
// modules they share) and the browser (ui/, client.tsx: their specs, under
// jsdom). Not measured here: server.mjs and auth.mjs (their own node:test suite and
// floor, the `server` gate), one-off scripts, and the spec helpers themselves.
export default defineAgentTestConfig({
  test: {
    exclude: ["**/node_modules/**", ".claude/**", "caller/**", ".aai/**", "server/**"],
    coverage: {
      include: [
        "*.ts",
        "client.tsx",
        "src/**/*.ts",
        "tools/**/*.ts",
        "workflows/**/*.ts",
        "ui/**/*.{ts,tsx}",
      ],
      exclude: ["*.config.ts"],
      reporter: ["text-summary", ["text", { skipFull: true }]],
      // The whole project, and then every file on its own: a well-covered file can't
      // carry an untested one past the aggregate.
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
