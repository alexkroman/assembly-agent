import { defineAgentTestConfig } from "@alexkroman1/aai/testing/vite";

// The agent plugin (`virtual:aai/agent`), `globals: true` and a pinned reporter, each
// argued for in the SDK. Specs live at the root; `.claude/` (tool worktrees, e.g. a
// security review's checkout of this repo) and `caller/` (its own project) are not ours.
export default defineAgentTestConfig({
  test: {
    exclude: ["**/node_modules/**", ".claude/**", "caller/**", ".aai/**"],
  },
});
