import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

// Find the compartments (cubes, shelves, crates) in a photo of a whole record
// unit, so one photo can be split into sections. Returns boxes as fractions
// of the image.
export const runtime = "nodejs";
export const maxDuration = 90;

const client = new Anthropic();

const Result = z.object({
  compartments: z.array(
    z.object({
      x_start: z.number().describe("Left edge of the compartment's opening, in pixels from the left of the image"),
      y_start: z.number().describe("Top edge of the opening, in pixels from the top"),
      x_end: z.number().describe("Right edge of the opening, in pixels from the left"),
      y_end: z.number().describe("Bottom edge of the opening, in pixels from the top"),
      has_records: z.boolean().describe("True if records are stored upright in it, spine out"),
      contents: z.string().describe("A few words on what is in it, e.g. 'records, nearly full' or 'bags and boxes'"),
    }),
  ),
});

const Body = z.object({
  image: z.string().min(100),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const SYSTEM = `You map record storage for a collector's "where is it on my shelf" app.

The photo shows a storage unit for vinyl records, usually a grid of square cubes (like an IKEA Kallax), shelves, or crates. List every compartment of the unit, the open boxes formed by the frame, even empty ones or ones holding other things.

For each compartment give the inner edges of its opening as pixel coordinates in this image: the inside of the frame, not the outside. Neighbouring compartments share a divider, so their boxes should sit next to each other with only the divider's width between them. Be as precise as you can; the app draws these boxes over the photo.

Ignore what is on top of the unit (turntables, speakers) and records leaning outside it on the floor.`;

export async function POST(req: Request) {
  if (!process.env.ANTHROPIC_API_KEY) return Response.json({ error: "Cube finding isn't set up on the server." }, { status: 500 });
  const code = process.env.ACCESS_CODE;
  if (code && req.headers.get("x-access-code")?.trim().toLowerCase() !== code.trim().toLowerCase()) {
    return Response.json({ error: "access-code" }, { status: 401 });
  }
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch {
    return Response.json({ error: "Bad request" }, { status: 400 });
  }

  try {
    const response = await client.beta.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(Result) },
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: body.image } },
            { type: "text", text: `This image is ${body.width} × ${body.height} pixels. List the unit's compartments.` },
          ],
        },
      ],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      return Response.json({ error: "Couldn't find the cubes in that photo." }, { status: 422 });
    }
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    const cubes = response.parsed_output.compartments
      .map((c) => ({
        x0: clamp(Math.min(c.x_start, c.x_end) / body.width),
        x1: clamp(Math.max(c.x_start, c.x_end) / body.width),
        y0: clamp(Math.min(c.y_start, c.y_end) / body.height),
        y1: clamp(Math.max(c.y_start, c.y_end) / body.height),
        hasRecords: c.has_records,
        contents: c.contents,
      }))
      // Drop slivers: a real compartment is at least 3% of the photo each way.
      .filter((c) => c.x1 - c.x0 > 0.03 && c.y1 - c.y0 > 0.03);
    return Response.json({ cubes });
  } catch (error) {
    if (error instanceof Anthropic.APIError) {
      console.error("Claude API error", error.status, error.message);
      return Response.json({ error: `Cube finding failed (${error.status}).` }, { status: 502 });
    }
    console.error(error);
    return Response.json({ error: "Cube finding failed." }, { status: 500 });
  }
}
