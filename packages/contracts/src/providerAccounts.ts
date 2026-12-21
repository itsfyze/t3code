import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "./providerInstance.ts";

type AccountDriver = "codex" | "claudeAgent" | "groq";

const ACCOUNT_ID =
  /^(codex|claudeAgent|groq)-account-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export const isProviderAccount = (instanceId: string): boolean => ACCOUNT_ID.test(instanceId);

// Paths are interpreted on the host, independent of the client, and never derived from a label.
export function providerAccountHome(instanceId: string): string {
  if (!isProviderAccount(instanceId)) throw new RangeError("Invalid account ID.");
  return `~/.t3/accounts/${instanceId}`;
}

export function createProviderAccount(
  driver: AccountDriver,
  displayName: string,
  uuid: string,
): { instanceId: ProviderInstanceId; config: ProviderInstanceConfig } {
  const instanceId = ProviderInstanceId.make(`${driver}-account-${uuid}`);
  if (!isProviderAccount(instanceId)) throw new RangeError("Invalid account ID.");
  return {
    instanceId,
    config: {
      driver: ProviderDriverKind.make(driver),
      displayName: displayName.trim(),
      enabled: true,
      config: {
        enabled: true,
        ...(driver === "groq" ? {} : { homePath: providerAccountHome(instanceId) }),
        ...(driver === "codex" ? { setupMode: "existing" } : {}),
      },
    },
  };
}
