import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";

import * as ServerConfig from "../../../config.ts";
import * as MilestoneHub from "../../../milestones/MilestoneHub.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginHost from "../../../plugins/PluginHost.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PluginsHandlers from "./handlers.ts";
import { PluginsToolkit } from "./tools.ts";

const THREAD_ID = ThreadId.make("thread:plugins");
const PROVIDER = ProviderInstanceId.make("codex");
const PRODUCTION = { to: "production" };

/** Writes the plugin, whose tool answers how often this code of it ran. */
const writePlugin = (version: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const folder = path.join(baseDir, "plugins", "deploy");
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(
      path.join(folder, "t3-plugin.json"),
      `{ "id": "deploy", "name": "Deploy", "version": "1.0.0", "apiVersion": 1, "server": "server.mjs" }`,
    );
    yield* fs.writeFileString(
      path.join(folder, "server.mjs"),
      `let runs = 0;
export default (ctx) => {
  ctx.tools.add({
    name: "ship",
    description: "Ships.",
    handler: () => ({ version: ${String(version)}, runs: ++runs }),
  });
};`,
    );
  });

const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-plugin-tools-" });
    return ServerConfig.layerTest(process.cwd(), baseDir);
  }),
);

/** The real host with that one plugin. */
const layerPlugins = Layer.unwrap(
  writePlugin(1).pipe(Effect.as(PluginHost.layer.pipe(Layer.provide(MilestoneHub.layer)))),
).pipe(Layer.provideMerge(layerConfig), Layer.provideMerge(NodeServices.layer));

/** The plugin tools as an agent's thread in `runtimeMode` gets them. */
const layerFor = (runtimeMode: RuntimeMode) =>
  McpToolAccess.HandlersLayer.layer(PluginsHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerPlugins,
        McpProviderSessions.layer,
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              getThreadShell: (id) =>
                Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode })),
            }),
          ),
        ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer)),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:plugins"),
          requestNamespace: "thread:plugins",
          thread: {
            threadId: THREAD_ID,
            providerSessionId: "session:plugins",
            providerInstanceId: PROVIDER,
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
    ),
  );

/** What a client is asked through a call's answer, and brings back when it calls again. */
interface Asked {
  readonly question: string;
  readonly state: string;
}

/** The call by such a client, with the reply to what it was asked before. */
const call = (
  input: Readonly<Record<string, string>>,
  options: {
    readonly tool?: string;
    readonly canAsk?: boolean;
    readonly reply?: { readonly action: "accept" | "decline"; readonly state: string };
  } = {},
) =>
  Effect.gen(function* () {
    const { tool = "ship", canAsk = true, reply } = options;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
    const toolkit = yield* PluginsToolkit;
    const result = yield* toolkit
      .handle("t3_plugin_tool_call", { plugin: "deploy", tool, input })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2026-07-28",
            clientCapabilities: new McpSchema.ClientCapabilities(canAsk ? { elicitation: {} } : {}),
            ...(reply === undefined
              ? {}
              : {
                  inputResponses: { "plugin-tool": { action: reply.action } },
                  requestState: reply.state,
                }),
          }),
        ),
      );
    const required = Ref.getUnsafe(request);
    const params = required?.inputRequests?.["plugin-tool"]?.params;
    const asked: Asked | undefined =
      params !== undefined && "message" in params && typeof params.message === "string"
        ? { question: params.message, state: required?.requestState ?? "" }
        : undefined;
    return { result, asked };
  });

/** A call that must end in a question. */
const ask = (...args: Parameters<typeof call>) =>
  call(...args).pipe(
    Effect.flatMap(({ asked, result }) =>
      asked === undefined ? Effect.die(result) : Effect.succeed(asked),
    ),
  );

it.effect("a Full access thread runs a plugin tool without asking", () =>
  Effect.gen(function* () {
    const { result, asked } = yield* call(PRODUCTION);
    expect(result).toEqual({ output: { version: 1, runs: 1 } });
    expect(asked).toBeUndefined();
  }).pipe(Effect.provide(layerFor("full-access"))),
);

