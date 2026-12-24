import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as PluginHost from "./PluginHost.ts";

const MANIFEST = {
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  apiVersion: 1,
  server: "server.mjs",
  web: "web.js",
  settings: {
    greeting: { type: "string", title: "Greeting", default: "hi" },
    mode: { type: "string", title: "Mode", enum: ["a", "b"], default: "a" },
  },
};

const SERVER = `
export default {
  setup(ctx) {
    let settled;
    const nextSettled = new Promise((resolve) => (settled = resolve));
    ctx.on("thread.run_settled", (event) => settled(event.threadId));
    ctx.rpc.handle("greet", (input) => ctx.settings.get().greeting + " " + input.name);
    ctx.rpc.handle("nextSettled", () => nextSettled);
    ctx.tools.add({ name: "double", description: "Doubles n.", handler: (input) => input.n * 2 });
  },
};
`;

const withPlugins = <A, E>(
  files: Readonly<Record<string, string>>,
  body: (
    write: (file: string, contents: string) => Effect.Effect<void>,
  ) => Effect.Effect<
    A,
    E,
    | PluginHost.PluginHost
    | MilestoneHub.MilestoneHub
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-plugins-" });
    const write = (file: string, contents: string) =>
      Effect.gen(function* () {
        const target = path.join(baseDir, "plugins", file);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, contents);
      }).pipe(Effect.orDie);
    for (const [file, contents] of Object.entries(files)) yield* write(file, contents);
    return yield* body(write).pipe(
      Effect.provide(
        PluginHost.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const demo = {
  "demo/t3-plugin.json": JSON.stringify(MANIFEST),
  "demo/server.mjs": SERVER,
  "demo/web.js": "T3.definePlugin({ activate() {} });",
};

/** Lets a minute pass once every start is over, so that a plugin which is down waits for its next. */
const passMinute = Effect.gen(function* () {
  const host = yield* PluginHost.PluginHost;
  yield* host.list;
  // It reads files again, which leaves the plugins time to begin waiting.
  yield* host.list;
  yield* TestClock.adjust("1 minute");
});

const runSettled = (id: string): MilestoneEvent => ({
  id: MilestoneId.make(id),
  type: "thread.run_settled",
  occurredAt: "2026-12-11T00:00:00.000Z",
  projectId: ProjectId.make("project:a"),
  threadId: ThreadId.make("thread:a"),
  parentThreadId: null,
  actor: { type: "agent" },
  isSubagentChild: false,
  runId: RunId.make("run:a"),
  outcome: "completed",
});

it.effect("runs a plugin's server methods, tools, settings and milestone hooks", () =>
  withPlugins(demo, () =>
    Effect.gen(function* () {
      const host = yield* PluginHost.PluginHost;
      const { plugins } = yield* host.list;
      const plugin = plugins.find((entry) => entry.id === "demo");
      assert.strictEqual(plugin?.serverStatus, "running");
      assert.strictEqual(plugin?.error, undefined);
      assert.deepStrictEqual(plugin?.settings, { greeting: "hi", mode: "a" });
      assert.deepStrictEqual(plugin?.tools, [{ name: "double", description: "Doubles n." }]);
      assert.isString(plugin?.webHash);

      const greeted = yield* host.call({ id: "demo", method: "greet", input: { name: "Ada" } });
      assert.strictEqual(greeted.output, "hi Ada");

      const updated = yield* host.updateSettings({ id: "demo", values: { greeting: "hello" } });
      assert.strictEqual(updated.plugin.settings.greeting, "hello");
      const again = yield* host.call({ id: "demo", method: "greet", input: { name: "Ada" } });
      assert.strictEqual(again.output, "hello Ada");
      const refused = yield* Effect.flip(
        host.updateSettings({ id: "demo", values: { mode: "c" } }),
      );
      assert.include(refused.message, "one of a, b");
      // So long that the second save would overtake the first one's file.
      const long = "hey".repeat(5_000_000);
      yield* Effect.forEach(
        [{ greeting: long }, { mode: "b" }],
        (values) => host.updateSettings({ id: "demo", values }),
        { concurrency: "unbounded" },
      );
      const both = (yield* host.list).plugins.find((entry) => entry.id === "demo");
      assert.strictEqual(both?.settings.mode, "b");
      assert.isTrue(both?.settings.greeting === long);

      const double = yield* host.findTool("demo", "double");
      assert.strictEqual(yield* double.call({ n: 21 }), 42);

      const waiting = yield* Effect.forkChild(host.call({ id: "demo", method: "nextSettled" }));
      const hub = yield* MilestoneHub.MilestoneHub;
      yield* hub.publish(runSettled("settled-1"));
      assert.strictEqual((yield* Fiber.join(waiting)).output, "thread:a");
    }),
  ),
);

it.effect("a slow listener holds up its next milestone, not calls and settings", () =>
  withPlugins(
    {
      "slow/t3-plugin.json": JSON.stringify({ ...MANIFEST, id: "slow", web: undefined }),
      "slow/server.mjs": `
export default async (ctx) => {
  const heard = [];
  let next = Promise.withResolvers();
  let finish;
  ctx.on("*", (event) => {
    heard.push(event.id);
    next.resolve();
    return new Promise((resolve) => (finish = resolve));
  });
  ctx.rpc.handle("heard", () => next.promise.then(() => heard));
  ctx.rpc.handle("finish", () => {
    next = Promise.withResolvers();
    finish();
  });
  let greeting;
  ctx.settings.onChange(async (values) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    greeting = values.greeting;
  });
  ctx.rpc.handle("greeting", () => greeting);
  await new Promise((resolve) => setTimeout(resolve, 100));
};`,
    },
    () =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const hub = yield* MilestoneHub.MilestoneHub;
        const call = (method: string) =>
          host.call({ id: "slow", method }).pipe(Effect.map(({ output }) => output));
        // The plugin is still starting; it hears of all this.
        yield* hub.publish(runSettled("first"));
        yield* hub.publish(runSettled("second"));
        yield* host.updateSettings({ id: "slow", values: { greeting: "hey" } });
        assert.strictEqual(yield* call("greeting"), "hey");
        assert.deepStrictEqual(yield* call("heard"), ["first"]);
        yield* host.updateSettings({ id: "slow", values: { greeting: "hello" } });
        assert.strictEqual(yield* call("greeting"), "hello");
        yield* call("finish");
        assert.deepStrictEqual(yield* call("heard"), ["first", "second"]);
        yield* call("finish");
      }),
  ),
);

