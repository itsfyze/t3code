import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { PERSISTENT_MODE_PRESETS, type PersistentModePreset } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { loadPersistentModeDefaults, savePersistentModeDefaults } from "../chat/usePersistentMode";

export function PersistentModeDefaultsSettings() {
  const gt = useGT();
  const label = (preset: PersistentModePreset) =>
    preset === "custom" ? gt`Custom` : preset === "unlimited" ? gt`Unlimited` : preset;
  const [defaults, setDefaults] = useState(loadPersistentModeDefaults);
  const custom = defaults.customDuration ?? { days: 0, hours: 1, minutes: 0 };
  const update = (preset: PersistentModePreset, duration = custom) => {
    const next = { ...defaults, preset, customDuration: preset === "custom" ? duration : null };
    setDefaults(next);
    if (preset !== "custom" || duration.days + duration.hours + duration.minutes > 0)
      savePersistentModeDefaults(next);
  };
  return (
    <div className="space-y-3 px-4 py-3 text-sm">
      <p className="text-xs text-muted-foreground">
        <T>
          Persistent Mode can use many tokens and incur substantial API or subscription usage. The
          runtime limit is a maximum allowance, not a target.
        </T>
      </p>
      <label className="flex items-center justify-between gap-3">
        <T>Default maximum runtime</T>
        <Select
          value={defaults.preset}
          onValueChange={(value) => {
            if (value !== null) update(value);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto min-w-28"
            aria-label={gt`Default maximum runtime`}
          >
            <SelectValue>{label(defaults.preset)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {PERSISTENT_MODE_PRESETS.map((preset) => (
              <SelectItem key={preset} value={preset}>
                {label(preset)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
      {defaults.preset === "custom" ? (
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { key: "days", max: 365, label: gt`Days` },
              { key: "hours", max: 23, label: gt`Hours` },
              { key: "minutes", max: 59, label: gt`Minutes` },
            ] as const
          ).map(({ key, max, label }) => (
            <label className="grid gap-1" key={key}>
              {label}
              <input
                className="min-w-0 rounded-md border border-border bg-background px-2 py-1"
                type="number"
                min={0}
                max={max}
                value={custom[key]}
                onChange={(event) =>
                  update("custom", {
                    ...custom,
                    [key]: Math.min(max, Math.max(0, Math.trunc(Number(event.target.value) || 0))),
                  })
                }
              />
            </label>
          ))}
        </div>
      ) : null}
      {defaults.preset === "custom" && custom.days + custom.hours + custom.minutes === 0 ? (
        <p className="text-destructive">
          <T>Enter at least one minute to save a custom runtime.</T>
        </p>
      ) : null}
    </div>
  );
}
