import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";
import { EnvironmentSyncSettingsPanel } from "../components/settings/EnvironmentSyncSettingsPanel";

function SettingsConnectionsRoute() {
  return (
    <>
      <ConnectionsSettings view="environments" />
      <EnvironmentSyncSettingsPanel />
    </>
  );
}

export const Route = createFileRoute("/_chat/settings/connections")({
  component: SettingsConnectionsRoute,
});
