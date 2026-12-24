// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-console -- plugin code has a thread of its own and no Effect runtime: its deadlines are real time, and what it says goes to the server's output as it is.
import * as NodeCrypto from "node:crypto";
import * as NodeWorkerThreads from "node:worker_threads";

import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import type { PluginSettingValue } from "@t3tools/contracts/plugins";
import type { PluginToolCaller } from "@t3tools/plugin-sdk/server";

const SETUP_DEADLINE_MS = 20_000;
const CALL_DEADLINE_MS = 120_000;
/** How long an unload waits for the calls, then the disposers, then the thread, and a change of settings for its listeners. */
const PATIENCE_MS = 5_000;
const UNLOADED = "The plugin was unloaded meanwhile. Try again.";

type SettingsValues = Readonly<Record<string, PluginSettingValue>>;

/** Calls, results and events cross as JSON text: it is what a plugin may pass, and always clones. */
type ToWorker =
  | {
      readonly type: "call";
      readonly id: number;
      readonly kind: "method" | "tool";
      readonly name: string;
      readonly input: string | undefined;
      readonly caller: PluginToolCaller | undefined;
      readonly expires: number;
    }
  | { readonly type: "event"; readonly id: number; readonly event: string }
  | { readonly type: "settings"; readonly id: number; readonly values: SettingsValues }
  | { readonly type: "dispose" };

type FromWorker =
  | {
      readonly type: "ready";
      readonly methods: ReadonlyArray<string>;
      readonly tools: ReadonlyArray<{
        readonly name: string;
        readonly description: string;
        readonly inputSchema: string | undefined;
      }>;
      readonly events: ReadonlyArray<string>;
    }
  /** Its setup failed. */
  | { readonly type: "failed"; readonly error: string }
  /** It threw where nobody caught it. */
  | { readonly type: "stopped"; readonly error: string; readonly detail: string }
  | {
      readonly type: "result";
      readonly id: number;
      readonly output?: string | undefined;
      readonly error?: string | undefined;
    }
  /** Its disposers ran, after "failed", "stopped" or "dispose". */
  | { readonly type: "clean" };

// Inline source runs from bundles and single-executable builds without module files.
const workerSource = `
const { inspect } = require("node:util");
const { workerData } = require("node:worker_threads");
// A port of our own: parentPort belongs to the plugin and the packages it uses.
const { id, dir, dataDir, entry, port } = workerData;
let settings = workerData.settings;
const prefix = "[plugin:" + id + "]";
const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const methods = new Map();
const tools = new Map();
const listeners = [];
const settingsListeners = [];
const disposers = [];
let open = true;
const post = (message) => port.postMessage(message);
// Anything can be thrown, also what cannot be turned into text.
const describe = (cause, how) => {
  try {
    return String(how(cause));
  } catch {
    return "an error that cannot be shown";
  }
};
const errorText = (cause) =>
  describe(cause, () => (cause instanceof Error ? cause.message : cause));
const duringSetup = (what) => {
  if (!open) throw new Error(what + " must be called during setup.");
};
const ctx = {
  id,
  dir,
  dataDir,
  log: {
    info: (...args) => console.info(prefix, ...args),
    warn: (...args) => console.warn(prefix, ...args),
    error: (...args) => console.error(prefix, ...args),
  },
  rpc: {
    handle: (method, handler) => {
      duringSetup("ctx.rpc.handle");
      methods.set(method, handler);
    },
  },
  on: (type, listener) => {
    duringSetup("ctx.on");
    listeners.push({ type, listener });
  },
  onDispose: (dispose) => {
    disposers.push(dispose);
  },
  settings: {
    get: () => ({ ...settings }),
    onChange: (listener) => {
      settingsListeners.push(listener);
    },
  },
  tools: {
    add: (tool) => {
      duringSetup("ctx.tools.add");
      if (!TOOL_NAME.test(tool.name)) {
        throw new Error('Tool name "' + tool.name + '" must match ' + TOOL_NAME + ".");
      }
      if (typeof tool.handler !== "function") {
        throw new Error('Tool "' + tool.name + '" needs a handler function.');
      }
      tools.set(tool.name, tool);
    },
  },
};
const guarded = async (what, run) => {
  try {
    await run();
  } catch (cause) {
    console.error(prefix, what + " failed:", describe(cause, inspect));
  }
};
let cleaning;
const cleanUp = () =>
  (cleaning ??= (async () => {
    for (const dispose of disposers.toReversed()) await guarded("dispose", dispose);
    post({ type: "clean" });
  })());
const call = async ({ id: callId, kind, name, input, caller, expires }) => {
  // It waited behind code that held this thread, and its caller has given up on it.
  if (Date.now() >= expires) return;
  let result;
  try {
    const value = input === undefined ? undefined : JSON.parse(input);
    const output =
      kind === "tool" ? await tools.get(name).handler(value, caller) : await methods.get(name)(value);
    result = { output: JSON.stringify(output) };
  } catch (cause) {
    result = { error: errorText(cause) };
  }
  post({ type: "result", id: callId, ...result });
};
const deliver = async ({ id: eventId, event: text }) => {
  const event = JSON.parse(text);
  for (const { type, listener } of listeners) {
    if (cleaning !== undefined) return;
    if (type !== "*" && type !== event.type) continue;
    await guarded(event.type + " listener", () => listener(event));
  }
  post({ type: "result", id: eventId });
};
let settingsChanges = Promise.resolve();
port.on("message", (message) => {
  // Its code is over. Whoever sent what is still queued has been told so.
  if (cleaning !== undefined) return;
  switch (message.type) {
    case "call":
      void call(message);
      return;
    case "event":
      void deliver(message);
      return;
    case "settings":
      settings = message.values;
      settingsChanges = settingsChanges.then(async () => {
        for (const listener of settingsListeners) {
          if (cleaning !== undefined) return;
          await guarded("settings listener", () => listener({ ...message.values }));
        }
        post({ type: "result", id: message.id });
      });
      return;
    case "dispose":
      void cleanUp();
      return;
  }
});
let stopped = false;
process.on("uncaughtException", (error) => {
  if (stopped) return;
  stopped = true;
  post({ type: "stopped", error: errorText(error), detail: describe(error, inspect) });
  void cleanUp();
});
(async () => {
  const exported = (await import(entry)).default;
  if (typeof exported !== "function" && typeof exported?.setup !== "function") {
    throw new Error("The server module must default-export a setup function or { setup(ctx) }.");
  }
  await (typeof exported === "function" ? exported(ctx) : exported.setup(ctx));
  open = false;
  post({
    type: "ready",
    methods: [...methods.keys()],
    tools: [...tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema: JSON.stringify(inputSchema),
    })),
    events: [...new Set(listeners.map(({ type }) => type))],
  });
})().catch((cause) => {
  post({ type: "failed", error: errorText(cause) });
  void cleanUp();
});
`;

