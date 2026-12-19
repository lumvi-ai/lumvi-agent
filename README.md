# @lumviai/agent

Your Lumvi tasks, written by your own Claude Code, on your computer.

When you pick **Meu agente** as the owner of a task in Lumvi, this program
takes it, writes the draft with your Claude Code, checks it against Lumvi's
rules, revises it if needed, and sends it back to the task for you to review.

- It runs **on your computer**, with **your Claude subscription** (or your
  `ANTHROPIC_API_KEY`, if you set one). Lumvi pays for nothing and sees
  nothing but the finished draft.
- `install` runs it in the background: it starts when you log in to your
  computer and restarts if it crashes. Without `install`, it works only while
  its terminal is open.
- For a draft, Claude runs with **no tools**: no files, no shell, no web. Each
  step runs in an empty temporary folder that is deleted afterwards.
- For a **new page** (Gerar página → Enviar para o meu agente), Claude reads
  your site's repository, the folder you set with `repo`, with **read-only
  tools** (Read, Glob, Grep: no edits, no shell, no web), and answers with the
  page's files. Lumvi checks them and opens the pull request through its
  GitHub app; nothing is written on your computer. Without a folder set, this
  computer takes no page tasks.

## Use

You need Node 20+ and [Claude Code](https://claude.com/claude-code), signed in
(`claude`, then `/login`).

```sh
npx @lumviai/agent install  # signs in, then runs in the background (macOS, Linux)
npx @lumviai/agent uninstall # stops it and removes the background service
npx @lumviai/agent          # signs in if needed, then waits for tasks in this terminal
npx @lumviai/agent login    # sign in again, and make this computer your agent's
npx @lumviai/agent logout   # forget the sign-in on this computer
npx @lumviai/agent repo ~/code/my-site  # your site's repository, for new pages
npx @lumviai/agent repo     # show the folder set
```

After setting the folder, restart the agent (`install` again, or Ctrl+C and
run it again).

With `ANTHROPIC_API_KEY`, `install` refuses: the key is only in your shell,
and it is not copied to a service file. Run `npx @lumviai/agent` in a terminal
instead. Windows: terminal mode only, for now.

In the background it runs from `~/.lumvi-agent` as a LaunchAgent
(`~/Library/LaunchAgents/ai.lumvi.agent.plist`, log in
`~/Library/Logs/lumvi-agent.log`) on macOS, or a systemd user service
(`journalctl --user -u lumvi-agent`) on Linux. `install` records where your
`node` and `claude` are: run it again if you move either (say, a new nvm
version). Running it again also restarts the agent.

Ctrl+C stops the terminal one. A task it was writing shows **Interrompido** in Lumvi, with
**Tentar de novo**.

Your agent runs on one computer at a time: signing in on another one moves it
there. To cut it off from Lumvi, remove it under **Configurações → Apps
conectados**.

The sign-in is kept in `~/.config/lumvi-agent/credentials.json` (readable only
by you). `--server <url>` or `LUMVI_SERVER` points it at another Lumvi.

## Develop

```sh
npm install
npm test           # node --test, runs the .ts sources directly (Node 24)
npm run typecheck
npm run build      # dist/, what npm ships
```

The Lumvi API it talks to lives in Lumvi's own (private) app: `/api/agent/*`.

## License

MIT
