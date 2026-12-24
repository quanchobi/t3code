// oxlint-disable effecttsgo/node-builtin-import -- the folder scan and installs need plain stat, readdir and git.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import {
  PLUGIN_MANIFEST_FILE,
  PLUGIN_WEB_BUNDLE_MAX_BYTES,
  PluginError,
  PluginManifest,
  type PluginsCallInput,
  type PluginsCallResult,
  type PluginsGetWebBundleResult,
  type PluginSettingField,
  type PluginSettingValue,
  type PluginsListResult,
  type PluginsPluginResult,
  type PluginSummary,
  type PluginsUpdateSettingsInput,
  type PluginsUpdateSettingsResult,
} from "@t3tools/contracts/plugins";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { PluginToolCaller } from "@t3tools/plugin-sdk/server";

import * as ServerConfig from "../config.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { errorText, type PluginWorker, startPluginWorker, stoppedText } from "./PluginWorker.ts";

const decodeManifest = Schema.decodeUnknownExit(Schema.fromJsonString(PluginManifest));
const pluginsOverride = Config.String("T3CODE_PLUGINS").pipe(Config.option);

// The scan that notices edits walks every file, so keep a plugin folder small.
const MAX_SCANNED_FILES = 5_000;
/** Server code that stopped, or did not start, is started again after this long. */
const RESTART_AFTER_MS = 60_000;

type SettingsValues = Record<string, PluginSettingValue>;

export interface PluginToolSummary {
  readonly plugin: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

/** A plugin's tool, bound to the code the plugin had when the tool was looked up. */
export interface PluginTool {
  /** Names that code, so an approval can count for it alone. */
  readonly run: string;
  /** Fails when the plugin was reloaded since. `caller` is the thread whose agent calls. */
  readonly call: (input: unknown, caller?: PluginToolCaller) => Effect.Effect<unknown, PluginError>;
}

/** A plugin's server code over its restarts. */
interface PluginServer {
  /** Its last start, which may have stopped since; null when that failed. */
  worker: PluginWorker | null;
  /** Why its last start failed, or why it had to be started again. */
  note: string | undefined;
  /** Settles when its last start is over. */
  starting: Promise<void>;
}

interface LoadedPlugin {
  /** Also the name of its folder. */
  readonly id: string;
  /** Its files as they were when it was loaded. */
  readonly fingerprint: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  /** What is wrong with its interface code. */
  readonly problems: ReadonlyArray<string>;
  readonly settingsSchema: Readonly<Record<string, PluginSettingField>>;
  readonly web: { readonly hash: string; readonly code: string } | null;
  readonly server: PluginServer | null;
  /** Settles when the first start of its server code is over; until then its state is not known. */
  started: Promise<void>;
  /** Values the person set, without defaults. */
  stored: SettingsValues;
  readonly isGit: boolean;
  /** Nothing of the plugin runs once this is done. */
  readonly unload: Effect.Effect<void>;
}

export class PluginHost extends Context.Service<
  PluginHost,
  {
    readonly list: Effect.Effect<PluginsListResult>;
    readonly getWebBundle: (id: string) => Effect.Effect<PluginsGetWebBundleResult, PluginError>;
    readonly call: (input: PluginsCallInput) => Effect.Effect<PluginsCallResult, PluginError>;
    readonly updateSettings: (
      input: PluginsUpdateSettingsInput,
    ) => Effect.Effect<PluginsUpdateSettingsResult, PluginError>;
    readonly listTools: Effect.Effect<ReadonlyArray<PluginToolSummary>>;
    /** Clones a git repository or copies a folder into the plugins folder and loads it. */
    readonly install: (source: string) => Effect.Effect<PluginsPluginResult, PluginError>;
    /** Removes the plugin's folder. Its settings and data folder stay. */
    readonly uninstall: (id: string) => Effect.Effect<void, PluginError>;
    /** `git pull --ff-only` in a plugin installed from git. */
    readonly pull: (id: string) => Effect.Effect<PluginsPluginResult, PluginError>;
    readonly findTool: (plugin: string, name: string) => Effect.Effect<PluginTool, PluginError>;
  }
>()("t3/plugins/PluginHost") {}

const fitsField = (field: PluginSettingField, value: unknown): value is PluginSettingValue =>
  typeof value === field.type &&
  (field.enum === undefined || field.enum.includes(value as string)) &&
  (typeof value !== "number" || Number.isFinite(value));

/** Defaults, overlaid with the stored values that still fit the form. */
const resolveSettings = (
  schema: Readonly<Record<string, PluginSettingField>>,
  stored: SettingsValues,
): SettingsValues => {
  const values: SettingsValues = {};
  for (const [key, field] of Object.entries(schema)) {
    const value = stored[key];
    if (fitsField(field, value)) values[key] = value;
    else if (field.default !== undefined) values[key] = field.default;
  }
  return values;
};

const readSettingsFile = async (path: string): Promise<SettingsValues> => {
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as SettingsValues)
      : {};
  } catch {
    return {};
  }
};

