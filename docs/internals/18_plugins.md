# Plugins

How the plugin system fits the architecture, and the traps in it. The user guide is [docs/user/plugins.md](../user/plugins.md).

## Trust follows the code's location

A plugin lives on a server (`~/.t3/plugins/<id>`). Its server module runs on a thread of the server's process with no sandbox, like a workflow, so installing, pulling and uninstalling need `terminal:operate`. Its web bundle runs in a client's window, where it can read every connected environment's credentials, so a client runs only a bundle hash its person enabled on that device ([storage.ts](../../apps/web/src/plugins/storage.ts)), never whatever a server currently serves. Auto-update is a per-device opt-in that relaxes exactly that. Only turning a plugin on creates its entry there; anything else changes the entry there is, so a page left open cannot bring back a plugin that another one turned off.

Agents reach plugin tools through `t3_plugin_tool_call`, and provider sessions pre-approve every tool T3 Code serves. So [its handler](../../apps/server/src/mcp/toolkits/plugins/handlers.ts) asks the person itself for each call below Full access. A client that cannot ask is refused.

T3 Code finds the person's answer by the question's text, so each question has a number of its own: otherwise an approval would also count for another call that reads the same. It holds the call's whole input, with the characters a screen would not draw written as their codes. The handler looks the tool up before it asks, and then calls exactly that start of the plugin's code. If the plugin was edited in between, the call fails or asks again; it never runs code nobody approved.

## Plugins run before the first render

[boot.ts](../../apps/web/src/plugins/boot.ts) activates stored bundles from IndexedDB inside `main.tsx`'s startup, loading [runtime.ts](../../apps/web/src/plugins/runtime.ts) only when one is enabled, before any server connects, and the app waits for that at most 1.5 seconds. Anything a plugin needs during `activate` must come from the stored entry (hence the settings snapshot), not from an RPC. Bundles run as inline classic scripts because the desktop CSP allows `'unsafe-inline'` but not `eval` or `blob:` scripts.

A stored bundle runs before anything can turn it off, so one that breaks the window would break it at every load, Settings included. [pause.ts](../../apps/web/src/plugins/pause.ts) is the way out: the crash screen's **Reload without plugins**, a shortcut for a page with nothing left to click, and `?plugins=off` all stop `bootPlugins` before it reads a bundle. So does a mark in `sessionStorage`, set before the bundles run and removed once the app has rendered or its page is left: a tab that still has it froze in between. Keep that check ahead of all plugin code. The tab remembers the pause in `sessionStorage`, and `?plugins=off` leaves the address at once: in the tab's history it would pause plugins again on the way back.

## Component overrides

[pluginOverrides.ts](../../apps/web/vite/pluginOverrides.ts) rewrites every top-level PascalCase function in `apps/web/src/**/*.tsx` into a hoisted wrapper that calls `__t3c`, and wraps `const X = memo(...)`/`forwardRef(...)` results with `__t3m`, which swaps the inner function in place. Both keep the original function where React Compiler finds it and add no React element. Overrides are locked once plugins have activated, since swapping an implementation mid-session would change the hooks a fiber runs. Override ids are file paths and names, so renaming or moving a component breaks the plugins that target it; slots ([PluginSlot.tsx](../../apps/web/src/plugins/PluginSlot.tsx)) are the stable alternative and their names are API.

## Server side

[PluginHost.ts](../../apps/server/src/plugins/PluginHost.ts) reloads a plugin when a size or mtime in its folder changes, checked on each plugin RPC rather than by a watcher. The others run on. Plugin settings live in `userdata/plugin-settings/<id>.json`, outside the plugin folder, so reinstalling a plugin keeps them. Hooks subscribe to the `MilestoneHub`, never to orchestration events, so a plugin cannot depend on the event log's internal shape.

Each server module runs on a worker thread of its own ([PluginWorker.ts](../../apps/server/src/plugins/PluginWorker.ts)). In the server's own thread, an error it throws outside a call, such as a child process that does not start and that nobody listens to, would end the server and every running agent, and again at each start. A handler in the server could not tell such an error from its own: it often has no plugin code in its stack.

- **Starts:** each plugin starts on its own, so one that hangs in its setup holds up neither T3 Code's start nor the other plugins. Only a call to it and the list of plugins wait for it. It is subscribed to milestones before it starts and hears of those that came meanwhile.
- **Restarts:** a fiber per plugin starts code that stopped, or failed to start, again after a minute.
- **One run at a time:** the next start waits until the last thread is gone. Unloading gives calls under way, the plugin's disposers and the end of the thread 5 seconds each; only a thread held in a blocking system call can outlast that, and it ends when the call returns.
- **Messages** go over a port of the worker's own, since `parentPort` belongs to the plugin and its packages. Calls, results and milestones cross as JSON text. A call carries its deadline, so that one that waited behind blocking code does not run after its caller gave up; what is still queued when the code stops does not run either. Milestones go one at a time; the hub drops the oldest for a plugin that falls behind.
