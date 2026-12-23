import { describe, expect, it } from "vitest";

import {
  PERSISTENT_MODE_WARNING_ACK_KEY,
  readPersistentModeWarningAcknowledged,
  savePersistentModeWarningAcknowledged,
} from "./PersistentModePill";

describe("persistent mode warning acknowledgement", () => {
  it("reads false when missing and true after save", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
    expect(readPersistentModeWarningAcknowledged(storage)).toBe(false);
    savePersistentModeWarningAcknowledged(storage);
    expect(readPersistentModeWarningAcknowledged(storage)).toBe(true);
    expect(data.get(PERSISTENT_MODE_WARNING_ACK_KEY)).toBe("1");
  });

  it("returns false on storage errors (no throw)", () => {
    const bad = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readPersistentModeWarningAcknowledged(bad)).toBe(false);
    expect(() => savePersistentModeWarningAcknowledged({ setItem: () => { throw new Error("blocked"); } })).not.toThrow();
  });
});