it.effect("reports a broken plugin without stopping the others, and reloads edited ones", () =>
  withPlugins(
    {
      ...demo,
      "broken/t3-plugin.json": JSON.stringify({ ...MANIFEST, id: "not-broken" }),
    },
    (write) =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const first = (yield* host.list).plugins;
        assert.include(first.find((entry) => entry.id === "broken")?.error, "must match");
        assert.strictEqual(first.find((entry) => entry.id === "demo")?.serverStatus, "running");

        yield* write(
          "demo/server.mjs",
          `export default (ctx) => { ctx.rpc.handle("version", () => 2); };`,
        );
        const reloaded = (yield* host.list).plugins.find((entry) => entry.id === "demo");
        assert.deepStrictEqual(reloaded?.methods, ["version"]);
        assert.strictEqual((yield* host.call({ id: "demo", method: "version" })).output, 2);
      }),
  ),
);

/** A plugin with server code alone, which can write lines into a file: `log("…")`. */
const logging = (id: string, setup: string) => ({
  [`${id}/t3-plugin.json`]: JSON.stringify({ ...MANIFEST, id, web: undefined }),
  [`${id}/server.mjs`]: `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
export default (ctx) => {
  const logged = existsSync(ctx.dataDir + "/log");
  const log = (line) => appendFileSync(ctx.dataDir + "/log", line + " ");
  ${setup}
};`,
});

