export const AISLES = [
  "Produce",
  "Bread & Grains",
  "Bulk Foods (Nuts, Spices, etc.)",
  "Dry Foods (Pasta, Rice, Legumes)",
  "Breakfast & Cereal",
  "Cooking Oils & Nut Butters",
  "Baking",
  "Canned Foods",
  "Condiments & Sauces",
  "Meat & Seafood",
  "Deli",
  "International Foods",
  "Frozen Foods",
  "Dairy",
  "Beverages",
  "Other",
] as const;

export type Aisle = (typeof AISLES)[number];

// What one specific recipe added to a merged line, kept so that recipe's contribution can
// be precisely subtracted back out later instead of guessing at how to "un-merge" a
// combined quantity.
export interface ContributionEntry {
  recipeName: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
}

export interface Ingredient {
  id: string;
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
  aisle: Aisle;
  checked: boolean;
  sourceRecipes: string[];
  contributions: ContributionEntry[];
}

// The raw per-ingredient shape returned by the vision model, before it's merged into
// a running list (that merge step is what assigns an `id`, `checked`, `sourceRecipes`, etc).
export interface ParsedIngredient {
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
  aisle: string;
}

export interface ScanResponse {
  recipeName: string;
  cookbookName: string | null;
  pageNumber: string | null;
  ingredients: ParsedIngredient[];
  list: Ingredient[];
}

export interface MergeResponse {
  list: Ingredient[];
}

// A saved scan: the photo + what was read from it, kept around so the extracted list can
// be shown alongside the photo, and so it can be starred as a favorite and re-added later
// without re-scanning.
export interface Recipe {
  id: string;
  name: string;
  photoDataUrl: string;
  ingredients: ParsedIngredient[];
  favorite: boolean;
  createdAt: number;
  cookbookName?: string;
  pageNumber?: string;
}

// The name used for the synthetic "recipe" a manually-typed ingredient is attributed to,
// so it flows through the same merge/contribution/remove machinery as a scanned recipe.
export const MANUAL_ENTRY_SOURCE = "Manually added";

// The name used for the synthetic "recipe" an item moved from My Kitchen back to the grocery
// list is attributed to (see removeRecipeFromList/mergeIngredients machinery reuse).
export const RAN_OUT_SOURCE = "Ran out — from your kitchen";

// A single item tracked in "My Kitchen" — what's already in the fridge/pantry, kept separate
// from the grocery list so it can be checked against new recipes and moved back to the list
// when it runs out.
export interface KitchenItem {
  id: string;
  name: string;
  quantity: number | null;
  unit: string | null;
  aisle: Aisle;
  // Set only for items that came from a pantry-photo scan and weren't clearly readable —
  // absent for manually-added items or items added by checking something off the grocery list.
  confidence?: "high" | "low";
  addedAt: number;
}

export interface PantryScanItem {
  name: string;
  quantity: number | null;
  unit: string | null;
  aisle: string;
  confidence: "high" | "low";
}

export interface PantryScanResponse {
  items: PantryScanItem[];
}

// One item read off a photo of a handwritten shopping list (see /api/scan-list). "confidence"
// is "low" when the handwriting was hard to read and the name is a best guess.
export interface HandwrittenListScanItem {
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
  aisle: string;
  confidence: "high" | "low";
}

export interface HandwrittenListScanResponse {
  items: HandwrittenListScanItem[];
}

// An editable row on the "Check your list" review screen, before it's added to the grocery list.
export interface HandwrittenListReviewItem {
  id: string;
  name: string;
  quantity: number | null;
  unit: string | null;
  note: string | null;
  aisle: Aisle;
  confidence?: "high" | "low";
}

// A cached "what's in my kitchen" photo — stored as just its resized dataUrl so it survives
// reloads/navigation in localStorage without re-holding a Blob (which can't be persisted).
// Reconstructed into a Blob only at scan-submit time (see image.ts's dataUrlToBlob).
export interface PantryPhoto {
  id: string;
  dataUrl: string;
}