export const errorText = (cause: unknown): string => {
  try {
    return String(cause instanceof Error ? cause.message : cause);
  } catch {
    return "an error that cannot be shown";
  }
};

/** What a call to a plugin whose code stopped hears, and Settings shows. */
export const stoppedText = (why: string) => `Its server code stopped (${why}).`;

export interface PluginWorkerTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

/** A plugin's server code from one start to its end. */
export interface PluginWorker {
  /** Names this start: the plugin's code may differ in any other. */
  readonly run: string;
  readonly methods: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<PluginWorkerTool>;
  /** Milestone types the plugin listens to, `*` for all of them. */
  readonly events: ReadonlySet<string>;
  /** Why the code stopped by itself; undefined while it runs, and when it was unloaded. */
  readonly whyStopped: () => string | undefined;
  /** Resolves when the code stops by itself. Its thread may still clean up: `unload` waits for that. */
  readonly stopped: Promise<void>;
  readonly call: (
    kind: "method" | "tool",
    name: string,
    input: unknown,
    caller?: PluginToolCaller,
  ) => Promise<unknown>;
  /** Resolves once the plugin's listeners are done with the event. */
  readonly sendEvent: (event: MilestoneEvent) => Promise<unknown>;
  /** Resolves once the plugin's listeners are done with the change, or have had their time. */
  readonly sendSettings: (values: SettingsValues) => Promise<unknown>;
  /** Lets calls under way and the plugin's disposers finish. Nothing of it runs once this resolves. */
  readonly unload: () => Promise<void>;
}

interface Waiting {
  readonly resolve: (output: string | undefined) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

/** Waits until `begin` calls back, at most `ms`. */
const atMost = (ms: number, begin: (done: () => void) => void): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    begin(() => {
      clearTimeout(timer);
      resolve();
    });
  });

const inSeconds = (ms: number) => `${String(ms / 1000)}s`;

/**
 * Runs a plugin's server module on a thread of its own, so that an error it does not catch ends
 * that thread and not T3 Code with every running agent. No sandbox: it has the server's access.
 * A start that fails is reported once its thread is gone, so two runs are never side by side.
 */
