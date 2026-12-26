import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { useGT } from "gt-react";
import { memo, useId, useRef, useState } from "react";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useNowMinute } from "../../hooks/useNowMinute";
import { isStaleUsage, windowReading, type SidebarAccount } from "../../hooks/sidebarUsage";
import { sidebarAccountsAtom } from "../../hooks/useUsageLimitsRefresh";
import { providerClients } from "../settings/providerDriverMeta";
import { Popover, PopoverTrigger } from "../ui/popover";
import { useSidebarVisibility, useSidebarMobile } from "../ui/sidebar";
import { ProviderUsageRing } from "../usage/ProviderUsageRing";
import { ProviderUsagePopover } from "../usage/ProviderUsagePopover";
import { barColor } from "../usage/UsageLimits";

export function UsageStack({
  entries,
  now,
  onNavigate,
}: {
  entries: readonly (SidebarAccount & { connected: boolean })[];
  now: number;
  onNavigate: (account: string) => void;
}) {
  const gt = useGT();
  const prefix = useId();
  const [open, setOpen] = useState<string | null>(null);
  const touch = useRef(false);
  const [showAction, setShowAction] = useState(false);
  if (!entries.length) return null;
  const rows = entries.map(
    ({ account, session, weekly, sessionLabel, weeklyLabel, connected }, index) => ({
      id: prefix + "-" + index,
      provider: providerClients.get(account.driver)?.label ?? account.displayName ?? account.driver,
      account,
      color: normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver),
      session: windowReading(session, now),
      weekly: windowReading(weekly, now),
      sessionLabel,
      weeklyLabel,
      codexReadings:
        account.driver === "codex"
          ? account.limits.windows.map((window) => ({
              id: window.id,
              reading: windowReading(window, now),
            }))
          : undefined,
      stale: isStaleUsage(account.limits.checkedAt, connected, now),
    }),
  );
  const active = rows.find((row) => row.account.key === open);
  const navigate = (account: string) => {
    setOpen(null);
    onNavigate(account);
  };
  return (
    <Popover
      open={!!active}
      triggerId={active?.id ?? null}
      onOpenChange={(next, details) => {
        if (details.reason === "trigger-press" && !touch.current) {
          // Desktop presses navigate. A press-open popover would suppress the next hover.
          details.cancel();
          return;
        }
        const row = rows.find((item) => item.id === details.trigger?.id);
        if (next && row) {
          setShowAction(details.reason === "trigger-press");
          setOpen(row.account.key);
        } else if (!next && (!row || row === active)) setOpen(null);
      }}
    >
      <div
        className="flex w-fit max-w-full max-h-[min(25dvh,calc(132px+1rem))] min-h-0 flex-col items-start gap-1 overflow-x-hidden overflow-y-auto overscroll-contain py-1 pr-2 [scrollbar-width:thin] [-webkit-app-region:no-drag]"
        role="group"
        aria-label={gt`Usage`}
      >
        {rows.map(({ id, provider, ...props }) => {
          const { account, stale } = props;
          const label = account.displayName ?? provider;
          return (
            <PopoverTrigger
              key={account.key}
              id={id}
              openOnHover
              delay={100}
              closeDelay={120}
              aria-label={stale ? gt`${{ label }}, last known usage` : label}
              render={
                <button
                  type="button"
                  className="grid size-[44px] shrink-0 cursor-pointer place-items-center rounded-full hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                />
              }
              onPointerDown={(event) => {
                touch.current = event.pointerType === "touch";
              }}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible")) {
                  setShowAction(false);
                  setOpen(account.key);
                }
              }}
              onClick={(event) => {
                if (event.detail === 0 || !touch.current) navigate(account.key);
              }}
            >
              <ProviderUsageRing {...props} />
            </PopoverTrigger>
          );
        })}
      </div>
      {active && (
        <ProviderUsagePopover
          key={active.account.key}
          {...active}
          now={now}
          onNavigate={showAction ? () => navigate(active.account.key) : undefined}
        />
      )}
    </Popover>
  );
}

function ConnectedUsageStack() {
  const entries = useAtomValue(sidebarAccountsAtom);
  const parsedNow = Date.parse(`${useNowMinute()}:00Z`);
  const [initialTime] = useState(Date.now);
  const now = Number.isFinite(parsedNow) ? parsedNow : initialTime;
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <UsageStack
      entries={entries}
      now={now}
      onNavigate={(account) => {
        if (isMobile) setOpenMobile(false);
        void navigate({
          to: "/usage",
          search: {
            ...(entries.some(
              (entry) =>
                entry.account.key === account &&
                entry.account.driver === "codex" &&
                entry.account.redeem &&
                "instanceId" in entry.account.redeem.input,
            )
              ? { account }
              : {}),
            limits: true,
          },
        });
      }}
    />
  );
}

export const SidebarUsageIndicators = memo(function SidebarUsageIndicators() {
  const [hidden] = useHiddenNavigationEntries();
  const visible = useSidebarVisibility();
  if (hidden.includes("usage") || !visible) return null;
  return <ConnectedUsageStack />;
});
