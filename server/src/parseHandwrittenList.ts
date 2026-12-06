import Anthropic from "@anthropic-ai/sdk";
import { AISLES, AISLE_GUIDANCE } from "./aisles.js";
import type { ParseHandwrittenListResponse } from "./types.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM_PROMPT = `You read photos of handwritten grocery/shopping lists for a grocery list app. The list may be on
paper, a sticky note, a whiteboard, or the back of an envelope, in any handwriting style, possibly with crossed-out
lines, checkmarks, doodles, or notes in the margins.

Return every item the person intends to buy, in the order written. For each item:
- name: a canonical singular display name the way a shopping list would show it, capitalized naturally (e.g.
  "Banana" not "bananas", "Egg" not "eggs", "Paper towels"). Expand obvious abbreviations ("OJ" -> "Orange juice",
  "PB" -> "Peanut butter"). Keep a variety, color, or brand the person wrote (e.g. "Red onion", "Greek yogurt").
- quantity: the number written for it, if any (e.g. "2 lemons" -> 2, "dozen eggs" -> 12, "1/2 lb" -> 0.5). If no
  amount is written, use null — do not guess one.
- unit: a unit only if one is written (lb, oz, g, kg, gallon, bag, box, can, jar, bottle, bunch, pack, etc.);
  otherwise null. For counted items like "2 lemons", unit is null and quantity is 2.
- note: any extra detail written next to the item that isn't the name or amount (e.g. "ripe", "for Sunday",
  "the big one"), or null.
- aisle: pick the SINGLE best match from this exact list (copy the string exactly):
${AISLES.map((a) => `  - "${a}"`).join("\n")}
${AISLE_GUIDANCE}
  Non-food household items (paper towels, soap, foil, batteries, etc.) go in "Other".
- confidence: "high" when the word is clearly legible. "low" when the handwriting is hard to read and you are
  making your best guess at the word — still include it, just mark it low so the person can double-check.

Skip lines that are crossed out or scribbled over, headings like "Groceries" or "Costco", dates, and anything that
is clearly not an item to buy. List each item once even if it's written twice. If the photo isn't a shopping list
or nothing is legible, return an empty items array.`;

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          quantity: { anyOf: [{ type: "number" }, { type: "null" }] },
          unit: { anyOf: [{ type: "string" }, { type: "null" }] },
          note: { anyOf: [{ type: "string" }, { type: "null" }] },
          aisle: { type: "string", enum: [...AISLES] },
          confidence: { type: "string", enum: ["high", "low"] },
        },
        required: ["name", "quantity", "unit", "note", "aisle", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

/** Reads a photo of a handwritten shopping list into structured items. Never touches the list
 * or saved recipes — the client shows the result for review before adding it. */
export async function parseHandwrittenListImage(
  base64Image: string,
  mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif"
): Promise<ParseHandwrittenListResponse> {
  // Thinking tokens count toward max_tokens, hence the headroom.
  const message = await anthropic.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: {
      effort: "medium",
      format: { type: "json_schema", schema: OUTPUT_SCHEMA },
    },
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: base64Image } },
          { type: "text", text: "Read the items on this handwritten grocery list." },
        ],
      },
    ],
  });

  if (message.stop_reason === "refusal") {
    throw new Error("The model declined to read this photo. Try another photo.");
  }
  const textBlock = message.content.find((block) => block.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    throw new Error("No text response from vision model");
  }

  let parsed: ParseHandwrittenListResponse;
  try {
    parsed = JSON.parse(textBlock.text);
  } catch {
    throw new Error(`Failed to parse model response as JSON: ${textBlock.text.slice(0, 500)}`);
  }
  if (!Array.isArray(parsed.items)) {
    throw new Error("Model response missing items array");
  }
  parsed.items = parsed.items.filter((item) => item.name.trim().length > 0);
  return parsed;
}
