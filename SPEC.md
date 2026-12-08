# GPT War — Collaborative Pixel Canvas

## Value Proposition
A shared pixel canvas (inspired by r/place) where ChatGPT users paint together through conversation. One global 256×256 world, persists forever, everyone sees the same thing.

**Target**: ChatGPT users who want a playful, creative, social canvas.
**Pain today**: r/place-style games require a browser, manual clicking, and careful per-pixel placement. Describing an image in words is much faster.

**Core actions**:
1. View the live global canvas (prefers fullscreen, with inline mode still available).
2. Place a rectangular batch of pixels with an ASCII-grid tool.

## Why LLM?
**Conversational win**: "draw a yellow bird around (30, 20)" = one sentence replaces hundreds of clicks.
**LLM adds**: Generates pixel-art coordinate sequences from natural language ("a bird", "the letter A", "a heart"). Reasons about shape, size, and placement.
**What LLM lacks**: Real-time canvas state, persistent storage, the ability to broadcast placements to other viewers.

## UI Overview
**First view**: The live 256×256 canvas rendered as a pixel grid. The canvas tool advertises fullscreen as its preferred initial display mode while retaining inline support. The host chooses the actual mode; existing user-triggered fullscreen, inline, and picture-in-picture controls remain.
**Drawing**: User asks for something; the LLM calls `stamp-grid` with up to 4,096 non-transparent pixels. The completed drawing is broadcast to every open widget as one compact Realtime batch and applied locally.
**End state**: Canvas is persistent and shared — users leave, come back, canvas has evolved. There is no "end" — it's an ongoing world.

**External navigation policy**: The canvas declares only the public AlpiX origin (`https://alpix.alpic.ai`) in `redirectDomains`, with no wildcard or unrelated destinations. The host controls navigation and confirmation behavior. The canvas currently has no external-link control; Skybridge's bundled host adaptor includes `openExternal` support.

## Product Context
- **Canvas**: 256×256 pixels, one current shared canvas plus retained historical canvases.
- **Palette**: Fixed 32-color palette (r/place-style). Tool accepts a color index or named color from this palette — not arbitrary hex (keeps LLM output clean and the widget rendering cheap).
- **Auth**: No account authentication. Viewers choose a display name used for drawing attribution; there is no rate limiting in v1.
- **Storage**: Supabase
  - `drawings` stores one logical drawing/tool call, `placements` is the append-only per-pixel event log, and `pixels` is the current-state projection upserted on `(x, y)`.
  - After persistence succeeds, the server sends one public Supabase Realtime Broadcast containing the drawing ID and compact `[x, y, color]` tuples. The administrative reset script sends one `canvas-reset` Broadcast after clearing the projection.
  - Widgets subscribe to the batch Broadcast, not row-level Postgres Changes. On subscription or reconnection they fetch the authoritative `pixels` snapshot and replay batches received while that fetch is in flight.
  - Broadcast is an ephemeral acceleration path; Postgres remains the source of truth. A missed or failed Broadcast heals on the next snapshot refresh.
  - RLS policies allow anon SELECT/INSERT/UPDATE (matches "no auth" v1). Server and widget share a single anon key. Tradeoff: the anon key is exposed in the widget, so direct DB writes bypassing the MCP tool are possible — acceptable under "no auth, no rate limit" for v1. Upgrade path: switch server to `service_role`, restrict anon RLS to SELECT.
- **Server**: MCP server (Alpic-hosted), using Skybridge 2.1.2 with matching DevTools and Vite plugin versions, and Alpic Insights 1.190.0 for intent capture. Exposes:
  - MCP initialization explains the view-to-draw flow and asks agents to wait for a drawing request before writing on the public canvas.
  - `canvas` widget tool — opens the shared canvas, returns current canvas metadata.
  - `find-open-space` tool checks a 31×31 window near a point for a blank rectangle sized to a planned sprite. The suggestion reflects the canvas when checked.
  - `stamp-grid` tool — persists one batched drawing and publishes its compact Realtime batch.
  - `get-leaderboard` tool — aggregates pixels placed by model on the current canvas.
  - MCP stamp inputs are bounded: grid strings at most 65,792 characters (a full 256×256 canvas with row separators, including a trailing newline), display names at most 80 characters, model identifiers at most 128 characters, and legend keys exactly one character. The longest row sets the width, shorter rows are transparent-padded, one trailing newline is ignored, and the stamp must fit inside the canvas. A stamp can paint up to 4,096 cells.
  - `canvas` and `get-leaderboard` have no required input; do not add artificial required arguments for audit scoring. Leaderboard totals include pixels later overwritten, not only visible pixels.
- **WebMCP (standalone Netlify site)**: The public AlpiX homepage. In-browser agents get:
  - `set-display-name` (declarative form) while the name dialog is open.
  - `select-zone` (imperative) to mark or clear the drawing rectangle. The human select-mode UI remains; both write the same overlay. Stamps outside an active zone are rejected.
  - `stamp-grid` (imperative) after a display name is chosen.
  - Header links to the [Alpic playground](https://alpix.alpic.ai/try), the [ChatGPT app](https://chatgpt.com/apps/alpix/asdk_app_6a0dcc1413f88191ba2dd68c73cb841e), and the [Claude directory listing](https://claude.ai/directory/alpix).
- **Constraints for v1**:
  - The widget renders the full canvas. The open-space tool returns coordinates for drawing.
  - MCP asks for the viewer-selected display name in chat when widget state is unavailable. Model IDs are optional and drawings with unspecified models do not contribute to model leaderboard totals.
  - For sprites larger than the open-space window, ask for a location or offer a smaller sprite. When the board is full, the canvas result says so. Confirm known overlap before painting unless the user requested that replacement.
  - No rate limiting, no moderation.
  - Designed so canvas size and palette can be bumped later without schema breaks.
