// oxlint-disable-next-line effecttsgo/node-builtin-import -- a digest names the call being approved.
import * as NodeCrypto from "node:crypto";

import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PluginError } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";

import * as PluginHost from "../../../plugins/PluginHost.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { PluginsToolkit } from "./tools.ts";

/** The longest input a person is asked to approve. They see all of it or are not asked. */
const MAX_SHOWN_INPUT = 8_000;

const NOT_APPROVED: Readonly<Record<Exclude<McpClientInput.Approval, "accepted">, string>> = {
  // Never read: the question is this call's answer.
  asked: "Waiting for approval.",
  declined: "The person declined this plugin tool call. It did not run.",
  unconfirmed:
    "T3 Code has no approval from the person for this plugin tool call. It did not run. Call again to ask.",
  unavailable:
    "Below Full access a person approves each plugin tool call, and this client cannot ask one. It did not run.",
};

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

interface PluginToolCall {
  readonly plugin: string;
  readonly tool: string;
  /** The plugin's code the tool was found in. */
  readonly run: string;
  readonly input: unknown;
}

// What a screen draws as nothing, or what reorders the text beside it. JSON escapes the rest.
const UNDRAWN = /[\x7F-\x9F\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const escaped = (character: string) =>
  character
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");

let lastQuestion = 0;

/**
 * The question for one call, with a digest that ties the answer to it. T3 Code finds an answer by
 * the question's text, so each has a number of its own and leaves nothing of the input out.
 */
const questionFor = ({ plugin, tool, run, input }: PluginToolCall) => {
  const text = input === undefined ? "" : JSON.stringify(input).replace(UNDRAWN, escaped);
  const call = `${plugin}: ${tool}${text === "" ? "" : ` with ${text}`}`;
  return {
    length: text.length,
    message: `Run the plugin tool ${call}? (request ${String(++lastQuestion)})`,
    state: NodeCrypto.createHash("sha256")
      .update(JSON.stringify([plugin, tool, run, text]))
      .digest("hex"),
  };
};

/**
 * Plugin tools run with the server's own access, and provider sessions pre-approve every tool T3
 * Code serves. So below Full access the person approves each call here, as they would a command.
 */
const approved = Effect.fn("plugins.approved")(function* (call: PluginToolCall) {
  const caller = yield* loadCaller();
  if (yield* Effect.isSuccess(assertFullAccess(caller, NOT_APPROVED.unavailable))) return;
  const { length, message, state } = questionFor(call);
  if (length > MAX_SHOWN_INPUT) {
    return yield* denied(
      `Below Full access a person approves each plugin tool call, and this input is too long to show them: ${String(length)} characters, at most ${String(MAX_SHOWN_INPUT)}. It did not run.`,
    );
  }
  const answer = yield* McpClientInput.askApproval({ key: "plugin-tool", state, message });
  if (answer !== "accepted") return yield* denied(NOT_APPROVED[answer]);
});

const invalidRequest = (error: PluginError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(PluginsToolkit, {
  t3_plugin_tools_list: McpToolAccess.reads(({ plugin }) =>
    Effect.gen(function* () {
      const host = yield* PluginHost.PluginHost;
      const tools = yield* host.listTools;
      return {
        tools: plugin === undefined ? tools : tools.filter((tool) => tool.plugin === plugin),
      };
    }),
  ),
  t3_plugin_tool_call: McpToolAccess.writesWithCapability(({ plugin, tool, input }) =>
    Effect.gen(function* () {
      const host = yield* PluginHost.PluginHost;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      // What is approved is what runs: this code of the plugin, also if it is edited meanwhile.
      const found = yield* host.findTool(plugin, tool).pipe(Effect.mapError(invalidRequest));
      yield* approved({ plugin, tool, run: found.run, input });
      const threadId = scope.thread?.threadId ?? null;
      const output = yield* found
        .call(input, { threadId, environmentId: threadId === null ? null : scope.environmentId })
        .pipe(Effect.mapError(invalidRequest));
      return output === undefined ? {} : { output };
    }),
  ),
});