/** The lines a plugin logged, in one text. */
const readLog = (id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    return (yield* fs.readFileString(path.join(stateDir, "plugin-data", id, "log"))).trim();
  });

it.effect("an error a plugin does not catch stops that plugin alone, and it starts again", () =>
  withPlugins(
    {
      ...demo,
      ...logging(
        "stray",
        `log("start");
  ctx.onDispose(() => log("dispose"));
  ctx.rpc.handle("ping", () => "pong");
  // Nobody listens to the child process, so Node throws that it could not start.
  ctx.rpc.handle("spawn", () => new Promise(() => spawn("t3code-no-such-program")));
  // Thrown, this cannot even be turned into text.
  ctx.rpc.handle("odd", () => new Promise(() => setTimeout(() => { throw { toString: 1 }; })));`,
      ),
    },
    () =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const status = host.list.pipe(
          Effect.map(({ plugins }) => plugins.find((entry) => entry.id === "stray")),
        );
        for (const [method, why] of [
          ["spawn", "ENOENT"],
          ["odd", "cannot be shown"],
        ] as const) {
          const slip = yield* Effect.flip(host.call({ id: "stray", method }));
          assert.include(slip.message, why);
          assert.strictEqual((yield* status)?.serverStatus, "error");
          const greeted = yield* host.call({ id: "demo", method: "greet", input: { name: "Ada" } });
          assert.strictEqual(greeted.output, "hi Ada");
          const down = yield* Effect.flip(host.call({ id: "stray", method: "ping" }));
          assert.include(down.message, why);

          yield* passMinute;
          assert.strictEqual((yield* host.call({ id: "stray", method: "ping" })).output, "pong");
          const again = yield* status;
          assert.strictEqual(again?.serverStatus, "running");
          assert.include(again?.error, why);
        }
        assert.strictEqual(yield* readLog("stray"), "start dispose start dispose start");
      }),
  ),
);

it.effect("a call still queued when the code stops does not run", () =>
  withPlugins(
    logging(
      "busy",
      `log("start");
  ctx.onDispose(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    log("disposed");
  });
  ctx.rpc.handle("late", () => log("late"));
  ctx.rpc.handle("fail", () => {
    // Blocks the thread, so that the next call queues up behind this one.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    process.nextTick(() => { throw new Error("a slip"); });
  });`,
    ),
    () =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        yield* host.list;
        const refused = yield* Effect.forEach(
          ["fail", "late"],
          (method) => Effect.flip(host.call({ id: "busy", method })),
          { concurrency: "unbounded" },
        );
        for (const { message } of refused) assert.include(message, "a slip");
        // Which waits until nothing of it runs any more.
        yield* host.uninstall("busy");
        assert.strictEqual(yield* readLog("busy"), "start disposed");
      }),
  ),
);

it.effect.each([
  ["throws", `throw new Error("a slip")`],
  ["exits", `process.exit(1)`],
] as const)("an unload does not wait for code that %s meanwhile", ([, ending]) => {
  const plugin = (setup: string) =>
    logging(
      "brief",
      `const { readFileSync } = process.getBuiltinModule("node:fs");
  ${setup}`,
    );
  return withPlugins(
    plugin(`let begin;
  const begun = new Promise((resolve) => (begin = resolve));
  ctx.rpc.handle("begun", () => begun);
  ctx.rpc.handle("work", () => new Promise(() => {
    log(Date.now());
    begin();
    setTimeout(() => { ${ending}; }, 100);
  }));`),
    (write) =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const work = yield* Effect.forkChild(
          Effect.flip(host.call({ id: "brief", method: "work" })),
        );
        yield* host.call({ id: "brief", method: "begun" });
        // It would wait five seconds for the call, and five more for the disposers.
        const next = plugin(`const waited = Date.now() - Number(readFileSync(ctx.dataDir + "/log"));
  ctx.rpc.handle("waited", () => (waited < 4_000 ? "a moment" : "too long"));`);
        for (const [file, contents] of Object.entries(next)) yield* write(file, contents);
        assert.strictEqual(
          (yield* host.call({ id: "brief", method: "waited" })).output,
          "a moment",
        );
        assert.include((yield* Fiber.join(work)).message, "unloaded");
      }),
  );
});

