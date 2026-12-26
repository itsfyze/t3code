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

it("falls back to project workspace root when no worktree is selected (new/resumed session)", () => {
  assert.equal(
    resolveThreadWorkspaceCwd({
      worktreePath: null,
      projectWorkspaceRoot: "C:/repo",
    }),
    "C:/repo",
  );
});

it("uses delegated worktree path when present (delegated session)", () => {
  assert.equal(
    resolveThreadWorkspaceCwd({
      worktreePath: "C:/repo/.t3/worktrees/delegated-1",
      projectWorkspaceRoot: "C:/repo",
    }),
    "C:/repo/.t3/worktrees/delegated-1",
  );
});

it("keeps resumed session on its persisted worktree (not project root)", () => {
  assert.equal(
    resolveThreadWorkspaceCwd({
      worktreePath: "C:/repo/worktrees/resumed-thread",
      projectWorkspaceRoot: "C:/repo",
    }),
    "C:/repo/worktrees/resumed-thread",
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
