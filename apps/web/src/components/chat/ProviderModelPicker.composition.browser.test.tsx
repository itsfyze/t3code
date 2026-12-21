import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

const work = ProviderInstanceId.make("codex-account-fec0def0-1111-4000-8111-111111111111");
const personal = ProviderInstanceId.make("codex-account-fec0def0-2222-4000-8222-222222222222");

function Accounts({
  onManage,
  locked = false,
  expired = false,
}: {
  onManage: (id: ProviderInstanceId) => void;
  locked?: boolean;
  expired?: boolean;
}) {
  const [active, setActive] = useState(personal);
  const model = { slug: "test-model", name: "Same model", isCustom: false, capabilities: null };
  const entries = deriveProviderInstanceEntries(
    [work, personal].map((id) => ({
      instanceId: id,
      driver: ProviderDriverKind.make("codex"),
      displayName: id === work ? "Work" : "Personal",
      enabled: true,
      installed: true,
      version: null,
      status: expired && id === work ? "error" : "ready",
      auth: {
        status: expired && id === work ? "unauthenticated" : "authenticated",
        email: "hidden@example.invalid",
      },
      setup: { canAuthenticate: true, canInstall: false },
      checkedAt: "2026-12-01T09:00:00Z",
      usageLimits: {
        checkedAt: "2026-12-01T09:00:00Z",
        windows: [
          {
            id: "primary",
            label: "Session",
            kind: "session",
            usedPercent: id === work ? 10 : 20,
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            label: "Weekly",
            kind: "weekly",
            usedPercent: id === work ? 40 : 60,
            windowDurationMins: 10080,
          },
        ],
      },
      models: [model],
      slashCommands: [],
      skills: [],
    })),
  );
  return (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={active}
      model={model.slug}
      lockedProvider={locked ? ProviderDriverKind.make("codex") : null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, [model]]))}
      onInstanceModelChange={setActive}
      onOpenProviderSetup={onManage}
      isComposerOwned
    />
  );
}

it("switches equal models by account, displays its own limits, and opens that profile's settings", async () => {
  const manage = vi.fn();
  await using _screen = await render(<Accounts onManage={manage} />);
  await page.getByRole("button", { name: /Personal · Same model/ }).click();
  const selected = () => document.querySelector("[data-model-picker-account]")!;
  expect(selected().textContent).toContain("5h 80% · Weekly 40%");
  await page.getByRole("button", { name: "Work", exact: true }).click();
  expect(selected().textContent).toContain("5h 90% · Weekly 60%");
  expect(selected().querySelectorAll('svg[viewBox="0 0 44 44"] g')).toHaveLength(2);
  expect(document.body.textContent).not.toContain("hidden@example.invalid");
  await page.getByRole("option", { name: /Same model/ }).click();
  await page.getByRole("button", { name: /Work · Same model/ }).click();
  await page.getByRole("button", { name: "Manage Work" }).click();
  expect(manage).toHaveBeenCalledWith(work);
});

it("does not switch a locked thread through a sibling's tab or search result", async () => {
  await using _screen = await render(<Accounts onManage={vi.fn()} locked />);
  await page.getByRole("button", { name: /Personal · Same model/ }).click();
  await expect.element(page.getByRole("button", { name: /Work is unavailable/ })).toBeDisabled();
  await page.getByPlaceholder("Search models...").fill("Same");
  await expect.element(page.getByRole("option", { name: /Same model.*Personal/ })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /Same model.*Work/ }))
    .not.toBeInTheDocument();
});

it("offers setup rather than a stale model for an expired account", async () => {
  const manage = vi.fn();
  await using _screen = await render(<Accounts onManage={manage} expired />);
  await page.getByRole("button", { name: /Personal · Same model/ }).click();
  await page.getByRole("button", { name: /Work: Unavailable/ }).click();
  await expect.element(page.getByText("Sign-in required")).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Same model/ })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Open provider setup" }).click();
  expect(manage).toHaveBeenCalledWith(work);
});

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Choose model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});
