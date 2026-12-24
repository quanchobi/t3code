import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginSummary } from "@t3tools/contracts/plugins";
import { T, useGT, Var } from "gt-react";
import { RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { Fragment, useState, useSyncExternalStore } from "react";

import { pluginsPaused, resumePlugins } from "../../plugins/pause";
import { activePluginsStore } from "../../plugins/registry";
import {
  fetchServerVersion,
  pluginsInstall,
  pluginsListQuery,
  pluginsPull,
  pluginsUninstall,
  requestPluginRpc,
} from "../../plugins/rpc";
import {
  changeStoredPlugin,
  deleteStoredPlugin,
  storedPluginKey,
  storedPluginsStore,
  writeStoredPlugin,
} from "../../plugins/storage";
import { useEnvironments } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { PluginSettingsForm } from "./PluginSettingsForm";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const shortHash = (hash: string | null | undefined) => (hash ? hash.slice(0, 8) : "none");

/** Runs `work`, returning its error message, or null when it succeeded. */
const settle = (work: () => Promise<void>): Promise<string | null> =>
  work().then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

/** The only way a plugin gets to run in this window: its person turned it on. */
async function enablePlugin(environmentId: string, plugin: PluginSummary): Promise<void> {
  await writeStoredPlugin({
    key: storedPluginKey(environmentId, plugin.id),
    environmentId,
    pluginId: plugin.id,
    enabled: true,
    autoUpdate: false,
    ...(await fetchServerVersion(environmentId, plugin)),
  });
}

export function PluginsSettingsPanel() {
  const gt = useGT();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const [pickedEnvironmentId, setPickedEnvironmentId] = useState<EnvironmentId | null>(null);
  const environmentId: EnvironmentId | null =
    pickedEnvironmentId ?? localEnvironmentId ?? environments[0]?.environmentId ?? null;
  const [installSource, setInstallSource] = useState("");
  const query = useEnvironmentQuery(
    environmentId === null ? null : pluginsListQuery({ environmentId, input: {} }),
  );
  const stored = useSyncExternalStore(storedPluginsStore.subscribe, storedPluginsStore.get);
  const active = useSyncExternalStore(activePluginsStore.subscribe, activePluginsStore.get);
  const [reloadNeeded, setReloadNeeded] = useState(false);
  const paused = pluginsPaused();
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setActionError(null);
    const error = await settle(work);
    if (error === null) setReloadNeeded(true);
    else setActionError(error);
    setBusy(null);
    query.refresh();
  };

  const plugins = query.data?.plugins ?? [];
  const storedByKey = new Map(stored.map((entry) => [entry.key, entry]));
  // What this device runs and the list above has no switch for. While that still loads this waits,
  // except in a paused window, where the plugin that broke it must be within reach.
  const listKnown = query.data !== null || query.error !== null || paused;
  const orphaned = stored.filter(
    (entry) =>
      entry.environmentId !== environmentId ||
      (listKnown &&
        !plugins.some((plugin) => plugin.id === entry.pluginId && plugin.webHash !== null)),
  );

  return (
    <SettingsPageContainer>
      <SettingsSection
        title={gt`Plugins`}
        description={
          <T>
            Plugins live in <code>~/.t3/plugins/&lt;id&gt;/</code> on a server. Their server code
            runs there as soon as it is installed. Their interface code runs in this window, with
            full access to T3 Code, only once you enable it here, and only the version you enabled.
          </T>
        }
        headerAction={
          <div className="flex items-center gap-1.5">
            {environments.length > 1 ? (
              <Select
                value={environmentId ?? ""}
                onValueChange={(value) => {
                  if (typeof value === "string") setPickedEnvironmentId(value as EnvironmentId);
                }}
              >
                <SelectTrigger aria-label={gt`Environment`} className="w-44" size="sm">
                  <SelectValue>
                    {environments.find((entry) => entry.environmentId === environmentId)?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {environments.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {paused || reloadNeeded ? (
              <Button size="xs" onClick={resumePlugins}>
                <RotateCcwIcon />
                {paused ? <T>Turn plugins back on</T> : <T>Reload to apply</T>}
              </Button>
            ) : null}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Refresh plugins`}
              onClick={query.refresh}
            >
              <RefreshCwIcon />
            </Button>
          </div>
        }
      >
        {paused ? (
          <SettingsRow
            title={gt`Plugins are off in this window`}
            description={gt`Their interface code does not run here until you turn plugins back on. If one of them broke the window, turn that one off first.`}
          />
        ) : null}
        {environmentId === null ? (
          <SettingsRow title={gt`Connect to a T3 Code server to manage its plugins.`} />
        ) : query.data === null && query.error !== null ? (
          <SettingsRow title={gt`Could not list plugins`} description={query.error} />
        ) : query.data === null ? (
          <SettingsRow title={gt`Loading plugins…`} />
        ) : plugins.length === 0 ? (
          <SettingsRow
            title={gt`No plugins installed`}
            description={gt`Install one below, or add a folder with a t3-plugin.json to ~/.t3/plugins on the server, then refresh.`}
          />
        ) : (
          plugins.map((plugin) => {
            const key = storedPluginKey(environmentId, plugin.id);
            const entry = storedByKey.get(key);
            const enabled = entry?.enabled === true;
            const outdated =
              entry !== undefined && plugin.webHash !== null && entry.hash !== plugin.webHash;
            const state = active.find((candidate) => candidate.key === key);
            const details = [
              `v${plugin.version}`,
              gt`server: ${{ status: plugin.serverStatus }}`,
              plugin.webHash === null
                ? gt`no interface code`
                : gt`interface ${{ hash: shortHash(plugin.webHash) }}`,
              state?.status === "active" ? gt`running in this window` : null,
              plugin.methods.length > 0
                ? gt`methods: ${{ methods: plugin.methods.join(", ") }}`
                : null,
              plugin.tools.length > 0
                ? gt`agent tools: ${{ tools: plugin.tools.map((tool) => tool.name).join(", ") }}`
                : null,
            ].filter(Boolean);
            return (
              <Fragment key={plugin.id}>
                <SettingsRow
                  title={plugin.name}
                  description={
                    <span className="flex flex-col gap-0.5">
                      {plugin.description ? <span>{plugin.description}</span> : null}
                      <span className="text-muted-foreground/80">{details.join(" · ")}</span>
                      {plugin.error ? (
                        <span className="text-destructive">{plugin.error}</span>
                      ) : null}
                      {state?.status === "error" ? (
                        <span className="text-destructive">
                          <T>
                            In this window: <Var>{state.error}</Var>
                          </T>
                        </span>
                      ) : null}
                      {outdated ? (
                        <span className="text-warning-foreground">
                          <T>
                            The server has version <Var>{shortHash(plugin.webHash)}</Var>; you
                            enabled <Var>{shortHash(entry?.hash)}</Var>.
                          </T>
                        </span>
                      ) : null}
                    </span>
                  }
                  control={
                    <div className="flex items-center gap-2">
                      <PluginFolderActions
                        plugin={plugin}
                        disabled={busy !== null}
                        onPull={() =>
                          void run(key, async () => {
                            await requestPluginRpc(pluginsPull, environmentId, { id: plugin.id });
                          })
                        }
                        onUninstall={() =>
                          void run(key, async () => {
                            await requestPluginRpc(pluginsUninstall, environmentId, {
                              id: plugin.id,
                            });
                            if (entry) await deleteStoredPlugin(key);
                          })
                        }
                      />
                      {plugin.webHash === null ? null : (
                        <>
                          {outdated ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy !== null}
                              onClick={() =>
                                void run(key, async () => {
                                  const newer = await fetchServerVersion(environmentId, plugin);
                                  await changeStoredPlugin(key, (now) => ({ ...now, ...newer }));
                                })
                              }
                            >
                              <T>Update</T>
                            </Button>
                          ) : null}
                          {enabled && entry ? (
                            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                              <Switch
                                size="sm"
                                checked={entry.autoUpdate}
                                disabled={busy !== null}
                                onCheckedChange={(autoUpdate) =>
                                  void run(key, async () => {
                                    await changeStoredPlugin(key, (now) => ({
                                      ...now,
                                      autoUpdate,
                                    }));
                                  })
                                }
                              />
                              <T>Auto-update</T>
                            </label>
                          ) : null}
                          <Switch
                            aria-label={gt`Enable ${{ name: plugin.name }} in this window`}
                            checked={enabled}
                            disabled={busy !== null}
                            onCheckedChange={(next) =>
                              void run(key, () =>
                                next
                                  ? enablePlugin(environmentId, plugin)
                                  : deleteStoredPlugin(key),
                              )
                            }
                          />
                        </>
                      )}
                    </div>
                  }
                />
                <PluginSettingsForm
                  environmentId={environmentId}
                  plugin={plugin}
                  onSaved={query.refresh}
                />
              </Fragment>
            );
          })
        )}
        {actionError ? (
          <SettingsRow title={gt`That did not work`} description={actionError} />
        ) : null}
      </SettingsSection>

      {environmentId === null ? null : (
        <SettingsSection
          title={gt`Install a plugin`}
          description={gt`A git URL, or a folder path on the server. Its server code starts running as soon as it is installed.`}
        >
          <SettingsRow
            title={gt`Source`}
            control={
              <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const source = installSource.trim();
                  if (source === "") return;
                  void run("install", async () => {
                    await requestPluginRpc(pluginsInstall, environmentId, { source });
                    setInstallSource("");
                  });
                }}
              >
                <Input
                  aria-label={gt`Git URL or folder path`}
                  className="w-80"
                  size="sm"
                  placeholder="https://github.com/you/my-plugin.git"
                  value={installSource}
                  onChange={(event) => setInstallSource(event.currentTarget.value)}
                />
                <Button
                  size="xs"
                  type="submit"
                  disabled={busy !== null || installSource.trim() === ""}
                >
                  {busy === "install" ? gt`Installing…` : gt`Install`}
                </Button>
              </form>
            }
          />
        </SettingsSection>
      )}

      {orphaned.length > 0 ? (
        <SettingsSection
          title={gt`Enabled from elsewhere`}
          description={gt`Plugins this device runs that this server does not list: from another environment, or removed since.`}
        >
          {orphaned.map((entry) => (
            <SettingsRow
              key={entry.key}
              title={entry.name}
              description={`v${entry.version} · ${shortHash(entry.hash)} · ${entry.environmentId}`}
              control={
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={busy !== null}
                  onClick={() => void run(entry.key, () => deleteStoredPlugin(entry.key))}
                >
                  <T>Remove</T>
                </Button>
              }
            />
          ))}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

function PluginFolderActions({
  plugin,
  disabled,
  onPull,
  onUninstall,
}: {
  readonly plugin: PluginSummary;
  readonly disabled: boolean;
  readonly onPull: () => void;
  readonly onUninstall: () => void;
}) {
  const gt = useGT();
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      {plugin.git ? (
        <Button size="xs" variant="ghost" disabled={disabled} onClick={onPull}>
          <T>Pull</T>
        </Button>
      ) : null}
      <Button
        size="xs"
        variant={confirming ? "destructive-outline" : "ghost-destructive"}
        disabled={disabled}
        aria-label={gt`Uninstall ${{ name: plugin.name }}`}
        onClick={() => {
          if (!confirming) return setConfirming(true);
          setConfirming(false);
          onUninstall();
        }}
        onBlur={() => setConfirming(false)}
      >
        {confirming ? <T>Confirm uninstall</T> : <T>Uninstall</T>}
      </Button>
    </>
  );
}
