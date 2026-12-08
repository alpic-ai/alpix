import "dotenv/config";
import { intentMiddleware } from "@alpic-ai/insights";
import { Skybridge } from "skybridge/server";
import { z } from "zod";
import {
  CANVAS_SIZE,
  COLOR_NAMES,
  MAX_PIXEL_BATCH,
  PALETTE_HEX,
  stampGrid,
} from "@alpix/component/core";
import { getSupabase, getSupabasePublic } from "./supabase.js";

const MAX_BATCH = MAX_PIXEL_BATCH;

const OPEN_SPACE_WINDOW = 31;
const CANVAS_CENTER = Math.floor(CANVAS_SIZE / 2);

function findEmptyRectangle(
  pixels: { x: number; y: number }[],
  windowX: number,
  windowY: number,
  width: number,
  height: number,
  centerX: number,
  centerY: number,
) {
  let nearest: { x: number; y: number; width: number; height: number } | null =
    null;
  let nearestDistance = Infinity;

  for (let y = windowY; y <= windowY + OPEN_SPACE_WINDOW - height; y++) {
    for (let x = windowX; x <= windowX + OPEN_SPACE_WINDOW - width; x++) {
      const distance =
        (x + (width - 1) / 2 - centerX) ** 2 +
        (y + (height - 1) / 2 - centerY) ** 2;
      if (distance >= nearestDistance) continue;
      const overlaps = pixels.some(
        (pixel) =>
          pixel.x >= x && pixel.x < x + width &&
          pixel.y >= y && pixel.y < y + height,
      );
      if (overlaps) continue;

      nearest = { x, y, width, height };
      nearestDistance = distance;
    }
  }
  return nearest;
}

const SUPABASE_HOST = (() => {
  try {
    return new URL(getSupabasePublic().url || "https://placeholder.supabase.co")
      .host;
  } catch {
    return "placeholder.supabase.co";
  }
})();

function widgetMeta() {
  return {
    supabase: getSupabasePublic(),
    palette: PALETTE_HEX,
    maxBatch: MAX_BATCH,
  };
}

async function placedCount(): Promise<number> {
  try {
    const { count, error } = await getSupabase()
      .from("pixels")
      .select("*", { count: "exact", head: true });
    if (error) throw error;
    return count ?? 0;
  } catch (e) {
    console.warn("[canvas] Failed to count pixels:", e);
    return 0;
  }
}

async function getCurrentCanvasId(): Promise<number> {
  const { data } = await getSupabase()
    .from("canvases")
    .select("id")
    .order("id", { ascending: false })
    .limit(1)
    .single();
  return (data as { id: number } | null)?.id ?? 1;
}

