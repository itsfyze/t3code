/**
 * Resolve the working directory for thread execution/reporting.
 * Prefer the thread's explicit worktree path (intentional isolation) over project root.
 */
export function resolveThreadWorkspaceCwd(input: {
  readonly worktreePath: string | null | undefined;
  readonly projectWorkspaceRoot: string | null | undefined;
}): string | undefined {
  return input.worktreePath ?? input.projectWorkspaceRoot ?? undefined;
}
