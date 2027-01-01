![An agent reads structured canvas data and writes notes onto the local whiteboard](preview.svg)

## DSH integration (v1.2.0)

- **Single tool `whiteboard_canvas`**: `mode:"full" | "summary" | "outline"` (deterministic spatial Markdown outline), plus write operations (notes, text, shapes, arrows, strokes, calligraphy, delete); `_mcp.revision` / `_mcp.changesSinceLastRead` track user changes.
- **4 Chinese workflow prompts** with trimmed local canvas context (no bulky ink): `whiteboard_review`, `whiteboard_organize`, `whiteboard_outline`, `whiteboard_continue`; optional `focus` / `max_items`.
- **Read-only resources**: `whiteboard://current/summary`, `whiteboard://current/json`, `whiteboard://current/image` (≤4MB PNG base64), `whiteboard://boards/index`, and `whiteboard://board/{id}` for board snapshots, all with `_mcp` data age and clear errors.
- **Safety**: AI collaboration is off by default and must be enabled by the user (top-left hamburger menu → 白板与备份… panel); local only, no network; read before write; `update` / `delete` only touch AI-created (`meta.dshAgent`) shapes by default — user shapes require explicit user consent and `allowUserShapes: true`, and locked shapes are never touched; one Ctrl+Z undo per AI write; writes bind to the active board id at enqueue time (a mismatch returns `BOARD_MISMATCH`) and timed-out commands are withdrawn via `cancelled/<id>` markers.
