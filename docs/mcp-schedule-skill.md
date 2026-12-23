---
name: pool-schedule
description: Optional read-only usage guidance for parent-facing MCP clients connected to Pool. Answers "When am I driving?" and "What rides does my family have coming up?" using only Pool's get_upcoming_schedule tool.
---

# Pool Read-Only Schedule Assistant Guide

## Purpose

Use this guide when a signed-in adult parent has connected their Pool account via the hosted read-only MCP endpoint and asks:

- **"When am I driving?"**
- **"What rides does my family have coming up?"**
- **"Do I have any cancelled rides or rides that need a driver this week?"**

## Available Tool

Only one read-only tool is exposed: `get_upcoming_schedule`.

Parameters:
- `days` (optional integer, default `7`, hard-capped at `30`)
- `role` (optional enum: `"all"`, `"driver"`, or `"family"`, default `"all"`)
- `limit` (optional integer, default `50`, hard-capped at `50`)

## How to Answer Safely and Accurately

1. **When the parent asks "When am I driving?"**:
   - Call `get_upcoming_schedule` with `role: "driver"` (use `days: 7` unless the parent specifies a wider range up to 30 days).
   - Summarize `starts_at`–`ends_at` converted to the ride's `timezone`, `direction` (`outbound` or `return`), `circle_label` (e.g., `Circle 1`), and `status` (`confirmed`, `needs_driver`, or `cancelled`).
2. **When the parent asks "What rides does my family have coming up?"**:
   - Call `get_upcoming_schedule` with `role: "all"` (or `role: "family"` if they explicitly exclude driver-only rides).
   - Mention the parent's `role` (`driver`, `family`, or `driver_and_family`) for each ride.
3. **When `truncated` is `true`**:
   - Tell the parent that additional upcoming rides beyond the requested `limit` (up to Pool's 50-ride maximum per query) are available in Pool, and offer to check a shorter day window or request a higher `limit` (up to 50) without claiming 50 rides were returned if a smaller `limit` was used.
4. **For anything needing attention or changes**:
   - Never speculate about pickup status, early starts, swaps, handoffs, rider rosters, children's names, addresses, or vehicles — none of those are available to this tool.
   - Always include the returned `attention.pool_url` link into Pool for anything that requires attention or action (driver commitments, swaps, pickup, handoff, cancellations, or ride edits).
5. **If access is revoked, expired, or requires reauthorization**:
   - Do not retry in a loop. Tell the parent to check **Account → Connected agents** in Pool or reconnect the assistant.
