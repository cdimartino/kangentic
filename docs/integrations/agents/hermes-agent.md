---
type: Reference
title: Hermes Agent
description: Nous Research's Hermes Agent CLI, exact session resume, terminal activity and turn ends, read-only conversation history, and the limits of its gateway-backed sessions.
tags: [agents, adapter, hermes]
sources:
  - resource: src/main/agent/adapters/hermes/
---
# Hermes Agent

Install [Hermes Agent](https://hermes-agent.nousresearch.com/docs), run `hermes setup`, and choose
Hermes Agent in Kangentic's agent picker. Kangentic launches the classic terminal interface with
`hermes chat --cli` in the task's worktree or the Command Terminal's project directory.

## Launch and resume

The Model field accepts a provider's model ID and passes it as `-m` on a fresh start. Kangentic reads
available reasoning effort levels from the installed CLI's `chat --help`. Default uses the profile's
approval settings. Bypass passes Hermes's `--yolo` flag for a fresh session. Hermes has no
Kangentic plan-mode control.

A resume uses the full ID that Hermes reported in a signed OSC 7577 sequence. The short ID in the
banner is for display. Hermes Agent v0.23.6 reported a canonical `local-` ID followed by 64 hex
digits. Hermes keeps the original launch policy on resume, so Kangentic omits the model, effort and
permission flags. Kangentic checks the signed profile, stored conversation, worktree and saved
permission mode before resuming. If the requested mode differs or the saved mode cannot be
verified, Kangentic stops before launching Hermes. The saved conversation stays available.
Restore its original mode to resume, or start a new conversation to use the requested mode.
Configure columns that resume Hermes with Default or Bypass Permissions.

## Activity and history

The classic CLI writes OSC 7501 status updates to the terminal. Kangentic uses them for working
and wait states. A completed turn requires a working state followed by a done state, a fresh
reply and a completed receipt in the same conversation's database. A cleared
or interrupted turn does not advance a card. Keep Hermes's program status and program resume
displays enabled for turn-end automation and ID capture.

Kangentic reads the active conversation from the Hermes profile's SQLite `state.db` in read-only
mode. It reads rows belonging to the captured conversation ID and the current compression chain.
The database is shared by every session in the profile and is never handed to another agent as a
transcript file. A receiving agent with Kangentic MCP access can request the scoped transcript.

Hermes runs tool commands through its gateway. Closing the terminal viewer is distinct from
interrupting the turn. Kangentic sends interrupt keys before closing a session. A background
process started by the Hermes gateway can outlive the task terminal.

## Gateway and platform limits

Hermes reads its own profile, hooks and MCP configuration. Kangentic uses the active profile and
leaves its files alone. A live routing probe started two simultaneous Hermes sessions in different
working directories. Both used the same MCP process and resolved to the same directory. Kangentic
therefore leaves its own MCP tools disabled for Hermes. Hermes's own configured MCP tools continue
to work.

| Platform | Status |
|---|---|
| macOS | Hermes Agent v0.23.6 was exercised in a disposable profile. The classic CLI accepted an opening prompt, preserved a multiline query file, reported status and a signed session ID, and resumed that exact conversation. Hermes refused a conflicting model flag on resume. |
| Linux | Local adapter available. Real CLI integration awaiting platform verification. |
| Native Windows | Local adapter available. Real CLI integration awaiting platform verification. |
| WSL, SSH | These launch targets are unsupported for Hermes. |

Hermes's modern TUI, Kangentic account switching, auto-naming, automated prompt submission
verification and headless answer runs are outside this adapter's supported features. Start a new
Kangentic session to work in a new Hermes conversation. Switching with `/new` in the open terminal
does not update the task's stored session ID.
