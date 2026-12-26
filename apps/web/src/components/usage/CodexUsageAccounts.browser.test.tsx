import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
const now = Date.parse("2026-12-21T12:00:00Z");
const checkedAt = "2026-12-21T12:00:00Z";
function account(name: string, kind: "session" | "monthly", usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    checkedAt,
    displayName: name,
    auth: { status: "authenticated", workspaceId: name },
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: kind,
          kind,
          label: kind === "session" ? "Session" : "Monthly",
          usedPercent,
          resetsAt: "2026-12-21T14:00:00Z",
        },
      ],
    },
  };
}
it("renders separate named Codex accounts with independent windows", async () => {
  const presentations = new Map([
    [
      EnvironmentId.make("local"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [account("Personal", "session", 14), account("Work", "monthly", 55)],
        },
      },
    ],
  ]);
  await using screen = await render(
    <div className="mx-auto max-w-xl p-6">
      <UsageLimitsPooled presentations={presentations} now={now} />
    </div>,
  );
  await expect.element(screen.getByRole("heading", { name: "Personal" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Work" })).toBeVisible();
  await expect.element(screen.getByText("Session", { exact: true }).first()).toBeVisible();
  await expect.element(screen.getByText("Monthly", { exact: true }).first()).toBeVisible();
  await expect.element(screen.getByText(/86%/).first()).toBeVisible();
  await expect.element(screen.getByText(/45%/).first()).toBeVisible();
  const id = EnvironmentId.make("local");
  const original = presentations.get(id)!;
  const renamed = new Map([
    [
      id,
      {
        ...original,
        serverConfig: {
          providers: original.serverConfig.providers.map((provider) =>
            provider.displayName === "Work" ? { ...provider, displayName: "Studio" } : provider,
          ),
        },
      },
    ],
  ]);
  await screen.rerender(<UsageLimitsPooled presentations={renamed} now={now} />);
  await expect.element(screen.getByRole("heading", { name: "Studio" })).toBeVisible();
  await expect.element(screen.getByText(/45%/).first()).toBeVisible();
});
