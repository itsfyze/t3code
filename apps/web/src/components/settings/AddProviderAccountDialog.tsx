import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  createProviderAccount,
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { UsageAccessReads } from "../usage/UsageAccessReads";
import { accountNameTaken } from "./AddProviderInstanceDialog.logic";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";
import { getProviderSummary } from "./providerStatus";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

export function AddProviderAccountDialog({
  environmentId,
  environmentLabel,
  driver,
  driverLabel,
  onBack,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly driver: Parameters<typeof createProviderAccount>[0];
  readonly driverLabel: string;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly onCreated: (id: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const instances = useEnvironmentSettings(environmentId).providerInstances;
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [name, setName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [color, setColor] = useState("");
  const [allowUsage, setAllowUsage] = useState(false);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState(false);
  const [created, setCreated] = useState<ProviderInstanceId | null>(null);
  const label = name.trim();
  const isGroq = driver === "groq";
  const duplicate = !!label && accountNameTaken(instances, driver, label, driverLabel);
  const disabled = !canManage || pending || !label || duplicate || (isGroq && !apiKey.trim());

  const add = async () => {
    if (
      saving.current ||
      disabled ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope)
    )
      return;
    saving.current = true;
    setPending(true);
    setError(false);
    try {
      const { instanceId, config } = createProviderAccount(driver, label, randomUUID());
      const accentColor = normalizeProviderAccentColor(color);
      const result = await persist({
        operation: "create",
        instanceId,
        instance: {
          ...config,
          ...(accentColor ? { accentColor } : {}),
          ...(isGroq
            ? { config: { enabled: true, apiKey: apiKey.trim() } }
            : { usageAccess: allowUsage ? ("allowed" as const) : ("denied" as const) }),
        },
      });
      if (result._tag === "Failure") {
        setError(true);
        return;
      }
      setCreated(instanceId);
      onCreated(instanceId);
    } catch {
      // A rejected settings mutation can contain the submitted configuration.
      setError(true);
    } finally {
      setApiKey("");
      saving.current = false;
      setPending(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={
            created
              ? gt`${{ provider: driverLabel }} · ${{ account: label }}`
              : isGroq
                ? gt`Add Groq profile`
                : gt`Add ${{ provider: driverLabel }} account`
          }
          description={
            isGroq
              ? gt`The key is stored separately on ${{ environment: environmentLabel }}. This profile lists models available to that key.`
              : gt`This account has its own sign-in on ${{ environment: environmentLabel }}. Choose the intended account in your browser.`
          }
        />
        {created ? (
          isGroq ? (
            <GroqProfileStatus
              environmentId={environmentId}
              instanceId={created}
              onClose={onClose}
            />
          ) : (
            <ProviderWizardAuthenticationStep
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={created}
              onFinish={onClose}
            />
          )
        ) : (
          <>
            <WizardPanel>
              <form
                id="add-provider-account"
                onSubmit={(event) => {
                  event.preventDefault();
                  void add();
                }}
              >
                <SettingsGroup variant="plain">
                  <SettingsRow
                    title={
                      <label htmlFor="account-name">
                        <T>Account name</T>
                      </label>
                    }
                    description={gt`Choose a name you’ll recognize in the composer.`}
                    status={
                      duplicate ? (
                        <span role="alert" className="text-destructive">
                          <T>Choose a different name for this account.</T>
                        </span>
                      ) : undefined
                    }
                    control={
                      <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-64">
                        <ProviderAccentColorPicker
                          layout="inline"
                          displayName={label || driverLabel}
                          value={color || undefined}
                          onCommit={setColor}
                        />
                        <Input
                          id="account-name"
                          size="sm"
                          dir="auto"
                          value={name}
                          maxLength={64}
                          autoComplete="off"
                          disabled={pending}
                          aria-invalid={duplicate}
                          placeholder={gt`e.g. Work`}
                          onChange={(event) => setName(event.target.value)}
                        />
                      </div>
                    }
                  />
                  {isGroq ? (
                    <SettingsRow
                      title={
                        <label htmlFor="groq-key">
                          <T>API key</T>
                        </label>
                      }
                      control={
                        <Input
                          id="groq-key"
                          type="password"
                          size="sm"
                          autoComplete="off"
                          spellCheck={false}
                          disabled={pending}
                          className="w-full @min-[32rem]/settings-row:w-64"
                          value={apiKey}
                          onChange={(event) => setApiKey(event.target.value)}
                        />
                      }
                    />
                  ) : (
                    <SettingsRow
                      title={gt`Usage access`}
                      description={<UsageAccessReads driver={ProviderDriverKind.make(driver)} />}
                      control={
                        <Switch
                          checked={allowUsage}
                          disabled={pending}
                          aria-label={gt`Usage access`}
                          onCheckedChange={setAllowUsage}
                        />
                      }
                    />
                  )}
                </SettingsGroup>
                {error ? (
                  <p role="alert" className="pt-2 text-xs text-destructive">
                    <T>Could not save the account. Check your connection and try again.</T>
                  </p>
                ) : null}
              </form>
            </WizardPanel>
            <WizardFooter>
              <Button size="sm" variant="outline" disabled={pending} onClick={onBack}>
                <T>Back</T>
              </Button>
              <Button size="sm" form="add-provider-account" type="submit" disabled={disabled}>
                {pending
                  ? gt`Adding account…`
                  : isGroq
                    ? gt`Save and check key`
                    : gt`Continue to sign-in`}
              </Button>
            </WizardFooter>
          </>
        )}
      </WizardPopup>
    </Dialog>
  );
}

function GroqProfileStatus({
  environmentId,
  instanceId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const provider = providers?.find((item) => item.instanceId === instanceId);
  const summary = getProviderSummary(provider, useMessages());
  const ready = provider?.auth.status === "authenticated" && provider.status === "ready";
  return (
    <>
      <WizardPanel>
        <SettingsRow
          title={<span role="status">{summary.headline}</span>}
          description={
            ready ? gt`Choose this profile and a model in the composer.` : summary.detail
          }
        />
      </WizardPanel>
      <WizardFooter>
        <Button size="sm" onClick={onClose}>
          <T>Done</T>
        </Button>
      </WizardFooter>
    </>
  );
}
