import {
  PERSISTENT_MODE_PRESETS,
  PERSISTENT_MODE_PRESET_LABELS,
  computePersistentActiveElapsedMs,
  formatPersistentElapsed,
  formatPersistentRuntimeLimit,
  isPersistentActiveClockStatus,
  DEFAULT_PERSISTENT_MODE_CONFIG,
  isPersistentTerminalStatus,
  persistentStatusLabel,
  type EnvironmentId,
  type PersistentModeCustomDuration,
  type PersistentModePreset,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { PauseIcon, PlayIcon, SquareIcon } from "lucide-react";
import { memo, useRef, useState } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { loadPersistentModeDefaults, usePersistentMode } from "./usePersistentMode";

export const PERSISTENT_MODE_WARNING_ACK_KEY = "t3code.persistentMode.warningAcknowledged.v1";

export function readPersistentModeWarningAcknowledged(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    return target?.getItem(PERSISTENT_MODE_WARNING_ACK_KEY) === "1";
  } catch {
    return false;
  }
}

export function savePersistentModeWarningAcknowledged(storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    target?.setItem(PERSISTENT_MODE_WARNING_ACK_KEY, "1");
  } catch {
    // Ignore storage failures.
  }
}

const SHORT_PRESET_LABELS: Record<PersistentModePreset, string> = {
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "2h": "2h",
  "4h": "4h",
  "8h": "8h",
  "12h": "12h",
  "24h": "24h",
  "48h": "48h",
  "72h": "72h",
  custom: "Custom",
  unlimited: "Unlimited",
};

