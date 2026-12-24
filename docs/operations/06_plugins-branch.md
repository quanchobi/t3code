# The plugins branch

T3 Code's `main` with [Niron68's plugin system](https://github.com/Niron68/t3code/tree/feat/plugins) (at `8ac325caa6`) and fixes of our own on top, one commit each. [Plugins](../user/plugins.md) says how to use and write them, [the internals page](../internals/18_plugins.md) how they work.

T3 Code is building a plugin system of its own in [#40222](https://github.com/pingdotgg/t3code/pull/40222). Once that ships, port the plugins to it and drop this branch.

## Build and run

It needs the Node version in `package.json` (`engines`) or a newer 26.

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
(cd apps/web && vp build) && (cd apps/server && node scripts/cli.ts build)
node apps/server/dist/bin.mjs serve --port 3774 --base-dir ~/.t3-plugins
```

That is a T3 Code with data of its own, for trying things. Without `--base-dir` it uses `~/.t3`, which only one server can use at a time. `main` can be ahead of the newest release. Its first start then upgrades the database, which an older version may not be able to use, so stop T3 Code and copy `~/.t3/userdata` first if you may want to go back. It never updates itself.

Plugins change the page this server serves, so open its address in a browser. The released desktop and mobile apps bring their own page, without plugins. The desktop app can use this one: **View → Use Custom Frontend…**, then the path of `apps/web/dist`.

## Use it every day

If T3 Code runs as the systemd service `t3code`, this file makes the service run the branch. Save it as `~/.config/systemd/user/t3code.service.d/plugins.conf`:

```ini
[Service]
ExecStart=
ExecStart=%h/.local/opt/node-v26.15.1-linux-x64/bin/node %h/workspace/dev/t3code-plugins/apps/server/dist/bin.mjs serve --host 127.0.0.1 --port 3773 --no-browser
```

Then run `systemctl --user daemon-reload && systemctl --user restart t3code`. A restart ends the agents that are running. To go back to the release, delete the file and run the same command.

The service runs what was built last, so restart it after each build.

## Take upstream's changes

1. `git fetch upstream`, then `git rebase upstream/main`.
2. Resolve the conflicts. The plugin system touches T3 Code's own files in one or two lines each: keep both sides.
   - Translations merge by themselves (`.gitattributes`).
   - `pnpm-lock.yaml`: take upstream's, then install.
   - `agentContextBudget.json`: take upstream's, run its test (`AgentContextBudget.test.ts`) and enter the size it reports.
3. Install with `npx pnpm@<version> install`, the version from `packageManager` in `package.json`.
4. `node scripts/check-changed.ts --compact`, build, and try a plugin before switching over.
