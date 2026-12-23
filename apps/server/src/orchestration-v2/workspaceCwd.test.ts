import { assert, it } from "@effect/vitest";

import { resolveThreadWorkspaceCwd } from "./workspaceCwd.ts";

it("prefers thread worktree over project workspace root", () => {
  assert.equal(
    resolveThreadWorkspaceCwd({
      worktreePath: "C:/repo/worktrees/feature-a",
      projectWorkspaceRoot: "C:/repo",
    }),
    "C:/repo/worktrees/feature-a",
  );
});

it("falls back to project workspace root when no worktree is selected", () => {
  assert.equal(
    resolveThreadWorkspaceCwd({
      worktreePath: null,
      projectWorkspaceRoot: "C:/repo",
    }),
    "C:/repo",
  );
});

it("returns undefined when neither path is known", () => {
  assert.equal(
    resolveThreadWorkspaceCwd({
      worktreePath: null,
      projectWorkspaceRoot: undefined,
    }),
    undefined,
  );
});
