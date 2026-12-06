import Anthropic from "@anthropic-ai/sdk";
import { AISLES, AISLE_GUIDANCE } from "./aisles.js";
import type { ParseRecipeResponse } from "./types.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM_PROMPT = `You are a precise recipe-ingredient extractor for a grocery list app.
You will be shown a photo of a cookbook page (or similar recipe source). Extract ONLY the ingredients list
(ignore instructions/method text, headnotes, and serving suggestions unless they name an ingredient).

For each ingredient, normalize it into:
- name: canonical singular display name (e.g. "Cucumber" not "cucumbers", "Egg" not "eggs"). Strip BOTH prep
  instructions (e.g. "diced", "finely chopped", "melted", "crushed") AND size descriptors (e.g. "large", "small",
  "medium") out of the name and put any worth keeping in "note" instead — so "2 large yellow onions, diced" becomes
  name "Yellow onion", note "diced". This matters because the app matches ingredients across different recipes by
  name to merge them into one shopping-list line, and a stray leftover word like "large" or "diced" on only one
  recipe's mention of an ingredient can stop it from combining with the same ingredient in another recipe. Preserve
  a meaningfully different variety or color when the recipe names one (e.g. keep "Yellow onion", "Red onion", "Green
  onion" as written rather than flattening them all to "Onion") — these are genuinely different things to buy, so
  they should stay distinct on the shopping list rather than getting merged together.
- quantity: a single number if expressible (e.g. 2, 0.5, 1.5). If a range is given (e.g. "2-3 cloves garlic"), use the
  higher number. If no sensible single number exists (e.g. "salt to taste", "a pinch"), use null.
- unit: a standard unit abbreviation/word if the recipe uses one for volume/weight (cup, tbsp, tsp, oz, lb, g, kg, ml, l).
  For countable whole items (e.g. "2 cucumbers", "3 eggs"), set unit to null and put the count in quantity.
- note: any qualifier worth keeping (e.g. "to taste", "diced", "room temperature", "ripe"), or null if none.
- aisle: pick the SINGLE best match from this exact list (copy the string exactly):
${AISLES.map((a) => `  - "${a}"`).join("\n")}
${AISLE_GUIDANCE}

Also return recipeName: a short human name for the recipe/dish (from the page title/heading if visible, otherwise a
reasonable short description like "Page recipe" or infer from the ingredients, e.g. "Chicken stir-fry").

Also look for the cookbook's title and the page number, if either is visibly printed on the page (e.g. a running
header/footer with the book's name, a page number in a corner, cover/spine text caught in the same frame). Return
them as cookbookName and pageNumber (pageNumber as a string, e.g. "236"). If either isn't visible or legible, use
null for it rather than guessing — the user will be asked to confirm whatever you do return, so only report values
you actually see printed.

Respond with ONLY valid JSON matching this exact shape, no markdown fences, no commentary:
{
  "recipeName": string,
  "cookbookName": string | null,
  "pageNumber": string | null,
  "ingredients": [
    { "name": string, "quantity": number | null, "unit": string | null, "note": string | null, "aisle": string }
  ]
}`;

export async function parseRecipeImage(
  base64Image: string,
  mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif"
): Promise<ParseRecipeResponse> {
  // claude-sonnet-4-5 was retired 2026-11-30. Thinking tokens count toward max_tokens, hence the headroom.
  const message = await anthropic.beta.messages.create({
    model: "claude-opus-5-5",
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium" },
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: mediaType,
              data: base64Image,
            },
          },
          {
            type: "text",
            text: "Extract the ingredient list from this recipe photo as JSON per the system instructions.",
          },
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

  let raw = textBlock.text.trim();
  // Strip accidental markdown code fences just in case.
  if (raw.startsWith("```")) {
    raw = raw.replace(/^```(json)?/i, "").replace(/```$/, "").trim();
  }

  let parsed: ParseRecipeResponse;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse model response as JSON: ${raw.slice(0, 500)}`);
  }

  if (!parsed.ingredients || !Array.isArray(parsed.ingredients)) {
    throw new Error("Model response missing ingredients array");
  }

  // Defensive defaults in case the model omits these fields entirely.
  if (parsed.cookbookName === undefined) parsed.cookbookName = null;
  if (parsed.pageNumber === undefined) parsed.pageNumber = null;

  return parsed;
}
