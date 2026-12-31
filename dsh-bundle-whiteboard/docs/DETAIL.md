![An agent reads structured canvas data and writes notes onto the local whiteboard](preview.svg)

## DSH integration (v1.2.0)

- **Single tool `whiteboard_canvas`**: `mode:"full" | "summary" | "outline"` (deterministic spatial Markdown outline), plus write operations (notes, text, shapes, arrows, strokes, calligraphy, delete); `_mcp.revision` / `_mcp.changesSinceLastRead` track user changes.
- **4 Chinese workflow prompts** with trimmed local canvas context (no bulky ink): `whiteboard_review`, `whiteboard_organize`, `whiteboard_outline`, `whiteboard_continue`; optional `focus` / `max_items`.
- **Read-only resources**: `whiteboard://current/summary`, `whiteboard://current/json`, `whiteboard://current/image` (≤4MB PNG base64), `whiteboard://boards/index`, and `whiteboard://board/{id}` for board snapshots, all with `_mcp` data age and clear errors.
- **Safety**: AI collaboration is off by default and must be enabled by the user; local only, no network; read before write, never delete user content, one Ctrl+Z undo per AI write; writes target only the active board.
