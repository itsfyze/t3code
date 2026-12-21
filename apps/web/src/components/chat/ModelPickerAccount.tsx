import { useGT } from "gt-react";
import { Settings2Icon } from "lucide-react";

import { isStaleUsage, selectLimitWindow, windowReading } from "../../hooks/sidebarUsage";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { ProviderUsageRing } from "../usage/ProviderUsageRing";
import { barColor } from "../usage/UsageLimits";

export function ModelPickerAccount({
  entry,
  onManage,
}: {
  entry: ProviderInstanceEntry;
  onManage?: (() => void) | undefined;
}) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { auth, usageLimits } = entry.snapshot;
  const signedIn = auth.status === "authenticated";
  const limits = signedIn && !usageLimits?.needsUsageAccess ? usageLimits : undefined;
  const session = windowReading(selectLimitWindow(limits?.windows ?? [], "session"), now);
  const weekly = windowReading(selectLimitWindow(limits?.windows ?? [], "weekly"), now);
  const stale = !!limits && isStaleUsage(limits.checkedAt, entry.isAvailable, now);
  const provider = providerClients.get(entry.driverKind)?.label ?? entry.driverKind;
  const title = `${provider} · ${entry.displayName}`;
  const status = !signedIn
    ? auth.status === "unauthenticated"
      ? entry.driverKind === "groq"
        ? gt`Check API key`
        : gt`Sign-in required`
      : gt`Checking account`
    : entry.status === "error"
      ? gt`Account unavailable`
      : entry.driverKind === "groq"
        ? gt`Key verified`
        : gt`Signed in`;
  const usage = [
    session.remaining === null ? null : gt`5h ${{ value: session.remaining }}%`,
    weekly.remaining === null ? null : gt`Weekly ${{ value: weekly.remaining }}%`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      data-model-picker-account={entry.instanceId}
      className="flex shrink-0 items-center gap-2 border-b border-border/70 bg-background/30 px-2.5 py-1.5"
    >
      {usage && (
        <div className="grid size-9 shrink-0 place-content-center [&>span]:scale-80">
          <ProviderUsageRing
            account={{
              driver: entry.driverKind,
              displayName: entry.displayName,
              accentColor: entry.accentColor,
            }}
            session={session}
            weekly={weekly}
            stale={stale}
            color={entry.accentColor ?? barColor(entry.driverKind)}
          />
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div dir="auto" className="truncate text-sm font-medium">
          {title}
        </div>
        <div className="truncate text-xs tabular-nums text-muted-foreground">
          {usage && entry.status !== "error" ? (
            <>
              <span className="sr-only">{status}. </span>
              {stale ? gt`Last known: ${{ usage }} remaining` : gt`${{ usage }} remaining`}
            </>
          ) : (
            status
          )}
        </div>
      </div>
      {onManage && (
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Manage ${{ account: entry.displayName }}`}
          onClick={onManage}
        >
          <Settings2Icon />
        </Button>
      )}
    </div>
  );
}