const writeSettingsFile = async (path: string, values: SettingsValues): Promise<void> => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(values, null, 2)}\n`);
  await NodeFSP.rename(temporary, path);
};

const GIT_SOURCE = /^(?:https:\/\/|ssh:\/\/|git@[\w.-]+:)[^\s]+$/;
const GIT_DEADLINE_MS = 120_000;

const git = (args: ReadonlyArray<string>, cwd?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: GIT_DEADLINE_MS,
        // Never wait on a credential prompt nobody can answer.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) =>
        error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout),
    );
  });

/** Fetches `source` into a new folder under `root` and returns the folder and the plugin's id. */
const fetchPlugin = async (root: string, source: string): Promise<string> => {
  await NodeFSP.mkdir(root, { recursive: true });
  const staging = NodePath.join(root, `.install-${NodeCrypto.randomUUID()}`);
  try {
    if (GIT_SOURCE.test(source)) {
      await git(["clone", "--depth", "1", "--", source, staging]);
    } else if (NodePath.isAbsolute(source)) {
      await NodeFSP.cp(source, staging, {
        recursive: true,
        filter: (path) => !path.split(NodePath.sep).includes("node_modules"),
      });
    } else {
      throw new Error("Give a git URL (https, ssh or git@host:path) or an absolute folder path.");
    }
    const manifest = decodeManifest(
      await NodeFSP.readFile(NodePath.join(staging, PLUGIN_MANIFEST_FILE), "utf8").catch(() => {
        throw new Error(`It has no ${PLUGIN_MANIFEST_FILE} at its top level.`);
      }),
    );
    if (Exit.isFailure(manifest)) {
      throw new Error(`Its ${PLUGIN_MANIFEST_FILE} is invalid: ${errorText(manifest.cause)}`);
    }
    const target = NodePath.join(root, manifest.value.id);
    const taken = await NodeFSP.stat(target).then(
      () => true,
      () => false,
    );
    if (taken) throw new Error(`A plugin named "${manifest.value.id}" is already installed.`);
    await NodeFSP.rename(staging, target);
    return manifest.value.id;
  } catch (error) {
    await NodeFSP.rm(staging, { recursive: true, force: true });
    throw error;
  }
};

const NO_CALLER: PluginToolCaller = { threadId: null, environmentId: null };

const failWith = (pluginId: string) => (cause: unknown) =>
  new PluginError({ pluginId, message: errorText(cause) });

const callWorker = (
  pluginId: string,
  worker: PluginWorker,
  ...call: Parameters<PluginWorker["call"]>
) => Effect.tryPromise({ try: () => worker.call(...call), catch: failWith(pluginId) });

const notStarted = (note?: string): PluginServer => ({
  worker: null,
  note,
  starting: Promise.resolve(),
});

/** The server code while it runs. */
const runningWorker = (server: PluginServer | null): PluginWorker | undefined =>
  server?.worker?.whyStopped() === undefined ? (server?.worker ?? undefined) : undefined;

/** What there is to say about the server code: why it is down, or that it was. */
const noteOf = (server: PluginServer | null): string | undefined => {
  const stopped = server?.worker?.whyStopped();
  return stopped === undefined
    ? server?.note
    : `${stoppedText(stopped)} T3 Code starts it again in a minute.`;
};

/** Resolves a manifest path, refusing one that leaves the plugin folder. */
const inside = (dir: string, relative: string): string | undefined => {
  const resolved = NodePath.resolve(dir, relative);
  return resolved.startsWith(dir + NodePath.sep) ? resolved : undefined;
};

/** Size and mtime of every file of a plugin, so an edit reloads it on the next read. */
const fingerprint = async (root: string): Promise<string> => {
  const parts: Array<string> = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6 || parts.length > MAX_SCANNED_FILES) return;
    let entries: Array<import("node:fs").Dirent>;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path, depth + 1);
      } else if (entry.isFile()) {
        const stat = await NodeFSP.stat(path).catch(() => undefined);
        if (stat) parts.push(`${path}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  await walk(root, 0);
  return NodeCrypto.createHash("sha256").update(parts.join("\n")).digest("hex");
};

