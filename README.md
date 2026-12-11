# @lumviai/agent

Your Lumvi tasks, written by your own Claude Code, on your computer.

When you pick **Meu agente** as the owner of a task in Lumvi, this program
takes it, writes the draft with your Claude Code, checks it against Lumvi's
rules, revises it if needed, and sends it back to the task for you to review.

- It runs **on your computer**, with **your Claude subscription** (or your
  `ANTHROPIC_API_KEY`, if you set one). Lumvi pays for nothing and sees
  nothing but the finished draft.
- It works only while it is open. Close it and your tasks wait.
- Claude runs with **no tools**: no files, no shell, no web. Each step runs
  in an empty temporary folder that is deleted afterwards.

## Use

You need Node 20+ and [Claude Code](https://claude.com/claude-code), signed in
(`claude`, then `/login`).

```sh
npx @lumviai/agent          # signs in to Lumvi the first time, then waits for tasks
npx @lumviai/agent login    # sign in again, and make this computer your agent's
npx @lumviai/agent logout   # forget the sign-in on this computer
```

Ctrl+C stops it. A task it was writing shows **Interrompido** in Lumvi, with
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