/** Compact infinity icon inspired by the attached Codex pill reference. */
function InfinityGlyph({ active }: { readonly active: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 14"
      fill="none"
      className={cn(
        "persistent-mode-infinity shrink-0",
        active && "persistent-mode-infinity--active",
      )}
    >
      <path
        d="M6.2 11.5C3.6 11.5 1.8 9.6 1.8 7C1.8 4.4 3.6 2.5 6.2 2.5C9.2 2.5 10.9 5.5 12 7C13.1 8.5 14.8 11.5 17.8 11.5C20.4 11.5 22.2 9.6 22.2 7C22.2 4.4 20.4 2.5 17.8 2.5C14.8 2.5 13.1 5.5 12 7C10.9 8.5 9.2 11.5 6.2 11.5Z"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Compact, horizontally centered floating working timer pill rendered directly
 * above the existing T3 Code composer. Keeps the composer itself untouched.
 */
export const PersistentModePill = memo(function PersistentModePill({
  environmentId,
  threadId,
  placement = "timer",
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly placement?: "timer" | "picker";
}) {
  const gt = useGT();
  const {
    session: remoteSession,
    connected,
    nowMs,
    pending,
    error,
    defaults,
    configure,
    updateLimit,
    control,
  } = usePersistentMode({ environmentId, threadId });

  const pickerAnchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draftCustom, setDraftCustom] = useState<PersistentModeCustomDuration | null>(null);
  const [instruction, setInstruction] = useState("");
  const [editingCustom, setEditingCustom] = useState(false);
  const [warningOpen, setWarningOpen] = useState(false);
  const [warningChecked, setWarningChecked] = useState(false);
  const [warningAcknowledged, setWarningAcknowledged] = useState(() =>
    readPersistentModeWarningAcknowledged(),
  );

  const session = remoteSession ?? {
    config: { ...DEFAULT_PERSISTENT_MODE_CONFIG, ...defaults },
    status: "idle" as const,
    plan: [],
    iteration: 0,
    activeElapsedMs: 0,
    activeStartedAt: null,
    providerCompatibility: null,
    modelSelection: undefined,
    lastError: null,
    endReason: null,
  };

  if (!threadId) return null;

  const effectiveCustom: PersistentModeCustomDuration = draftCustom ??
    session.config.customDuration ??
    defaults.customDuration ?? { days: 0, hours: 1, minutes: 0 };

  const status = session.status;
  const active =
    connected && session.activeStartedAt !== null && isPersistentActiveClockStatus(status);
  const terminal = isPersistentTerminalStatus(status);
  const inPicker = placement === "picker";
  const showTimer = session.config.enabled && active;
  if (!inPicker && !showTimer) return null;
  const pickerButton = inPicker ? (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              ref={pickerAnchor}
              type="button"
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setOpen(true);
              }}
              aria-label={gt`Persistent mode`}
              aria-pressed={session.config.enabled}
              disabled={pending || !connected}
              className={cn(
                "grid size-7 shrink-0 place-items-center rounded-full border transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                session.config.enabled
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-transparent text-muted-foreground hover:bg-muted",
              )}
              onClick={() => {
                const config = remoteSession ? session.config : loadPersistentModeDefaults();
                if (!session.config.enabled && !warningAcknowledged) {
                  setWarningChecked(false);
                  setWarningOpen(true);
                  return;
                }
                void configure({
                  enabled: !session.config.enabled,
                  preset: config.preset,
                  customDuration: config.customDuration,
                });
              }}
            >
              <InfinityGlyph active={session.config.enabled} />
            </button>
          }
        />
        <TooltipPopup>
          <T>Persistent mode. Right-click for settings.</T>
        </TooltipPopup>
      </Tooltip>
      {status === "paused" && session.modelSelection ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => void control("resume")}
          aria-label={gt`Resume persistent mode`}
          className="rounded-md p-1 hover:bg-muted"
        >
          <PlayIcon className="size-4" />
        </button>
      ) : null}
    </>
  ) : null;
  const elapsedMs = computePersistentActiveElapsedMs(session, nowMs);
  const elapsedLabel = formatPersistentElapsed(elapsedMs);
  const maxRuntimeLabel =
    session.config.maxRuntimeMs === null
      ? gt`Unlimited`
      : formatPersistentRuntimeLimit(session.config.maxRuntimeMs);
  const remainingMs =
    session.config.maxRuntimeMs !== null
      ? Math.max(0, session.config.maxRuntimeMs - elapsedMs)
      : null;
  const statusText = !connected && remoteSession ? gt`Disconnected` : persistentStatusLabel(status);
  const completedCount = session.plan.filter((item) => item.status === "completed").length;
  const remainingCount = session.plan.length - completedCount;

  const applyCustomDuration = () => {
    const custom: PersistentModeCustomDuration = {
      days: Math.max(0, Math.min(365, Math.floor(Number(effectiveCustom.days) || 0))),
      hours: Math.max(0, Math.min(23, Math.floor(Number(effectiveCustom.hours) || 0))),
      minutes: Math.max(0, Math.min(59, Math.floor(Number(effectiveCustom.minutes) || 0))),
    };
    setDraftCustom(custom);
    void updateLimit("custom", custom);
  };

  const handleSelectPreset = (preset: PersistentModePreset) => {
    if (preset === "custom") {
      setEditingCustom(true);
      return;
    }
    setEditingCustom(false);
    setDraftCustom(null);
    void updateLimit(preset, null);
  };

  const handleSendInstruction = () => {
    const trimmed = instruction.trim();
    if (!trimmed) return;
    setInstruction("");
    void control("add_instruction", trimmed);
  };

  const pillButton = (
    <button
      type="button"
      data-slot="persistent-mode-pill"
      data-status={status}
      aria-label={gt`Persistent mode settings`}
      className={cn(
        "persistent-mode-pill group inline-flex h-7 items-center gap-2 rounded-full px-3 leading-none font-medium select-none",
        "transition-[transform,opacity,background-color,border-color] duration-200 ease-out",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
      )}
    >
      <InfinityGlyph active={active} />
      <span className="text-foreground">
        <T>Working</T>
      </span>
      <span className="persistent-mode-pill-elapsed tabular-nums">{elapsedLabel}</span>
    </button>
  );

  const enableAfterWarning = () => {
    if (!warningChecked) return;
    savePersistentModeWarningAcknowledged();
    setWarningAcknowledged(true);
    setWarningOpen(false);
    const config = remoteSession ? session.config : loadPersistentModeDefaults();
    void configure({
      enabled: true,
      preset: config.preset,
      customDuration: config.customDuration,
    });
  };

  return (
    <div
      data-slot={inPicker ? undefined : "persistent-mode-pill-host"}
      className={
        inPicker
          ? "shrink-0"
          : "pointer-events-none relative mx-auto mb-2.5 flex w-full justify-center"
      }
    >
      <div className={inPicker ? "flex items-center" : "pointer-events-auto"}>
        <Dialog
          open={warningOpen}
          onOpenChange={(next) => {
            setWarningOpen(next);
            if (!next) setWarningChecked(false);
          }}
        >
          <DialogPopup className="max-w-lg" showCloseButton={false}>
            <DialogHeader>
              <div className="mb-2 flex items-center gap-3">
                <div className="grid size-10 place-items-center rounded-full border border-primary/40 bg-primary/10 text-primary">
                  <InfinityGlyph active />
                </div>
                <DialogTitle>
                  <T>Enable Persistent Mode?</T>
                </DialogTitle>
              </div>
              <DialogDescription>
                <T>
                  Persistent Mode allows your agent to automatically continue working across
                  multiple inference requests until its objective is complete.
                </T>
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 px-6 pb-2 text-sm text-muted-foreground">
              <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-foreground">
                <T>
                  Persistent Mode can be significantly less efficient than normal execution. It may
                  consume large amounts of tokens, exhaust subscription usage limits quickly, and
                  incur substantial API costs.
                </T>
              </div>
              <p>
                <T>
                  The configured duration is a maximum allowance, not a required working time. A
                  task should finish as soon as it is actually complete.
                </T>
              </p>
              <label className="flex cursor-pointer items-start gap-2 text-foreground">
                <input
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={warningChecked}
                  onChange={(e) => setWarningChecked(e.target.checked)}
                />
                <span>
                  <T>
                    I understand the cost and usage risks, and I want to enable Persistent Mode.
                  </T>
                </span>
              </label>
            </div>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </DialogClose>
              <Button disabled={!warningChecked || pending} onClick={enableAfterWarning}>
                <T>Enable Persistent Mode</T>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
        <Popover open={open} onOpenChange={setOpen}>
          {inPicker ? (
            pickerButton
          ) : (
            <Tooltip>
              <TooltipTrigger render={<PopoverTrigger render={pillButton} />} />
              <TooltipPopup side="top">
                <div className="flex flex-col gap-0.5">
                  <div className="font-medium text-foreground">
                    <T>
                      Persistent mode · <Var>{statusText}</Var>
                    </T>
                  </div>
                  <div className="text-muted-foreground tabular-nums">
                    <T>
                      Active: <Var>{elapsedLabel}</Var> · Max: <Var>{maxRuntimeLabel}</Var>
                    </T>
                  </div>
                  {remainingMs !== null && !terminal ? (
                    <div className="text-muted-foreground tabular-nums">
                      <T>
                        Remaining budget: <Var>{formatPersistentElapsed(remainingMs)}</Var>
                      </T>
                    </div>
                  ) : null}
                  <div className="text-muted-foreground">
                    <T>
                      Iteration <Var>{session.iteration}</Var>
                    </T>
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground/80">
                    <T>Click to adjust runtime limit or controls</T>
                  </div>
                </div>
              </TooltipPopup>
            </Tooltip>
          )}

          <PopoverPopup
            anchor={inPicker ? pickerAnchor : undefined}
            side={inPicker ? "left" : "top"}
            align="center"
            sideOffset={8}
            width="md"
            padding="compact"
          >
            <div className="flex flex-col gap-3 px-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <InfinityGlyph active={active} />
                  <div className="flex flex-col">
                    <span className="text-sm font-medium text-foreground">
                      <T>Persistent Mode</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <T>
                        <Var>{statusText}</Var> · Iteration <Var>{session.iteration}</Var> · Active{" "}
                        <Var>{elapsedLabel}</Var>
                      </T>
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                {session.config.enabled &&
                (active || status === "rate_limited" || status === "waiting_for_approval") ? (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void control("pause")}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <PauseIcon className="size-3.5" />
                    <T>Pause</T>
                  </button>
                ) : session.config.enabled && status === "paused" && session.modelSelection ? (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void control("resume")}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1.5 font-medium text-foreground transition-colors hover:bg-primary/25"
                  >
                    <PlayIcon className="size-3.5" />
                    <T>Resume</T>
                  </button>
                ) : null}
                {session.config.enabled && !terminal && status !== "idle" ? (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void control("cancel")}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-medium text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                  >
                    <SquareIcon className="size-3" />
                    <T>Stop</T>
                  </button>
                ) : null}
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    <T>Max active runtime</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {maxRuntimeLabel}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {PERSISTENT_MODE_PRESETS.map((preset) => {
                    const selected = session.config.preset === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        disabled={pending}
                        aria-label={PERSISTENT_MODE_PRESET_LABELS[preset]}
                        onClick={() => handleSelectPreset(preset)}
                        className={cn(
                          "rounded-md border px-1.5 py-1 text-xs font-medium transition-colors",
                          selected
                            ? "border-border bg-muted text-foreground"
                            : "border-border/70 bg-muted/30 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                        )}
                      >
                        {SHORT_PRESET_LABELS[preset]}
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs leading-snug text-muted-foreground/80">
                  <T>
                    Execution stops when the objective is complete or the runtime limit is reached.
                  </T>
                </p>
              </div>

              {editingCustom || session.config.preset === "custom" ? (
                <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 p-2">
                  <div className="grid grid-cols-3 gap-2">
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-muted-foreground">
                        <T>Days</T>
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={365}
                        value={effectiveCustom.days}
                        onChange={(e) =>
                          setDraftCustom({
                            ...effectiveCustom,
                            days: Math.max(0, Math.min(365, Number(e.target.value) || 0)),
                          })
                        }
                        className="h-7 rounded border border-border bg-background px-2 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-muted-foreground">
                        <T>Hours</T>
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={effectiveCustom.hours}
                        onChange={(e) =>
                          setDraftCustom({
                            ...effectiveCustom,
                            hours: Math.max(0, Math.min(23, Number(e.target.value) || 0)),
                          })
                        }
                        className="h-7 rounded border border-border bg-background px-2 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-muted-foreground">
                        <T>Minutes</T>
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={59}
                        value={effectiveCustom.minutes}
                        onChange={(e) =>
                          setDraftCustom({
                            ...effectiveCustom,
                            minutes: Math.max(0, Math.min(59, Number(e.target.value) || 0)),
                          })
                        }
                        className="h-7 rounded border border-border bg-background px-2 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
                      />
                    </label>
                  </div>
                  <button
                    type="button"
                    disabled={
                      pending ||
                      effectiveCustom.days + effectiveCustom.hours + effectiveCustom.minutes === 0
                    }
                    onClick={applyCustomDuration}
                    className="h-7 rounded-md border border-primary/40 bg-primary/15 text-xs font-medium text-foreground transition-colors hover:bg-primary/25"
                  >
                    <T>Apply custom limit</T>
                  </button>
                </div>
              ) : null}

              {session.config.enabled && !terminal && status !== "idle" ? (
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={instruction}
                    placeholder={gt`Add instruction for the next iteration`}
                    onChange={(e) => setInstruction(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSendInstruction();
                      }
                    }}
                    className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={pending || !instruction.trim()}
                    onClick={handleSendInstruction}
                    className="h-7 rounded-md border border-border bg-muted/50 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40"
                  >
                    <T>Add</T>
                  </button>
                </div>
              ) : null}

              <div className="flex flex-col gap-1 border-t border-border/60 pt-2 text-xs text-muted-foreground">
                <div className="leading-snug">
                  <T>Engine:</T>{" "}
                  <span className="text-foreground/90">
                    {(session as unknown as { resolvedEngine?: string }).resolvedEngine ??
                      session.config.engine ??
                      "automatic"}
                  </span>
                </div>
                {session.plan.length > 0 ? (
                  <div className="tabular-nums">
                    <T>
                      Plan: <Var>{completedCount}</Var> completed · <Var>{remainingCount}</Var>{" "}
                      remaining
                    </T>
                  </div>
                ) : null}
                {session.providerCompatibility ? (
                  <div className="leading-snug">
                    <T>
                      Provider (<Var>{session.providerCompatibility.driver}</Var>):
                    </T>{" "}
                    <span className="text-foreground/90">
                      {session.providerCompatibility.level}
                    </span>
                    {" · "}
                    {session.providerCompatibility.notes}
                  </div>
                ) : null}
                {session.endReason ? (
                  <div className="leading-snug text-foreground/85">{session.endReason}</div>
                ) : null}
                {session.lastError ? (
                  <div className="leading-snug text-warning">{session.lastError}</div>
                ) : null}
                {error ? <div className="leading-snug text-destructive">{error}</div> : null}
              </div>
            </div>
          </PopoverPopup>
        </Popover>
      </div>
    </div>
  );
});