it.effect("a plugin that fails to start cleans up and is tried again", () =>
  withPlugins(
    logging(
      "early",
      `log("start");
  ctx.onDispose(() => log("dispose"));
  if (!logged) throw new Error("not yet");
  ctx.rpc.handle("ping", () => "pong");`,
    ),
    () =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const { plugins } = yield* host.list;
        assert.include(plugins[0]?.error, "not yet");
        yield* passMinute;
        assert.strictEqual((yield* host.call({ id: "early", method: "ping" })).output, "pong");
        assert.strictEqual(yield* readLog("early"), "start dispose start");
      }),
  ),
);

it.effect(
  "a start that hangs holds up nothing else, and ends at an edit or when T3 Code stops",
  () =>
    Effect.gen(function* () {
      const said = yield* Queue.unbounded<string>();
      // It reaches the plugins' threads as well.
      const channel = yield* Effect.acquireRelease(
        Effect.sync(() => new BroadcastChannel("t3code-plugin-host-test")),
        (opened) => Effect.sync(() => opened.close()),
      );
      channel.onmessage = (event) => void Queue.offerUnsafe(said, String(event.data));
      const plugin = (setup: string) =>
        logging(
          "hang",
          `const channel = new BroadcastChannel("t3code-plugin-host-test");
  const began = Date.now();
  channel.postMessage("start");
  // A start left alone would last until its deadline of 20 seconds.
  ctx.onDispose(() => channel.postMessage(Date.now() - began < 10_000 ? "dispose" : "late"));
  ${setup}`,
        );
      const hanging = plugin(`log("x");
  if (!logged) throw new Error("not yet");
  return new Promise(() => {});`);
      yield* withPlugins({ ...demo, ...hanging }, (write) =>
        Effect.gen(function* () {
          const host = yield* PluginHost.PluginHost;
          const greet = host.call({ id: "demo", method: "greet", input: { name: "Ada" } });
          const edit = (files: Readonly<Record<string, string>>) =>
            Effect.forEach(Object.entries(files), ([file, contents]) => write(file, contents));
          assert.deepStrictEqual(yield* Queue.takeN(said, 2), ["start", "dispose"]);
          yield* passMinute;
          assert.strictEqual(yield* Queue.take(said), "start");
          yield* edit(plugin(`ctx.rpc.handle("ping", () => "pong");`));
          assert.strictEqual((yield* host.call({ id: "hang", method: "ping" })).output, "pong");
          assert.deepStrictEqual(yield* Queue.takeN(said, 2), ["dispose", "start"]);

          yield* edit(hanging);
          assert.strictEqual((yield* greet).output, "hi Ada");
          assert.deepStrictEqual(yield* Queue.takeN(said, 2), ["dispose", "start"]);
        }),
      );
      assert.strictEqual(yield* Queue.take(said), "dispose");
    }).pipe(Effect.scoped),
);