export const startPluginWorker = (options: {
  readonly id: string;
  readonly dir: string;
  readonly dataDir: string;
  /** The server module, as a `file:` URL. */
  readonly entry: string;
  readonly settings: SettingsValues;
  /** Ends a start that is not over yet. */
  readonly signal: AbortSignal;
}): Promise<PluginWorker> =>
  new Promise((resolveStart, rejectStart) => {
    const { signal, ...data } = options;
    if (signal.aborted) {
      rejectStart(new Error(UNLOADED));
      return;
    }
    const { port1: port, port2 } = new NodeWorkerThreads.MessageChannel();
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: { ...data, port: port2 },
      transferList: [port2],
    });
    const post = (message: ToWorker) => port.postMessage(message);

    let phase: "starting" | "running" | "ending" = "starting";
    let ended = Promise.resolve();
    let whyStopped: string | undefined;
    let reportStop = () => {};
    // What a step of `end` or `unload` waits for.
    let onIdle = () => {};
    let onClean = () => {};
    let cleaned = false;
    /** Its disposers ran, or its thread is gone. */
    const clean = () => {
      cleaned = true;
      onClean();
    };

    const waiting = new Map<number, Waiting>();
    let lastId = 0;
    const settle = (id: number, output: string | undefined, error: string | undefined) => {
      const entry = waiting.get(id);
      if (entry === undefined) return;
      waiting.delete(id);
      clearTimeout(entry.timer);
      if (error === undefined) entry.resolve(output);
      else entry.reject(new Error(error));
      if (waiting.size === 0) onIdle();
    };
    const refuseAll = (why: string) => {
      for (const id of waiting.keys()) settle(id, undefined, why);
    };
    const request = (
      message: (id: number) => ToWorker,
      deadline?: { readonly ms: number; readonly error: string },
    ): Promise<string | undefined> =>
      new Promise((resolve, reject) => {
        if (phase !== "running") {
          reject(new Error(whyStopped === undefined ? UNLOADED : stoppedText(whyStopped)));
          return;
        }
        const id = ++lastId;
        const timer =
          deadline && setTimeout(() => settle(id, undefined, deadline.error), deadline.ms);
        waiting.set(id, { resolve, reject, timer });
        post(message(id));
      });

    const end = async (askToCleanUp: boolean): Promise<void> => {
      if (!cleaned) {
        await atMost(PATIENCE_MS, (done) => {
          onClean = done;
          if (askToCleanUp) post({ type: "dispose" });
        });
      }
      // Code that holds the thread in a blocking system call delays its end past this.
      await atMost(PATIENCE_MS, (done) => void worker.terminate().then(done, done));
      port.close();
      refuseAll(UNLOADED);
    };
    /** The code is over, and nobody asked for that. */
    const fail = (why: string, askToCleanUp = false) => {
      if (phase === "ending") {
        // An unload may still wait for calls that nothing answers any more.
        refuseAll(UNLOADED);
        return;
      }
      const wasRunning = phase === "running";
      phase = "ending";
      clearTimeout(setupTimer);
      signal.removeEventListener("abort", abort);
      ended = end(askToCleanUp);
      if (wasRunning) {
        whyStopped = why;
        reportStop();
        refuseAll(stoppedText(why));
      } else {
        void ended.then(() => rejectStart(new Error(why)));
      }
    };
    const abort = () => fail(UNLOADED, true);
    signal.addEventListener("abort", abort, { once: true });
    const setupTimer = setTimeout(
      () =>
        fail(
          `The server module's setup did not finish within ${inSeconds(SETUP_DEADLINE_MS)}.`,
          true,
        ),
      SETUP_DEADLINE_MS,
    );

    const becomeReady = (message: Extract<FromWorker, { readonly type: "ready" }>) => {
      phase = "running";
      clearTimeout(setupTimer);
      signal.removeEventListener("abort", abort);
      resolveStart({
        run: NodeCrypto.randomUUID(),
        methods: message.methods,
        tools: message.tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          ...(inputSchema === undefined ? {} : { inputSchema: JSON.parse(inputSchema) as unknown }),
        })),
        events: new Set(message.events),
        whyStopped: () => whyStopped,
        stopped: new Promise((resolve) => {
          reportStop = resolve;
        }),
        call: async (kind, name, input, caller) => {
          const text = JSON.stringify(input);
          const expires = Date.now() + CALL_DEADLINE_MS;
          const output = await request(
            (id) => ({ type: "call", id, kind, name, input: text, caller, expires }),
            {
              ms: CALL_DEADLINE_MS,
              error: `${options.id}.${name} did not finish within ${inSeconds(CALL_DEADLINE_MS)}.`,
            },
          );
          return output === undefined ? undefined : (JSON.parse(output) as unknown);
        },
        sendEvent: (event) => {
          const text = JSON.stringify(event);
          return request((id) => ({ type: "event", id, event: text }));
        },
        sendSettings: (values) =>
          request((id) => ({ type: "settings", id, values }), {
            ms: PATIENCE_MS,
            error: `${options.id}'s settings listeners did not finish within ${inSeconds(PATIENCE_MS)}.`,
          }),
        unload: () => {
          if (phase === "running") {
            phase = "ending";
            ended = (async () => {
              if (waiting.size > 0) {
                await atMost(PATIENCE_MS, (done) => {
                  onIdle = done;
                });
              }
              await end(true);
            })();
          }
          return ended;
        },
      });
    };

    const loud = (detail: string) =>
      console.error(`[plugin:${options.id}] stopped by an error it did not catch: ${detail}`);
    port.on("message", (message: FromWorker) => {
      switch (message.type) {
        case "ready":
          if (phase === "starting") becomeReady(message);
          return;
        case "failed":
          fail(message.error);
          return;
        case "stopped":
          loud(message.detail);
          fail(message.error);
          return;
        case "result":
          settle(message.id, message.output, message.error);
          return;
        case "clean":
          clean();
          return;
      }
    });
    // The thread itself died, such as for lack of memory.
    worker.on("error", (error) => {
      loud(errorText(error));
      fail(errorText(error));
    });
    worker.on("exit", (code) => {
      fail(`It exited with code ${String(code)}.`);
      clean();
    });
    // Like the server's other threads, a plugin never keeps the process alive by itself.
    port.unref();
    worker.unref();
  });