// Provider sessions pre-approve every T3 tool, so nothing else asks before these run.
it.effect.each(["approval-required", "auto-accept-edits"] as const)(
  "a plugin tool in a thread in %s runs once the person approved that call",
  (runtimeMode) =>
    Effect.gen(function* () {
      const { question, state } = yield* ask(PRODUCTION);
      expect(question).toContain('Run the plugin tool deploy: ship with {"to":"production"}?');
      const declined = yield* call(PRODUCTION, { reply: { action: "decline", state } });
      expect(declined.result).toMatchObject({ code: "capability_denied" });
      expect(declined.asked).toBeUndefined();

      // An approval given for another call is none for this one.
      const staging = yield* ask({ to: "staging" });
      const again = yield* ask(PRODUCTION, { reply: { action: "accept", state: staging.state } });

      const approved = yield* call(PRODUCTION, {
        reply: { action: "accept", state: again.state },
      });
      expect(approved.result).toEqual({ output: { version: 1, runs: 1 } });
    }).pipe(Effect.provide(layerFor(runtimeMode))),
);

it.effect("the question names characters that a screen would not draw", () =>
  Effect.gen(function* () {
    const { question } = yield* ask({ to: "prod\u200b\u202euction\u{e0041}" });
    expect(question).toContain(String.raw`{"to":"prod\u200b\u202euction\udb40\udc41"}`);
  }).pipe(Effect.provide(layerFor("approval-required"))),
);

it.effect("a client that cannot ask the person is refused", () =>
  Effect.gen(function* () {
    const { result, asked } = yield* call(PRODUCTION, { canAsk: false });
    expect(result).toMatchObject({ code: "capability_denied" });
    expect(asked).toBeUndefined();
  }).pipe(Effect.provide(layerFor("approval-required"))),
);

it.effect("a person is not asked about a call that cannot run, or that they could not read", () =>
  Effect.gen(function* () {
    const unknown = yield* call(PRODUCTION, { tool: "sink" });
    expect(unknown.result).toMatchObject({ code: "invalid_request" });
    expect(unknown.asked).toBeUndefined();
    const long = yield* call({ notes: "x".repeat(8_000) });
    expect(long.result).toMatchObject({ code: "capability_denied" });
    expect(long.asked).toBeUndefined();
  }).pipe(Effect.provide(layerFor("approval-required"))),
);

it.effect("an approval counts for the code the plugin had when it was given", () =>
  Effect.gen(function* () {
    const first = yield* ask(PRODUCTION);
    yield* writePlugin(2);
    const second = yield* ask(PRODUCTION, { reply: { action: "accept", state: first.state } });
    const approved = yield* call(PRODUCTION, { reply: { action: "accept", state: second.state } });
    expect(approved.result).toEqual({ output: { version: 2, runs: 1 } });
  }).pipe(Effect.provide(layerFor("approval-required"))),
);

it.effect("of calls alike, or alike up to their end, only the approved one runs", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    // As for Claude and Codex: what the person answered in the app counts, not the client's reply.
    yield* sessions.showsApprovalRequests(PROVIDER);
    const inputs = ["keep", "keep", "drop"].map((end) => ({ notes: "x".repeat(7_900) + end }));
    const asked = yield* Effect.forEach(inputs, (input) => ask(input), {
      concurrency: "unbounded",
    });
    expect(asked.map(({ question }) => question.match(/keep|drop/)?.[0])).toEqual([
      "keep",
      "keep",
      "drop",
    ]);
    yield* sessions.answerApprovalRequests(THREAD_ID, asked[0]!.question, true);
    const [approved, ...others] = yield* Effect.forEach(
      inputs,
      (input, index) => call(input, { reply: { action: "accept", state: asked[index]!.state } }),
      { concurrency: "unbounded" },
    );
    expect(approved!.result).toEqual({ output: { version: 1, runs: 1 } });
    for (const { result } of others) expect(result).toMatchObject({ code: "capability_denied" });
  }).pipe(Effect.provide(layerFor("approval-required"))),
);