it.effect("requests that wait for a start hear from the code that replaces it", () => {
  const plugin = (setup: string) => ({
    "slow/t3-plugin.json": JSON.stringify({ ...MANIFEST, id: "slow", web: undefined }),
    "slow/server.mjs": `export default (ctx) => { ${setup} };`,
  });
  return withPlugins({ ...demo, ...plugin("return new Promise(() => {});") }, (write) =>
    Effect.gen(function* () {
      const host = yield* PluginHost.PluginHost;
      const ping = host.call({ id: "slow", method: "ping" });
      const waiting = yield* Effect.forkChild(
        Effect.all(
          [host.list, host.updateSettings({ id: "slow", values: { greeting: "hello" } }), ping],
          { concurrency: "unbounded" },
        ),
      );
      // Requests take turns, so by the end of these the ones above wait for the start.
      for (let turn = 0; turn < 3; turn += 1) yield* host.getWebBundle("demo");
      const next = plugin(`ctx.rpc.handle("ping", () => ctx.settings.get().greeting);`);
      for (const [file, contents] of Object.entries(next)) yield* write(file, contents);
      yield* ping;
      const [{ plugins }, saved, answer] = yield* Fiber.join(waiting);
      for (const slow of [plugins.find(({ id }) => id === "slow"), saved.plugin]) {
        assert.strictEqual(slow?.serverStatus, "running");
        assert.strictEqual(slow?.error, undefined);
        assert.strictEqual(slow?.settings.greeting, "hello");
      }
      assert.strictEqual(answer.output, "hello");
    }),
  );
});

it.effect("an edit reloads that plugin alone, once its calls under way are done", () => {
  const working = (version: number) =>
    logging(
      "work",
      `log("start${String(version)}");
  ctx.onDispose(() => log("dispose${String(version)}"));
  let begin;
  const begun = new Promise((resolve) => (begin = resolve));
  ctx.rpc.handle("begun", () => begun);
  ctx.rpc.handle("work", async () => {
    begin();
    await new Promise((resolve) => setTimeout(resolve, 40));
    log("worked${String(version)}");
    return ${String(version)};
  });`,
    );
  return withPlugins({ ...demo, ...working(1) }, (write) =>
    Effect.gen(function* () {
      const host = yield* PluginHost.PluginHost;
      const other = yield* host.findTool("demo", "double");
      const work = yield* Effect.forkChild(host.call({ id: "work", method: "work" }));
      yield* host.call({ id: "work", method: "begun" });
      for (const [file, contents] of Object.entries(working(2))) yield* write(file, contents);
      yield* host.list;
      assert.strictEqual((yield* Fiber.join(work)).output, 1);
      assert.strictEqual(yield* readLog("work"), "start1 worked1 dispose1 start2");
      assert.strictEqual((yield* host.findTool("demo", "double")).run, other.run);
    }),
  );
});

it.effect("installs a plugin from a folder, refuses a second copy, and uninstalls it", () =>
  withPlugins({}, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-plugin-source-" });
      yield* fs.writeFileString(
        path.join(source, "t3-plugin.json"),
        JSON.stringify({ id: "copied", name: "Copied", version: "1.0.0", apiVersion: 1 }),
      );
      const host = yield* PluginHost.PluginHost;

      const installed = yield* host.install(source);
      assert.strictEqual(installed.plugin.id, "copied");
      assert.strictEqual(installed.plugin.serverStatus, "none");

      const again = yield* Effect.flip(host.install(source));
      assert.include(again.message, "already installed");

      yield* host.uninstall("copied");
      assert.isFalse((yield* host.list).plugins.some((plugin) => plugin.id === "copied"));
    }),
  ),
);

it.effect("a tool call passes the caller to the tool handler", () =>
  withPlugins(
    {
      "who/t3-plugin.json": JSON.stringify({ ...MANIFEST, id: "who", web: undefined }),
      "who/server.mjs": `export default { setup(ctx) {
        ctx.tools.add({ name: "whoami", description: "Echoes the caller.", handler: (_input, caller) => caller });
      } };`,
    },
    () =>
      Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const whoami = yield* host.findTool("who", "whoami");
        const caller = { threadId: "t1", environmentId: "e1" };
        assert.deepStrictEqual(yield* whoami.call({}, caller), caller);
        assert.deepStrictEqual(yield* whoami.call({}), { threadId: null, environmentId: null });
      }),
  ),
);