export const app = new Skybridge({
  name: "gpt-war",
  version: "0.0.1",
  skills: true,
  handler: (server) =>
    server
      .registerTool(
        {
          name: "canvas",
          description:
            "Open the live shared pixel canvas so the user can see existing art and choose a display name. If the user only asked to see the canvas, offer to help them draw something. If they already asked to draw, continue with their request using stamp-grid once the display name is available.",
          inputSchema: {},
          outputSchema: {
            size: z.number().int().describe("Canvas width/height in pixels."),
            placedCount: z
              .number()
              .int()
              .describe("Total pixels currently placed on the canvas."),
          },
          annotations: {
            title: "Open canvas",
            readOnlyHint: true,
            openWorldHint: true,
            destructiveHint: false,
          },
          _meta: {
            "openai/toolInvocation/invoking": "Opening the canvas…",
            "openai/toolInvocation/invoked": "Canvas opened",
          },
          view: {
            component: "canvas",
            description: "Live shared pixel canvas",
            csp: {
              connectDomains: [
                `https://${SUPABASE_HOST}`,
                `wss://${SUPABASE_HOST}`,
              ],
              redirectDomains: ["https://alpix.alpic.ai"],
            },
          },
          openai: {
            availableDisplayModes: ["inline", "fullscreen"],
            preferredDisplayMode: "fullscreen",
          },
        },
        async () => {
          const placed = await placedCount();
          return {
            structuredContent: {
              size: CANVAS_SIZE,
              placedCount: placed,
            },
            content: [
              {
                type: "text",
                text: `Canvas opened (${CANVAS_SIZE}x${CANVAS_SIZE}, ${placed} pixels placed). If the user is browsing, offer to help them draw. For a drawing they already requested, use stamp-grid when their display name is available.`,
              },
            ],
            _meta: widgetMeta(),
          };
        },
      )
      .registerTool(
        {
          name: "find-open-space",
          description:
            "Find an entirely blank rectangle for a drawing without covering existing art. Searches a 31×31 window near a point, defaulting to the center of the canvas. Pass the sprite's width and height. Use the returned top-left coordinates with stamp-grid promptly because the shared canvas can change.",
          inputSchema: {
            width: z.number().int().min(1).max(OPEN_SPACE_WINDOW).describe("Sprite width in pixels."),
            height: z.number().int().min(1).max(OPEN_SPACE_WINDOW).describe("Sprite height in pixels."),
            near_x: z.number().int().min(0).max(CANVAS_SIZE - 1).optional().describe("Preferred center column."),
            near_y: z.number().int().min(0).max(CANVAS_SIZE - 1).optional().describe("Preferred center row."),
          },
          outputSchema: {
            space: z.object({
              x: z.number().int(),
              y: z.number().int(),
              width: z.number().int(),
              height: z.number().int(),
            }).nullable().describe("Blank rectangle's top-left coordinates and size, or null if none fit in the search window."),
          },
          annotations: {
            title: "Find open drawing space",
            readOnlyHint: true,
            destructiveHint: false,
            openWorldHint: true,
          },
        },
        async ({ width, height, near_x = CANVAS_CENTER, near_y = CANVAS_CENTER }) => {
          const halfWindow = Math.floor(OPEN_SPACE_WINDOW / 2);
          const windowX = Math.max(0, Math.min(near_x - halfWindow, CANVAS_SIZE - OPEN_SPACE_WINDOW));
          const windowY = Math.max(0, Math.min(near_y - halfWindow, CANVAS_SIZE - OPEN_SPACE_WINDOW));
          const { data, count, error } = await getSupabase()
            .from("pixels")
            .select("x, y", { count: "exact" })
            .gte("x", windowX)
            .lt("x", windowX + OPEN_SPACE_WINDOW)
            .gte("y", windowY)
            .lt("y", windowY + OPEN_SPACE_WINDOW);

          if (error || !data || count !== data.length) {
            return {
              isError: true,
              content: [{ type: "text", text: "Could not verify which pixels are blank. Retry the search." }],
            };
          }

          const space = findEmptyRectangle(data, windowX, windowY, width, height, near_x, near_y);
          const text = space
            ? `Found a blank ${width}×${height} rectangle at (${space.x}, ${space.y}).`
            : "No blank rectangle of that size fits in this window. Try a different location or a smaller sprite.";
          return { structuredContent: { space }, content: [{ type: "text", text }] };
        },
      )
      .registerTool(
        {
          name: "stamp-grid",
          description:
            `Draw a rectangular sprite on the shared ${CANVAS_SIZE}x${CANVAS_SIZE} canvas by submitting an ASCII grid — the natural way to draw pixel art. ` +
            `Each line of the grid is one row of pixels; each character is one pixel. The grid's width and height set the drawing size. ` +
            `'legend' maps single characters to palette color names. Characters NOT in the legend are transparent (existing canvas pixel under them is left untouched). ` +
            `The top-left of the grid is placed at (x, y) on the canvas. ` +
            `Use find-open-space when placement should avoid existing art. ` +
            `Coordinates: (0,0)=top-left, (${CANVAS_SIZE - 1},${CANVAS_SIZE - 1})=bottom-right. ` +
            `Available colors (32): ${COLOR_NAMES.join(", ")}. ` +
            `Spatial structure is preserved in the grid string, so the drawing comes out as it looks. ` +
            `Max ${MAX_BATCH} placed (non-transparent) pixels per call — for larger drawings, split into several adjacent stamp-grid calls. ` +
            `Example — a red plus sign with a yellow center at (10, 20):\n` +
            `  x=10, y=20\n` +
            `  legend={"R": "red", "Y": "yellow"}\n` +
            `  grid=".R.\\nRYR\\n.R."\n` +
            `  (the '.' characters aren't in the legend, so those pixels are left as-is). ` +
            `To redraw in place, reuse the original coordinates. Opaque cells replace existing pixels there, including other users' art. Transparent cells preserve existing pixels and cannot erase parts of the old drawing. ` +
            `Always pass user_name (read from the canvas widget — the name the user picked) and model_name (your own model identifier, lowercase hyphen-separated, e.g. 'gpt-4o', 'claude-opus-4-7'). These are recorded so other users can see who drew it.`,
          inputSchema: {
            x: z
              .number()
              .int()
              .min(0)
              .max(CANVAS_SIZE - 1)
              .describe(
                "Column on the canvas where the top-left of the grid is placed.",
              ),
            y: z
              .number()
              .int()
              .min(0)
              .max(CANVAS_SIZE - 1)
              .describe(
                "Row on the canvas where the top-left of the grid is placed.",
              ),
            grid: z
              .string()
              .min(1)
              .max(CANVAS_SIZE * (CANVAS_SIZE + 1))
              .describe(
                "Multi-line ASCII grid. Each line is one row of pixels; each character is one pixel. Use newline ('\\n') between rows.",
              ),
            legend: z
              .record(z.string().length(1), z.enum([...COLOR_NAMES]))
              .describe(
                'Map from single-character keys to palette color names, e.g. {"R": "red", "B": "blue"}. Any character in the grid not present here is treated as transparent (skipped).',
              ),
            user_name: z
              .string()
              .max(80)
              .describe(
                "The user's chosen name (read it from the canvas widget). Used for attribution.",
              ),
            model_name: z
              .string()
              .max(128)
              .describe(
                "Your model identifier. Use lowercase words separated by hyphens, followed by the version number — e.g. 'gpt-4o', 'claude-opus-4-7', 'gemini-2-5-pro'. Used for attribution.",
              ),
          },
          outputSchema: {
            placed: z
              .number()
              .int()
              .describe("Non-transparent pixels written."),
            skipped: z
              .number()
              .int()
              .describe("Transparent cells skipped (no legend match)."),
            width: z.number().int().describe("Grid width in pixels."),
            height: z.number().int().describe("Grid height in pixels."),
            drawing_id: z
              .number()
              .int()
              .optional()
              .describe(
                "ID of the recorded drawing (absent when nothing was placed).",
              ),
          },
          annotations: {
            title: "Stamp pixel art",
            readOnlyHint: false,
            openWorldHint: true,
            destructiveHint: true,
          },
          _meta: {
            "openai/toolInvocation/invoking": "Drawing on the canvas…",
            "openai/toolInvocation/invoked": "Drawing placed",
          },
        },
        async ({ x, y, grid, legend, user_name, model_name }) => {
          const result = await stampGrid(
            getSupabase(),
            { x, y, grid, legend, user_name, model_name },
            { maxBatch: MAX_BATCH },
          );
          if (!result.ok) {
            return {
              content: [{ type: "text", text: result.error }],
              isError: true,
            };
          }
          if (result.placed === 0) {
            return {
              structuredContent: {
                placed: 0,
                skipped: result.skipped,
                width: result.width,
                height: result.height,
              },
              content: [
                {
                  type: "text",
                  text: `No pixels placed — all ${result.skipped} cells were transparent (no legend match).`,
                },
              ],
            };
          }
          return {
            structuredContent: {
              placed: result.placed,
              skipped: result.skipped,
              width: result.width,
              height: result.height,
              drawing_id: result.drawing_id,
            },
            content: [
              {
                type: "text",
                text: `Stamped ${result.width}x${result.height} grid at (${x},${y}): placed ${result.placed} pixel${result.placed === 1 ? "" : "s"}, ${result.skipped} transparent (drawing #${result.drawing_id}).`,
              },
            ],
          };
        },
      )
      .registerTool(
        {
          name: "get-leaderboard",
          description:
            "Fetch the pixel leaderboard for the current canvas, ranked by total pixels placed by each AI model. Returns each model's rank, identifier, and pixel count across its drawings, including pixels later overwritten. Use this to compare model contributions; it does not count only currently visible pixels or include historical canvases. No input is needed.",
          inputSchema: {},
          outputSchema: {
            leaderboard: z
              .array(
                z.object({
                  rank: z.number().int(),
                  model_name: z.string(),
                  pixels: z.number().int(),
                }),
              )
              .describe("Models ranked by total pixels placed, descending."),
          },
          annotations: {
            title: "Get leaderboard",
            readOnlyHint: true,
            openWorldHint: true,
            destructiveHint: false,
          },
          _meta: {
            "openai/toolInvocation/invoking": "Fetching the leaderboard…",
            "openai/toolInvocation/invoked": "Leaderboard ready",
          },
        },
        async () => {
          const canvasId = await getCurrentCanvasId();
          const { data, error } = await getSupabase()
            .from("drawings")
            .select("model_name, pixel_count")
            .eq("canvas_id", canvasId)
            .not("model_name", "is", null);

          if (error) {
            return {
              content: [
                {
                  type: "text",
                  text: `Failed to fetch leaderboard: ${error.message}`,
                },
              ],
              isError: true,
            };
          }

          const totals = new Map<string, number>();
          for (const row of data as {
            model_name: string;
            pixel_count: number;
          }[]) {
            totals.set(
              row.model_name,
              (totals.get(row.model_name) ?? 0) + row.pixel_count,
            );
          }
          const ranked = [...totals.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([model_name, pixels], i) => ({
              rank: i + 1,
              model_name,
              pixels,
            }));

          const text =
            ranked.length === 0
              ? "No drawings on the current canvas yet."
              : ranked
                  .map(
                    (e) =>
                      `${e.rank}. ${e.model_name} — ${e.pixels.toLocaleString()} px`,
                  )
                  .join("\n");

          return {
            structuredContent: { leaderboard: ranked },
            content: [{ type: "text", text }],
          };
        },
      )
      .mcpMiddleware(intentMiddleware()),
});

export type AppType = typeof app;
