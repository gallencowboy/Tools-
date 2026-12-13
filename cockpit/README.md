# Cockpit

A Claude Code mod that adds a live **Cockpit** pane beside the chat for multi-agent work: say you have agents scraping comps, pulling county tax records and updating spreadsheets all at once.

## What it shows (refreshes every 5 s)

- **Token burn**: session cost so far, $/min, subagent output tokens/min, a cost sparkline, main context %, and rate-limit windows.
- **Agents**: one row per loop (main conversation plus every subagent or teammate) with its status, how long it has run, tokens and % of its context window, context growth per minute, output tokens, $ cost, tool calls and errors, a token sparkline and its latest progress summary.
- **Stuck-loop alerts** (they also toast once and appear in the status line):
  - the same tool call with the same arguments 3+ times in a row
  - cycling between the same 2 calls for 6 calls
  - 3+ failed tool calls in a row
  - running, but no tool calls for 3+ minutes and its token count unchanged
  - context window 85%+ full

## Commands

- `/cockpit` opens the pane. On the mobile app, which shows no side panes, it prints the dashboard as a text snapshot in the chat instead.
- `/cockpit status` prints that text snapshot on any surface.
- `/cockpit reset` clears call history and dismissed alerts.

You can tune the thresholds at the top of `hooks/register.tsx`.