/** The plugin folders under `root` with their fingerprints. */
const scanPlugins = async (root: string): Promise<ReadonlyMap<string, string>> => {
  const entries = await NodeFSP.readdir(root, { withFileTypes: true }).catch(() => []);
  const folders = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name);
  return new Map(
    await Promise.all(
      folders.map(
        async (folder) => [folder, await fingerprint(NodePath.join(root, folder))] as const,
      ),
    ),
  );
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const hub = yield* MilestoneHub.MilestoneHub;
  const root = Option.getOrElse(yield* pluginsOverride, () =>
    NodePath.join(config.baseDir, "plugins"),
  );
  const dataRoot = NodePath.join(config.stateDir, "plugin-data");
  // Apart from the data folder, so a plugin's own files never hold the person's choices.
  const settingsRoot = NodePath.join(config.stateDir, "plugin-settings");
  const settingsPath = (id: string) => NodePath.join(settingsRoot, `${id}.json`);
  const reloading = Semaphore.makeUnsafe(1);
  const hostScope = yield* Effect.scope;

  let loaded: ReadonlyArray<LoadedPlugin> = [];
  /** Plugins to load anew even if the scan sees no change in them. */
  const outdated = new Set<string>();

  const unloadAll = (plugins: ReadonlyArray<LoadedPlugin>) =>
    Effect.forEach(plugins, (plugin) => plugin.unload, { concurrency: "unbounded", discard: true });
  /** T3 Code is stopping: a request that still waits its turn loads nothing. */
  let closed = false;
  yield* Effect.addFinalizer(() =>
    reloading.withPermits(1)(
      Effect.suspend(() => {
        closed = true;
        return unloadAll(loaded);
      }),
    ),
  );

  /** Reads a plugin and begins to start its server code; `started` says when that is over. */
  const loadOne = Effect.fn("PluginHost.loadOne")(function* (folder: string, scanned: string) {
    const dir = NodePath.join(root, folder);
    const failed = (error: string): LoadedPlugin => ({
      id: folder,
      fingerprint: scanned,
      name: folder,
      version: "?",
      problems: [],
      settingsSchema: {},
      web: null,
      server: notStarted(error),
      started: Promise.resolve(),
      stored: {},
      isGit: false,
      unload: Effect.void,
    });

    const raw = yield* Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(dir, PLUGIN_MANIFEST_FILE), "utf8").then(
        (text) => ({ ok: true as const, text }),
        (cause: unknown) => ({ ok: false as const, cause }),
      ),
    );
    if (!raw.ok) return failed(`Cannot read ${PLUGIN_MANIFEST_FILE}: ${errorText(raw.cause)}`);
    const decoded = decodeManifest(raw.text);
    if (Exit.isFailure(decoded)) {
      return failed(`${PLUGIN_MANIFEST_FILE} is invalid: ${errorText(decoded.cause)}`);
    }
    const manifest = decoded.value;
    if (manifest.id !== folder) {
      return failed(`The manifest id "${manifest.id}" must match its folder name "${folder}".`);
    }

    const problems: Array<string> = [];

    let web: LoadedPlugin["web"] = null;
    if (manifest.web !== undefined) {
      const webPath = inside(dir, manifest.web);
      const code =
        webPath === undefined
          ? undefined
          : yield* Effect.promise(() => NodeFSP.readFile(webPath, "utf8").catch(() => undefined));
      if (webPath === undefined) problems.push("The web path leaves the plugin folder.");
      else if (code === undefined) problems.push(`Cannot read the web bundle ${manifest.web}.`);
      else if (Buffer.byteLength(code) > PLUGIN_WEB_BUNDLE_MAX_BYTES) {
        problems.push(`The web bundle is larger than ${PLUGIN_WEB_BUNDLE_MAX_BYTES} bytes.`);
      } else {
        web = { hash: NodeCrypto.createHash("sha256").update(code).digest("hex"), code };
      }
    }

    const scope = yield* Scope.make();
    const signal = yield* Effect.abortSignal.pipe(Scope.provide(scope));
    const entry = manifest.server === undefined ? undefined : inside(dir, manifest.server);
    const server =
      manifest.server === undefined
        ? null
        : notStarted(entry === undefined ? "The server path leaves the plugin folder." : undefined);
    const plugin: LoadedPlugin = {
      id: manifest.id,
      fingerprint: scanned,
      name: manifest.name,
      version: manifest.version,
      ...(manifest.description === undefined ? {} : { description: manifest.description }),
      problems,
      settingsSchema: manifest.settings ?? {},
      web,
      server,
      started: Promise.resolve(),
      stored: yield* Effect.promise(() => readSettingsFile(settingsPath(manifest.id))),
      isGit: yield* Effect.promise(() =>
        NodeFSP.stat(NodePath.join(dir, ".git")).then(
          () => true,
          () => false,
        ),
      ),
      unload: Scope.close(scope, Exit.void).pipe(
        Effect.andThen(
          Effect.promise(async () => {
            // Soon over, as the scope aborted its signal.
            await server?.starting;
            await server?.worker?.unload();
          }),
        ),
      ),
    };
    if (server === null || entry === undefined) return plugin;

    const dataDir = NodePath.join(dataRoot, manifest.id);
    const settings = () => resolveSettings(plugin.settingsSchema, plugin.stored);
    /** `stopped` says why the code stopped that this starts again. */
    const start = (stopped?: string) => {
      const { stored } = plugin;
      const options = {
        id: manifest.id,
        dir,
        dataDir,
        entry: NodeURL.pathToFileURL(entry).href,
        settings: settings(),
        signal,
      };
      server.starting = NodeFSP.mkdir(dataDir, { recursive: true })
        .then(() => startPluginWorker(options))
        .then(
          async (worker) => {
            server.worker = worker;
            server.note = stopped && `${stoppedText(stopped)} T3 Code started it again.`;
            // Changed while it started: calls wait until it knows.
            if (plugin.stored !== stored) {
              await worker.sendSettings(settings()).catch(() => undefined);
            }
          },
          (cause: unknown) => {
            server.worker = null;
            server.note = `Its server code did not start (${errorText(cause)}). T3 Code tries again in a minute.`;
          },
        );
    };

    /** Passes a milestone on. The next one waits until the plugin is done with it. */
    const passOn = async (event: MilestoneEvent) => {
      await server.starting;
      const worker = runningWorker(server);
      if (worker?.events.has("*") || worker?.events.has(event.type)) {
        // Code that stops or is unloaded meanwhile takes no more of them.
        await worker.sendEvent(event).catch(() => undefined);
      }
    };
    // Before the start, so that the plugin misses nothing that happens meanwhile.
    const milestones = yield* hub.subscribe().pipe(Scope.provide(scope));
    start();
    plugin.started = server.starting;
    yield* Stream.runForEach(milestones, (event) => Effect.promise(() => passOn(event))).pipe(
      Effect.forkIn(scope),
    );
    yield* Effect.gen(function* () {
      let stopped: string | undefined;
      for (;;) {
        yield* Effect.promise(() => server.starting);
        const { worker } = server;
        if (worker !== null) {
          yield* Effect.promise(() => worker.stopped);
          stopped = worker.whyStopped();
          // Until its thread is gone.
          yield* Effect.promise(() => worker.unload());
        }
        yield* Effect.sleep(RESTART_AFTER_MS);
        start(stopped);
      }
    }).pipe(Effect.forkIn(scope));
    return plugin;
  });

  const summaryOf = (plugin: LoadedPlugin): PluginSummary => {
    const { id, name, version, description, settingsSchema, server } = plugin;
    const worker = runningWorker(server);
    const note = noteOf(server);
    const error = [...plugin.problems, ...(note === undefined ? [] : [note])].join(" ");
    return {
      id,
      name,
      version,
      ...(description === undefined ? {} : { description }),
      webHash: plugin.web?.hash ?? null,
      serverStatus: server === null ? "none" : worker === undefined ? "error" : "running",
      ...(error === "" ? {} : { error }),
      methods: worker?.methods ?? [],
      tools:
        worker?.tools.map((tool) => ({ name: tool.name, description: tool.description })) ?? [],
      settingsSchema,
      settings: resolveSettings(settingsSchema, plugin.stored),
      ...(plugin.isGit ? { git: true } : {}),
    };
  };

  /** Looks at `loaded` once a reload under way is over: it ends starts before it replaces them. */
  const afterReload = <A>(look: () => A) => reloading.withPermits(1)(Effect.sync(look));
  const logLoaded = Effect.fnUntraced(function* (plugin: LoadedPlugin) {
    yield* Effect.promise(() => plugin.started);
    // Else it was edited or removed meanwhile.
    if (!(yield* afterReload(() => loaded.includes(plugin)))) return;
    const { id, serverStatus, error } = summaryOf(plugin);
    if (error) yield* Effect.logWarning(`Plugin ${id}: ${error}`);
    else yield* Effect.logInfo(`Plugin ${id} loaded (server: ${serverStatus}).`);
  });

  /** Loads the plugins whose files changed since they were loaded, and unloads removed ones. */
  const refresh = reloading.withPermits(1)(
    // A reload runs in the request that noticed the change. A client that leaves midway must not
    // cut it off: the plugins it had started would run on with nothing left to unload them.
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (closed) return;
        const scanned = yield* Effect.promise(() => scanPlugins(root));
        const kept = loaded.filter(
          (plugin) => scanned.get(plugin.id) === plugin.fingerprint && !outdated.has(plugin.id),
        );
        outdated.clear();
        const changed = [...scanned].filter(([folder]) => !kept.some(({ id }) => id === folder));
        if (changed.length === 0 && kept.length === loaded.length) return;
        yield* unloadAll(loaded.filter((plugin) => !kept.includes(plugin)));
        const fresh = yield* Effect.forEach(changed, ([folder, found]) => loadOne(folder, found), {
          concurrency: "unbounded",
        });
        loaded = [...kept, ...fresh].toSorted((a, b) => a.id.localeCompare(b.id));
        yield* Effect.forEach(fresh, (plugin) => logLoaded(plugin).pipe(Effect.forkIn(hostScope)));
      }),
    ),
  );

  /** The plugin as it was last loaded. */
  const lookUp = (id: string) =>
    Effect.suspend(() => {
      const plugin = loaded.find((candidate) => candidate.id === id);
      return plugin === undefined
        ? Effect.fail(new PluginError({ pluginId: id, message: `No plugin named "${id}".` }))
        : Effect.succeed(plugin);
    });
  const find = (id: string) => refresh.pipe(Effect.andThen(lookUp(id)));

  /** Every plugin, once there is something to say about its server code. */
  const all = Effect.gen(function* () {
    yield* refresh;
    for (;;) {
      const plugins = loaded;
      yield* Effect.forEach(plugins, ({ started }) => Effect.promise(() => started), {
        concurrency: "unbounded",
      });
      // Else some were edited or removed meanwhile.
      if (yield* afterReload(() => plugins === loaded)) return plugins;
    }
  });
  /** The plugin once `wait` is over, and if it was edited meanwhile, the one that replaced it. */
  const waitFor = Effect.fnUntraced(function* (
    id: string,
    wait: (plugin: LoadedPlugin) => Promise<void> | undefined,
  ) {
    for (;;) {
      const plugin = yield* lookUp(id);
      yield* Effect.promise(async () => wait(plugin));
      if (yield* afterReload(() => loaded.includes(plugin))) return plugin;
    }
  });
  const resultFor = (id: string) =>
    waitFor(id, ({ started }) => started).pipe(
      Effect.map((plugin): PluginsPluginResult => ({ plugin: summaryOf(plugin) })),
    );

  /** Changes a plugin's folder, then loads what is there, also if the client leaves midway. */
  const changeFolder = (id: string, change: () => Promise<unknown>) =>
    Effect.tryPromise({ try: change, catch: failWith(id) }).pipe(
      Effect.andThen(Effect.sync(() => outdated.add(id))),
      Effect.andThen(refresh),
      Effect.uninterruptible,
    );

  /** The code to call, once a start under way is over. Fails with why it is down. */
  const workerOf = Effect.fnUntraced(function* (id: string, missing: string) {
    yield* refresh;
    const { server } = yield* waitFor(id, (plugin) => plugin.server?.starting);
    const worker = runningWorker(server);
    if (worker === undefined) {
      return yield* new PluginError({ pluginId: id, message: noteOf(server) ?? missing });
    }
    return worker;
  });

  // At startup, so that server hooks run without waiting for a client to look.
  yield* refresh;

  return {
    list: all.pipe(Effect.map((plugins) => ({ plugins: plugins.map(summaryOf) }))),
    getWebBundle: (id) =>
      find(id).pipe(
        Effect.flatMap((plugin) =>
          plugin.web === null
            ? Effect.fail(new PluginError({ pluginId: id, message: "It has no web bundle." }))
            : Effect.succeed({ id, ...plugin.web }),
        ),
      ),
    call: (input) => {
      const missing = `It has no server method "${input.method}".`;
      return workerOf(input.id, missing).pipe(
        Effect.flatMap((worker) =>
          worker.methods.includes(input.method)
            ? callWorker(input.id, worker, "method", input.method, input.input)
            : Effect.fail(new PluginError({ pluginId: input.id, message: missing })),
        ),
        Effect.map((output) => (output === undefined ? {} : { output })),
      );
    },
    updateSettings: (input) => {
      const change = lookUp(input.id).pipe(
        Effect.flatMap((plugin) => {
          const schema = plugin.settingsSchema;
          const next: SettingsValues = { ...plugin.stored };
          for (const [key, value] of Object.entries(input.values)) {
            const field = schema[key];
            if (field === undefined) {
              return Effect.fail(
                new PluginError({ pluginId: input.id, message: `It has no setting "${key}".` }),
              );
            }
            if (value === null) {
              delete next[key];
            } else if (fitsField(field, value)) {
              next[key] = value;
            } else {
              return Effect.fail(
                new PluginError({
                  pluginId: input.id,
                  message: `"${key}" must be a ${field.type}${field.enum ? ` (one of ${field.enum.join(", ")})` : ""}.`,
                }),
              );
            }
          }
          return Effect.tryPromise({
            try: () => writeSettingsFile(settingsPath(input.id), next),
            catch: (cause) => new PluginError({ pluginId: input.id, message: errorText(cause) }),
          }).pipe(
            Effect.map(() => {
              plugin.stored = next;
              const applied = runningWorker(plugin.server)
                ?.sendSettings(resolveSettings(schema, next))
                .catch(() => undefined);
              return { applied };
            }),
          );
        }),
      );
      return refresh.pipe(
        // One change at a time, and none while plugins load: they read the file this writes. A
        // client that leaves midway does not cut it off between the file and the plugin.
        Effect.andThen(reloading.withPermits(1)(Effect.uninterruptible(change))),
        // So that what the caller does next finds the plugin with its new settings.
        Effect.flatMap(({ applied }) => Effect.promise(async () => applied)),
        Effect.andThen(resultFor(input.id)),
      );
    },
    install: (source) =>
      Effect.tryPromise({
        try: () => fetchPlugin(root, source),
        catch: failWith(source),
      }).pipe(
        Effect.tap(refresh),
        // Else a plugin whose client left while it was fetched would lie there without running.
        Effect.uninterruptible,
        Effect.flatMap(resultFor),
      ),
    uninstall: (id) =>
      find(id).pipe(
        Effect.andThen(
          changeFolder(id, () =>
            NodeFSP.rm(NodePath.join(root, id), { recursive: true, force: true }),
          ),
        ),
      ),
    pull: (id) =>
      find(id).pipe(
        Effect.flatMap((plugin) =>
          plugin.isGit
            ? changeFolder(id, () => git(["pull", "--ff-only"], NodePath.join(root, id)))
            : Effect.fail(
                new PluginError({ pluginId: id, message: "It was not installed from git." }),
              ),
        ),
        Effect.andThen(resultFor(id)),
      ),
    listTools: all.pipe(
      Effect.map((plugins) =>
        plugins.flatMap((plugin) =>
          (runningWorker(plugin.server)?.tools ?? []).map((tool) => ({
            plugin: plugin.id,
            ...tool,
          })),
        ),
      ),
    ),
    findTool: (id, name) => {
      const missing = `It has no tool "${name}". List them with t3_plugin_tools_list.`;
      return workerOf(id, missing).pipe(
        Effect.flatMap((worker) =>
          worker.tools.some((tool) => tool.name === name)
            ? Effect.succeed<PluginTool>({
                run: worker.run,
                call: (input, caller = NO_CALLER) =>
                  callWorker(id, worker, "tool", name, input, caller),
              })
            : Effect.fail(new PluginError({ pluginId: id, message: missing })),
        ),
      );
    },
  } satisfies PluginHost["Service"];
});

/**
 * Plugins in the `plugins` folder of the T3 home, or wherever `T3CODE_PLUGINS` points. A plugin
 * that fails to load is reported in `plugins.list` and never stops the server.
 */
export const layer = Layer.effect(PluginHost, make);
