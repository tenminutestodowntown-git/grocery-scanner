import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { AISLES, MANUAL_ENTRY_SOURCE, RAN_OUT_SOURCE } from "./types";
import type { Aisle, HandwrittenListReviewItem, Ingredient, KitchenItem, PantryPhoto, Recipe } from "./types";
import {
  loadList,
  saveList,
  loadRecipes,
  saveRecipes,
  loadKitchen,
  saveKitchen,
  loadPantryPhotos,
  savePantryPhotos,
} from "./storage";
import {
  scanRecipePhoto,
  scanPantryPhotos,
  scanHandwrittenList,
  mergeRecipeIntoList,
  removeRecipeFromList as removeRecipeFromListApi,
  categorizeItemName,
} from "./api";
import { shareOrCopyList, downloadListAsText } from "./export";
import { resizeImage, dataUrlToBlob } from "./image";

type Status =
  | { kind: "idle" }
  | { kind: "scanning" }
  | { kind: "error"; message: string }
  | { kind: "done"; recipeName: string; cookbookName?: string | null; pageNumber?: string | null };
type RecipeFilter = "all" | "favorites";
type View = "home" | "list" | "recipes" | "kitchen" | "kitchenScan" | "kitchenReview" | "listReview" | "help";

function formatQuantity(item: { quantity: number | null; unit: string | null }): string {
  const parts: string[] = [];
  if (item.quantity !== null) parts.push(String(item.quantity));
  if (item.unit) parts.push(item.unit);
  return parts.join(" ");
}

// The grocery list view just needs "how many to grab" — the unit (cups, oz, etc.) is dropped
// there since it isn't useful while shopping and was cluttering the line. Recipe cards still
// use formatQuantity() above so the original extracted amounts stay visible for reference.
function formatListQuantity(item: { quantity: number | null }): string {
  return item.quantity !== null ? String(item.quantity) : "";
}

// A looser, client-side name match (vs. the server's fuller nameKey) used only for two
// lightweight lookups: flagging a grocery-list item that's already in My Kitchen, and
// avoiding duplicate My Kitchen entries when the same item gets added twice.
function simpleNameKey(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower.length > 3 && lower.endsWith("s") && !lower.endsWith("ss")) return lower.slice(0, -1);
  return lower;
}

// Words that name a "type" of item specific enough that two differently-named lines sharing
// one (e.g. "Chuck roast" and "Pot roast", or "Extra virgin olive oil" and "Olive oil") are
// very likely the same purchase for two different recipes, not two genuinely different things
// to buy — either because it's a bigger-ticket cut of meat/seafood, or because it's a pantry
// staple that typically comes in one bulk container shared across many recipes (flour, sugar,
// oils, spices, nuts, condiments, pickles, etc.) rather than being bought fresh per recipe.
// A shared "1 onion" across two recipes already just merges into one list line via nameKey, so
// this is only for the case where the vision model (correctly, per-recipe) kept two
// different-sounding names as separate lines. Keeps specific product families apart on purpose
// (separate "olive oil" / "vegetable oil" / "canola oil" entries, not one generic "oil") so two
// genuinely different oils don't get lumped together — the prompt only fires within a family.
const SHARED_ITEM_KEYWORDS = [
  // Meat & seafood cuts
  "roast",
  "chicken",
  "steak",
  "salmon",
  "shrimp",
  "pork",
  "turkey",
  "brisket",
  "ribs",
  "beef",
  "fish",
  "bacon",
  "sausage",
  "ham",
  "lamb",
  "tenderloin",
  "cod",
  "tilapia",
  "tuna",
  // Baking staples
  "flour",
  "sugar",
  "baking soda",
  "baking powder",
  "cornstarch",
  "vanilla",
  "yeast",
  "breadcrumbs",
  // Oils, sauces & condiments (each its own family — not a generic "oil"/"sauce")
  "olive oil",
  "vegetable oil",
  "canola oil",
  "avocado oil",
  "coconut oil",
  "sesame oil",
  "soy sauce",
  "vinegar",
  "honey",
  "maple syrup",
  "peanut butter",
  "almond butter",
  "mayonnaise",
  "mayo",
  "ketchup",
  "mustard",
  "salsa",
  "hot sauce",
  "jam",
  "jelly",
  "relish",
  "pickle",
  "pickles",
  // Bulk dry goods
  "rice",
  "pasta",
  "oats",
  "quinoa",
  "broth",
  "stock",
  // Spices (bought in bulk, used a pinch at a time)
  "cinnamon",
  "cumin",
  "paprika",
  "garlic powder",
  "onion powder",
  "chili powder",
  "salt",
  "pepper",
  // Nuts (kept specific so almonds don't get lumped in with cashews)
  "almonds",
  "walnuts",
  "cashews",
  "peanuts",
  "pecans",
  "pistachios",
];

function sharedItemKeyword(name: string): string | null {
  const lower = name.toLowerCase();
  for (const w of SHARED_ITEM_KEYWORDS) {
    if (lower.includes(w)) return w;
  }
  return null;
}

type SharedItemCandidate = { a: Ingredient; b: Ingredient; keyword: string; pairKey: string };

/** Finds every pair of list lines (not already dismissed) that share the same specific "family"
 * keyword — a likely case of the same thing getting bought twice because two recipes named it
 * slightly differently. Returns all of them so they can be reviewed together in one prompt. */
function findAllSharedItemDuplicateCandidates(items: Ingredient[], dismissed: Set<string>): SharedItemCandidate[] {
  const candidates: SharedItemCandidate[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (a.name.trim().toLowerCase() === b.name.trim().toLowerCase()) continue; // already the same line
      const kwA = sharedItemKeyword(a.name);
      const kwB = sharedItemKeyword(b.name);
      if (kwA && kwA === kwB) {
        const pairKey = [a.id, b.id].sort().join("::");
        if (!dismissed.has(pairKey)) candidates.push({ a, b, keyword: kwA, pairKey });
      }
    }
  }
  return candidates;
}

/** Folds two distinct list lines into one — used when the user says two differently-named
 * items are really the same purchase shared across recipes. Sums the quantity only when the
 * units already match (rather than guessing at a conversion); otherwise keeps the first line's
 * amount and notes the second's name so nothing is silently lost. */
function combineTwoIngredients(a: Ingredient, b: Ingredient): Ingredient {
  const sameUnit = a.unit === b.unit;
  const quantity = sameUnit && a.quantity !== null && b.quantity !== null ? a.quantity + b.quantity : a.quantity ?? b.quantity;
  const unit = sameUnit ? a.unit : a.unit ?? b.unit;
  const noteBits = [a.note, b.note !== a.note ? `also "${b.name}"` : null].filter((n): n is string => !!n);
  return {
    ...a,
    quantity,
    unit,
    note: noteBits.length > 0 ? noteBits.join("; ") : null,
    sourceRecipes: Array.from(new Set([...a.sourceRecipes, ...b.sourceRecipes])),
    contributions: [...a.contributions, ...b.contributions],
  };
}

// Aisles treated as "multi-use pantry staples" for the "Made this recipe" feature — things
// like oil, spices, and bulk baking supplies get used a little at a time across many recipes,
// so making one recipe shouldn't wipe them out of My Kitchen. Everything else (produce, canned
// goods, meat, dairy, frozen, etc.) is treated as used up when the recipe is made.
const KITCHEN_KEEP_AISLES = new Set<string>(["Cooking Oils & Nut Butters", "Baking", "Bulk Foods (Nuts, Spices, etc.)"]);

// Aisle guesses for manually-typed names, shared by both add forms and kept for the session so
// re-typing the same item (or adding it to both the list and My Kitchen) doesn't re-ask the server.
const aisleGuessCache = new Map<string, Promise<Aisle>>();

function guessAisle(name: string): Promise<Aisle> {
  const key = name.trim().toLowerCase();
  let guess = aisleGuessCache.get(key);
  if (!guess) {
    guess = categorizeItemName(key).catch(() => {
      aisleGuessCache.delete(key); // don't cache a failure — let the next try hit the server again
      return "Other" as Aisle;
    });
    aisleGuessCache.set(key, guess);
  }
  return guess;
}

// How long "Add" will wait on an in-flight aisle guess before giving up and using "Other".
const AISLE_GUESS_SUBMIT_WAIT_MS = 1500;

/** Auto-fills a manual add form's aisle from the typed name: guesses after a short pause in
 * typing (or right away on blur) so it's usually resolved before "Add" is tapped. Once the user
 * picks an aisle themselves, their choice sticks and no further guesses overwrite it. */
function useAutoAisle(name: string, setAisle: (aisle: Aisle) => void) {
  const [userPicked, setUserPicked] = useState(false);
  const [guessing, setGuessing] = useState(false);
  const latestName = useRef(name);
  latestName.current = name;
  const userPickedRef = useRef(userPicked);
  userPickedRef.current = userPicked;

  function runGuess(forName: string): Promise<Aisle> {
    const trimmed = forName.trim();
    if (!trimmed) return Promise.resolve("Other");
    setGuessing(true);
    return guessAisle(trimmed).then((aisle) => {
      // Ignore a stale answer for a name the user has since changed.
      if (latestName.current.trim() === trimmed) {
        setGuessing(false);
        if (!userPickedRef.current) setAisle(aisle);
      }
      return aisle;
    });
  }

  useEffect(() => {
    if (userPicked) return;
    if (!name.trim()) {
      setGuessing(false);
      return;
    }
    const timer = setTimeout(() => runGuess(name), 500);
    return () => clearTimeout(timer);
    // runGuess only reads refs + stable setters, so it's safe to leave out of the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, userPicked]);

  return {
    guessing: guessing && !userPicked,
    onNameBlur: () => {
      if (!userPicked) runGuess(name);
    },
    onAisleChange: (aisle: Aisle) => {
      setUserPicked(true);
      setAisle(aisle);
    },
    /** The aisle to save with: the user's pick if they made one, otherwise the guess (waiting
     * briefly if it's still in flight), falling back to "Other" so the add is never blocked.
     * `lateGuess` is set when that fallback was used, so the caller can re-sort the saved item
     * once the real guess arrives. */
    aisleForSubmit: async (current: Aisle): Promise<{ aisle: Aisle; lateGuess: Promise<Aisle> | null }> => {
      if (userPickedRef.current || !name.trim()) return { aisle: current, lateGuess: null };
      const guess = guessAisle(name);
      const timedOut = Symbol();
      const first = await Promise.race([
        guess,
        new Promise<typeof timedOut>((resolve) => setTimeout(() => resolve(timedOut), AISLE_GUESS_SUBMIT_WAIT_MS)),
      ]);
      return first === timedOut ? { aisle: "Other", lateGuess: guess } : { aisle: first, lateGuess: null };
    },
    reset: () => {
      setUserPicked(false);
      setGuessing(false);
    },
  };
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

// --- inline icons (Page to Plate brand set: rounded 24px-grid strokes) ---
type IconProps = { color?: string; size?: number; strokeWidth?: number };

function IconCart({ color = "currentColor", size = 18, strokeWidth = 1.7 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 5h2.2l1.6 10a2 2 0 0 0 2 1.7h7.9a2 2 0 0 0 2-1.6L20.2 8H6" />
      <circle cx="9.3" cy="20" r="1.3" fill={color} stroke="none" />
      <circle cx="16.8" cy="20" r="1.3" fill={color} stroke="none" />
    </svg>
  );
}
/** Open book; `pageLines` adds the short text strokes used on the "Your Recipes" shortcut. */
function IconBook({ color = "currentColor", size = 18, strokeWidth = 1.7, pageLines = false }: IconProps & { pageLines?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 6.5C10.2 5 7.6 4.5 3.5 4.8v13.4c4.1-.3 6.7.2 8.5 1.8 1.8-1.6 4.4-2.1 8.5-1.8V4.8C16.4 4.5 13.8 5 12 6.5z" />
      <path d="M12 6.5V20" />
      {pageLines && <path d="M6 8.6h3.6M6 11.4h3.6M6 14.2h2.6M14.4 8.6H18M14.4 11.4H18M14.4 14.2h2.6" strokeWidth={strokeWidth * 0.8} />}
    </svg>
  );
}
function IconStar({ color = "currentColor", size = 18, strokeWidth = 1.6, filled = false }: IconProps & { filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={filled ? color : "none"} stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round">
      <path d="M12 3l2.6 5.9 6.4.6-4.8 4.3 1.4 6.3L12 16.9 6.4 20.1l1.4-6.3-4.8-4.3 6.4-.6L12 3z" />
    </svg>
  );
}
function IconChevronRight({ color = "var(--muted-2)", size = 14 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}
function IconChevronLeft({ color = "currentColor", size = 22 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}
function IconChevronUp({ color = "currentColor", size = 14 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 15l6-6 6 6" />
    </svg>
  );
}
/** Corner-bracket viewfinder with a lens — the brand's "snap a photo" mark. */
function IconCamera({ color = "currentColor", size = 21, strokeWidth = 1.8 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 8V5.5a2 2 0 0 1 2-2H8M16 3.5h2.5a2 2 0 0 1 2 2V8M20.5 16v2.5a2 2 0 0 1-2 2H16M8 20.5H5.5a2 2 0 0 1-2-2V16" />
      <circle cx="12" cy="12" r="3.6" />
    </svg>
  );
}
function IconNote({ color = "currentColor", size = 18 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 3h9l3 3v15H6z" />
      <path d="M15 3v3h3M8.5 12h7M8.5 15.5h7M8.5 8.5h4" />
    </svg>
  );
}
function IconReminder({ color = "currentColor", size = 18 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth="1.6">
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <path d="M8 12l2.5 2.5L16 9" />
    </svg>
  );
}
/** Rounded fridge body with a shelf line and two door-handle ticks. */
function IconFridge({ color = "currentColor", size = 18, strokeWidth = 1.7 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="2.5" width="14" height="19" rx="2.6" />
      <line x1="5" y1="9.5" x2="19" y2="9.5" />
      <line x1="8.2" y1="5.2" x2="8.2" y2="7.2" />
      <line x1="8.2" y1="12.2" x2="8.2" y2="15" />
    </svg>
  );
}
function IconTip({ color = "currentColor", size = 18 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 18h6M10 21h4" />
      <path d="M12 3a6 6 0 0 0-3.5 10.9c.5.4.8 1 .8 1.6V16h5.4v-.5c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z" />
    </svg>
  );
}
function IconHelp({ color = "currentColor", size = 18, strokeWidth = 2 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 9a3 3 0 1 1 4.2 2.75c-.75.33-1.2 1.07-1.2 1.88V14.5" />
      <circle cx="12" cy="18.3" r="0.6" fill={color} />
    </svg>
  );
}
function IconPlus({ color = "currentColor", size = 10, strokeWidth = 3.2 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round">
      <path d="M12 4v16M4 12h16" />
    </svg>
  );
}
/** The small "✕" used inside every circular remove button. */
function IconX({ color = "currentColor", size = 10, strokeWidth = 2.4 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
function IconPeople({ color = "currentColor", size = 26, strokeWidth = 1.6 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3 19.5c.6-3.3 3-5.2 6-5.2s5.4 1.9 6 5.2" />
      <circle cx="16.8" cy="9.3" r="2.5" />
      <path d="M16.2 14.4c2.5.1 4.3 1.8 4.8 4.6" />
    </svg>
  );
}
function IconMoon({ color = "currentColor", size = 24, strokeWidth = 1.6 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
    </svg>
  );
}

/** "Pageto" (handwritten) + "Plate" (bold sans), set tight together. */
function Wordmark({ small = false }: { small?: boolean }) {
  return (
    <span className={`wordmark${small ? " wordmark-small" : ""}`} aria-label="Page to Plate">
      <span className="wordmark-hand">Pageto</span>
      <span className="wordmark-bold">Plate</span>
    </span>
  );
}

/** Book icon with the circular "needed by N recipes" count in its top-right corner. */
function SharedRecipeBadge({ count, iconSize = 32 }: { count: number; iconSize?: number }) {
  return (
    <span className="shared-recipe-badge" title={`Needed by ${count} recipes`}>
      <IconBook color="var(--icon-shared)" size={iconSize} strokeWidth={1.5} />
      <span className="shared-recipe-count">{count}</span>
    </span>
  );
}

/** Cart with a separate dark "+" corner badge — the "ran out, add it back" mark. */
function RanOutMark({ size = 26 }: { size?: number }) {
  return (
    <>
      <IconCart color="var(--icon-cart)" size={size} strokeWidth={1.6} />
      <span className="ran-out-plus">
        <IconPlus color="#ffffff" />
      </span>
    </>
  );
}

/** Edge-fade hints for a horizontally scrolling rail: true on a side when there's more to scroll. */
function useScrollFades(deps: unknown[]) {
  const ref = useRef<HTMLDivElement>(null);
  const [fades, setFades] = useState({ left: false, right: false });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setFades((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useEffect(() => {
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { ref, fades, onScroll: update };
}

export default function App() {
  const [list, setList] = useState<Ingredient[]>(() => loadList());
  const [recipes, setRecipes] = useState<Recipe[]>(() => loadRecipes());
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [recipeFilter, setRecipeFilter] = useState<RecipeFilter>("all");
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [view, setView] = useState<View>("home");
  // Help & Settings "Dark mode" switch — UI-only for now; real theming is a future task.
  const [darkModePreview, setDarkModePreview] = useState(false);
  // A "ran out" restock whose background save failed — shown inline on My Kitchen with a Retry.
  const [restockError, setRestockError] = useState<{ item: KitchenItem; message: string } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [recipeChips, setRecipeChips] = useState<Set<string>>(new Set());
  const [addItemOpen, setAddItemOpen] = useState(false);
  const [manualName, setManualName] = useState("");
  const [manualQty, setManualQty] = useState("");
  const [manualUnit, setManualUnit] = useState("");
  const [manualAisle, setManualAisle] = useState<Aisle>("Other");
  const [dragY, setDragY] = useState(0);
  const dragStartY = useRef<number | null>(null);
  const dragging = useRef(false);
  const [kitchen, setKitchen] = useState<KitchenItem[]>(() => loadKitchen());
  const [pantryPhotos, setPantryPhotos] = useState<PantryPhoto[]>(() => loadPantryPhotos());
  const [pantryReview, setPantryReview] = useState<KitchenItem[]>([]);
  // Items read off a handwritten-list photo, shown on the "listReview" screen before adding.
  const [listPhotoReview, setListPhotoReview] = useState<HandwrittenListReviewItem[]>([]);
  const listPhotoInputRef = useRef<HTMLInputElement>(null);
  const pantryFileInputRef = useRef<HTMLInputElement>(null);
  const [addKitchenItemOpen, setAddKitchenItemOpen] = useState(false);
  const [manualKitchenName, setManualKitchenName] = useState("");
  const [manualKitchenQty, setManualKitchenQty] = useState("");
  const [manualKitchenUnit, setManualKitchenUnit] = useState("");
  const [manualKitchenAisle, setManualKitchenAisle] = useState<Aisle>("Other");
  const listAutoAisle = useAutoAisle(manualName, setManualAisle);
  const kitchenAutoAisle = useAutoAisle(manualKitchenName, setManualKitchenAisle);
  // Inline-edit drafts: while non-null, the matching row renders editable inputs instead of
  // static text. Kept as a single draft object (not per-row state) since only one row is
  // ever edited at a time.
  const [listEditDraft, setListEditDraft] = useState<{ id: string; name: string; qty: string; unit: string } | null>(null);
  const [kitchenEditDraft, setKitchenEditDraft] = useState<{
    id: string;
    name: string;
    qty: string;
    unit: string;
    aisle: Aisle;
  } | null>(null);
  // Pairs of Meat & Seafood items (from different recipes) the user has already told us they
  // want to buy separately — remembered per session so the same prompt doesn't nag them again
  // right after they answer it once.
  const [dismissedSharedItemPairs, setDismissedSharedItemPairs] = useState<Set<string>>(new Set());
  // Rows in the open duplicate review that the user unticked ("keep separate"). Tracked as the
  // unchecked set so every new candidate row starts out checked by default.
  const [uncheckedSharedItemPairs, setUncheckedSharedItemPairs] = useState<Set<string>>(new Set());
  // Checking an item off doesn't remove it right away — it's marked checked and given a
  // 10s grace window (in case the tap was accidental) before it's actually dropped from the
  // list and tracked into My Kitchen. Unchecking within that window just undoes the check
  // as if nothing happened. Timers live in a ref (not state) since they're not rendered;
  // pendingRemovalIds is what drives the "removing in 10s" UI.
  const pendingRemovalTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [pendingRemovalIds, setPendingRemovalIds] = useState<Set<string>>(new Set());
  const listRef = useRef(list);

  useEffect(() => {
    saveList(list);
    listRef.current = list;
  }, [list]);

  // iOS Safari only applies :active (our tap press-in styles) once some touchstart listener exists.
  useEffect(() => {
    const noop = () => {};
    document.addEventListener("touchstart", noop, { passive: true });
    return () => document.removeEventListener("touchstart", noop);
  }, []);

  // Cancel any pending 10s removals if the app unmounts, so they can't fire against
  // state that no longer exists.
  useEffect(() => {
    return () => {
      pendingRemovalTimers.current.forEach((t) => clearTimeout(t));
      pendingRemovalTimers.current.clear();
    };
  }, []);

  useEffect(() => {
    saveRecipes(recipes);
  }, [recipes]);

  useEffect(() => {
    saveKitchen(kitchen);
  }, [kitchen]);

  useEffect(() => {
    savePantryPhotos(pantryPhotos);
  }, [pantryPhotos]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  async function handleFileChosen(file: File) {
    setStatus({ kind: "scanning" });
    try {
      const { blob, dataUrl } = await resizeImage(file);
      const result = await scanRecipePhoto(blob, list);
      setList(result.list);

      const recipe: Recipe = {
        id: newId(),
        name: result.recipeName,
        photoDataUrl: dataUrl,
        ingredients: result.ingredients,
        favorite: false,
        createdAt: Date.now(),
        cookbookName: result.cookbookName ?? undefined,
        pageNumber: result.pageNumber ?? undefined,
      };
      setRecipes((prev) => [recipe, ...prev]);

      setStatus({ kind: "done", recipeName: result.recipeName, cookbookName: result.cookbookName, pageNumber: result.pageNumber });
      setView("list");
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  function onFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) handleFileChosen(file);
    e.target.value = ""; // allow choosing the same file again later
  }

  function openScanner() {
    fileInputRef.current?.click();
  }

  function toggleChecked(id: string) {
    const target = list.find((item) => item.id === id);
    if (!target) return;

    if (!target.checked) {
      // Check it off right away for visual feedback, but hold off 10s before actually
      // dropping it from the list and tracking it into My Kitchen — long enough to catch
      // an accidental tap without the item just vanishing under your thumb.
      setList((prev) => prev.map((item) => (item.id === id ? { ...item, checked: true } : item)));
      setPendingRemovalIds((prev) => new Set(prev).add(id));

      const timer = setTimeout(() => {
        pendingRemovalTimers.current.delete(id);
        setPendingRemovalIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        const stillChecked = listRef.current.find((item) => item.id === id);
        if (!stillChecked) return; // already removed some other way
        addToKitchenFromItem(stillChecked);
        setList((prev) => prev.filter((item) => item.id !== id));
      }, 10000);
      pendingRemovalTimers.current.set(id, timer);
      return;
    }

    // Unchecking. If it's still within the grace window, cancel the pending removal —
    // nothing was ever committed to My Kitchen, so there's nothing to undo there.
    const pendingTimer = pendingRemovalTimers.current.get(id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingRemovalTimers.current.delete(id);
      setPendingRemovalIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setList((prev) => prev.map((item) => (item.id === id ? { ...item, checked: false } : item)));
      return;
    }

    // No pending timer (shouldn't normally happen — a fully-checked item should already have
    // been removed by then) — fall back to the old undo-the-kitchen-tracking behavior.
    removeFromKitchenByName(target.name);
    setList((prev) => prev.map((item) => (item.id === id ? { ...item, checked: false } : item)));
  }

  function removeFromKitchenByName(name: string) {
    const key = simpleNameKey(name);
    setKitchen((prev) => prev.filter((k) => simpleNameKey(k.name) !== key));
  }

  function addToKitchenFromItem(item: Ingredient) {
    setKitchen((prev) => {
      const key = simpleNameKey(item.name);
      if (prev.some((k) => simpleNameKey(k.name) === key)) return prev; // already tracked
      return [...prev, { id: newId(), name: item.name, quantity: item.quantity, unit: item.unit, aisle: item.aisle, addedAt: Date.now() }];
    });
  }

  function cancelPendingRemoval(id: string) {
    const timer = pendingRemovalTimers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      pendingRemovalTimers.current.delete(id);
    }
    setPendingRemovalIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  function removeItem(id: string) {
    cancelPendingRemoval(id);
    setList((prev) => prev.filter((item) => item.id !== id));
  }

  function clearChecked() {
    // Treat this like the 10s grace window resolving early: whatever's checked right now
    // gets tracked into My Kitchen (same as if the timer had simply run out) and dropped.
    const checkedItems = list.filter((item) => item.checked);
    checkedItems.forEach((item) => {
      cancelPendingRemoval(item.id);
      addToKitchenFromItem(item);
    });
    setList((prev) => prev.filter((item) => !item.checked));
  }

  function clearAll() {
    if (list.length === 0) return;
    if (confirm("Clear the whole list? This can't be undone.")) {
      pendingRemovalTimers.current.forEach((t) => clearTimeout(t));
      pendingRemovalTimers.current.clear();
      setPendingRemovalIds(new Set());
      setList([]);
    }
  }

  async function handleShare() {
    // Respects whichever recipe chips are active — sharing should only include what's
    // currently shown, not every recipe on the list regardless of filter.
    if (displayedList.length === 0) return;
    const outcome = await shareOrCopyList(displayedList);
    setToast(outcome === "shared" ? "Shared!" : "Copied to clipboard");
  }

  function handleDownload() {
    if (displayedList.length === 0) return;
    downloadListAsText(displayedList);
  }

  function toggleFavorite(id: string) {
    setRecipes((prev) => prev.map((r) => (r.id === id ? { ...r, favorite: !r.favorite } : r)));
  }

  function deleteRecipe(id: string) {
    setRecipes((prev) => prev.filter((r) => r.id !== id));
  }

  // "Made this recipe" — you've now used up whatever it called for, so clear the smaller,
  // single-use items (veggies, canned goods, meat, etc.) out of My Kitchen. Multi-use pantry
  // staples (oil, spices, bulk baking supplies — see KITCHEN_KEEP_AISLES) are left alone since
  // making one recipe barely dents those.
  function markRecipeMade(recipe: Recipe) {
    const keysToClear = new Set(
      recipe.ingredients.filter((ing) => !KITCHEN_KEEP_AISLES.has(ing.aisle)).map((ing) => simpleNameKey(ing.name))
    );
    if (keysToClear.size === 0) {
      setToast(`"${recipe.name}" only used pantry staples — nothing to clear`);
      return;
    }
    let clearedCount = 0;
    setKitchen((prev) =>
      prev.filter((item) => {
        const keep = !keysToClear.has(simpleNameKey(item.name));
        if (!keep) clearedCount++;
        return keep;
      })
    );
    setToast(clearedCount > 0 ? `Cleared ${clearedCount} used-up item${clearedCount === 1 ? "" : "s"} from My Kitchen` : `Nothing from "${recipe.name}" was in My Kitchen`);
  }

  function toggleExpand(id: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function addRecipeToList(recipe: Recipe) {
    setStatus({ kind: "scanning" });
    try {
      const result = await mergeRecipeIntoList(recipe.ingredients, recipe.name, list);
      setList(result.list);
      setStatus({ kind: "idle" });
      setToast(`Added "${recipe.name}" to your list`);
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  async function handleManualAdd() {
    const name = manualName.trim();
    if (!name) return;
    setStatus({ kind: "scanning" });
    try {
      const qty = manualQty.trim() ? Number(manualQty.trim()) : null;
      const { aisle, lateGuess } = await listAutoAisle.aisleForSubmit(manualAisle);
      const result = await mergeRecipeIntoList(
        [{ name, quantity: Number.isFinite(qty) ? qty : null, unit: manualUnit.trim() || null, note: null, aisle }],
        MANUAL_ENTRY_SOURCE,
        list
      );
      setList(result.list);
      // Saved as "Other" because the guess was slow — move it once the guess lands, unless
      // it's been re-sorted by hand in the meantime. (Hooked up after setList above so the
      // merged list can't overwrite the correction.)
      lateGuess?.then((late) => {
        if (late === "Other") return;
        const key = simpleNameKey(name);
        setList((prev) => prev.map((i) => (simpleNameKey(i.name) === key && i.aisle === "Other" ? { ...i, aisle: late } : i)));
      });
      setStatus({ kind: "idle" });
      setToast(`Added "${name}"`);
      setManualName("");
      setManualQty("");
      setManualUnit("");
      setManualAisle("Other");
      listAutoAisle.reset();
      setAddItemOpen(false);
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  // ---- Handwritten list photo: read it, review the items, then add them as manual entries.
  // No recipe is saved; the items join the list the same way "+ Add item" does.
  function openListPhotoScanner() {
    listPhotoInputRef.current?.click();
  }

  async function handleListPhotoChosen(file: File) {
    setStatus({ kind: "scanning" });
    try {
      const { blob } = await resizeImage(file);
      const result = await scanHandwrittenList(blob);
      setListPhotoReview(
        result.items.map((item) => ({
          id: newId(),
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
          note: item.note,
          aisle: (AISLES as readonly string[]).includes(item.aisle) ? (item.aisle as Aisle) : "Other",
          confidence: item.confidence,
        }))
      );
      setStatus({ kind: "idle" });
      setView("listReview");
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Couldn't read that list" });
    }
  }

  function onListPhotoInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) handleListPhotoChosen(file);
    e.target.value = "";
  }

  function updateListPhotoReviewItem(id: string, patch: Partial<HandwrittenListReviewItem>) {
    setListPhotoReview((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }

  function removeListPhotoReviewItem(id: string) {
    setListPhotoReview((prev) => prev.filter((item) => item.id !== id));
  }

  function addListPhotoReviewBlank() {
    setListPhotoReview((prev) => [...prev, { id: newId(), name: "", quantity: null, unit: null, note: null, aisle: "Other" }]);
  }

  function cancelListPhotoReview() {
    setListPhotoReview([]);
    setStatus({ kind: "idle" });
    goTo("list");
  }

  async function saveListPhotoReview() {
    const items = listPhotoReview.filter((item) => item.name.trim());
    if (items.length === 0) return;
    setStatus({ kind: "scanning" });
    try {
      const result = await mergeRecipeIntoList(
        items.map((item) => ({
          name: item.name.trim(),
          quantity: item.quantity !== null && Number.isFinite(item.quantity) ? item.quantity : null,
          unit: item.unit,
          note: item.note,
          aisle: item.aisle,
        })),
        MANUAL_ENTRY_SOURCE,
        list
      );
      setList(result.list);
      setListPhotoReview([]);
      setStatus({ kind: "idle" });
      setToast(`Added ${items.length} item${items.length === 1 ? "" : "s"} to your list`);
      goTo("list");
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  function updateRecipeMeta(id: string, field: "cookbookName" | "pageNumber", value: string) {
    setRecipes((prev) => prev.map((r) => (r.id === id ? { ...r, [field]: value } : r)));
  }

  function toggleRecipeChip(name: string) {
    setRecipeChips((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  async function removeRecipeFromCurrentList(recipe: Recipe) {
    setStatus({ kind: "scanning" });
    try {
      const result = await removeRecipeFromListApi(recipe.name, list);
      setList(result.list);
      setStatus({ kind: "idle" });
      setToast(`Removed "${recipe.name}" from your list`);
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  // Same as above, but by name only — used by the recipe-chip "x" in the list view, where we
  // have the chip's recipe name but not necessarily a saved Recipe object (manual entries and
  // "ran out" additions are recipe-shaped too, but aren't in `recipes`).
  async function removeRecipeByName(name: string) {
    setStatus({ kind: "scanning" });
    try {
      const result = await removeRecipeFromListApi(name, list);
      setList(result.list);
      setRecipeChips((prev) => {
        if (!prev.has(name)) return prev;
        const next = new Set(prev);
        next.delete(name);
        return next;
      });
      setStatus({ kind: "idle" });
      setToast(`Removed "${name}" from your list`);
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  function openPantryScanner() {
    pantryFileInputRef.current?.click();
  }

  async function onPantryFileChosen(file: File) {
    try {
      const { dataUrl } = await resizeImage(file);
      setPantryPhotos((prev) => [...prev, { id: newId(), dataUrl }]);
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Couldn't read that photo" });
    }
  }

  function onPantryFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) onPantryFileChosen(file);
    e.target.value = "";
  }

  function removePantryPhoto(id: string) {
    setPantryPhotos((prev) => prev.filter((p) => p.id !== id));
  }

  async function submitPantryScan() {
    if (pantryPhotos.length === 0) return;
    setStatus({ kind: "scanning" });
    try {
      const result = await scanPantryPhotos(pantryPhotos.map((p) => dataUrlToBlob(p.dataUrl)));
      setPantryReview(
        result.items.map((item) => ({
          id: newId(),
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
          aisle: (AISLES as readonly string[]).includes(item.aisle) ? (item.aisle as Aisle) : "Other",
          confidence: item.confidence,
          addedAt: Date.now(),
        }))
      );
      // The photos have now served their purpose — clear the cache so they don't stick
      // around after being scanned (they stay cached, though, if the user navigates away
      // without scanning, or cancels here without saving — see cancelKitchenReview).
      setPantryPhotos([]);
      setStatus({ kind: "idle" });
      setView("kitchenReview");
    } catch (err) {
      setStatus({ kind: "error", message: err instanceof Error ? err.message : "Something went wrong" });
    }
  }

  function updatePantryReviewItem(id: string, field: "name" | "quantity", value: string | number | null) {
    setPantryReview((prev) => prev.map((item) => (item.id === id ? { ...item, [field]: value } : item)));
  }

  function removePantryReviewItem(id: string) {
    setPantryReview((prev) => prev.filter((item) => item.id !== id));
  }

  function addPantryReviewBlank() {
    setPantryReview((prev) => [...prev, { id: newId(), name: "", quantity: null, unit: null, aisle: AISLES[0], addedAt: Date.now() }]);
  }

  function cancelKitchenReview() {
    setPantryPhotos([]);
    setPantryReview([]);
    goTo("kitchen");
  }

  function saveKitchenReview() {
    const validItems = pantryReview.filter((item) => item.name.trim());
    setKitchen((prev) => {
      const next = [...prev];
      for (const item of validItems) {
        const key = simpleNameKey(item.name);
        const existingIdx = next.findIndex((k) => simpleNameKey(k.name) === key);
        if (existingIdx >= 0) {
          next[existingIdx] = {
            ...next[existingIdx],
            quantity: item.quantity ?? next[existingIdx].quantity,
            unit: item.unit ?? next[existingIdx].unit,
            confidence: item.confidence,
            addedAt: Date.now(),
          };
        } else {
          next.push({ ...item, name: item.name.trim() });
        }
      }
      return next;
    });
    setPantryPhotos([]);
    setPantryReview([]);
    setToast("Saved to My Kitchen");
    goTo("kitchen");
  }

  async function handleManualKitchenAdd() {
    const name = manualKitchenName.trim();
    if (!name) return;
    const qtyNum = manualKitchenQty.trim() ? Number(manualKitchenQty.trim()) : null;
    const quantity = qtyNum !== null && Number.isFinite(qtyNum) ? qtyNum : null;
    const unit = manualKitchenUnit.trim() || null;
    const { aisle, lateGuess } = await kitchenAutoAisle.aisleForSubmit(manualKitchenAisle);
    // Saved as "Other" because the guess was slow — move it once the guess lands, unless
    // it's been re-sorted by hand in the meantime.
    lateGuess?.then((late) => {
      if (late === "Other") return;
      const key = simpleNameKey(name);
      setKitchen((prev) => prev.map((k) => (simpleNameKey(k.name) === key && k.aisle === "Other" ? { ...k, aisle: late } : k)));
    });

    setKitchen((prev) => {
      const key = simpleNameKey(name);
      const existingIdx = prev.findIndex((k) => simpleNameKey(k.name) === key);
      if (existingIdx >= 0) {
        // Already tracked — combine rather than creating a duplicate row, same spirit as
        // the grocery-list merge logic (sum when the unit matches, otherwise just top up
        // the quantity/unit with whatever was just entered).
        const next = [...prev];
        const existing = next[existingIdx];
        const sameUnit = existing.unit === unit;
        const combinedQty =
          sameUnit && existing.quantity !== null && quantity !== null ? existing.quantity + quantity : quantity ?? existing.quantity;
        next[existingIdx] = { ...existing, quantity: combinedQty, unit: unit ?? existing.unit, addedAt: Date.now() };
        return next;
      }
      return [...prev, { id: newId(), name, quantity, unit, aisle, addedAt: Date.now() }];
    });

    setToast(`Added "${name}" to My Kitchen`);
    setManualKitchenName("");
    setManualKitchenQty("");
    setManualKitchenUnit("");
    setManualKitchenAisle("Other");
    kitchenAutoAisle.reset();
    setAddKitchenItemOpen(false);
  }

  function startEditListItem(item: Ingredient) {
    setListEditDraft({ id: item.id, name: item.name, qty: item.quantity !== null ? String(item.quantity) : "", unit: item.unit ?? "" });
  }

  function cancelEditListItem() {
    setListEditDraft(null);
  }

  function saveEditListItem() {
    if (!listEditDraft) return;
    const trimmedName = listEditDraft.name.trim();
    if (!trimmedName) return;
    const qtyNum = listEditDraft.qty.trim() ? Number(listEditDraft.qty.trim()) : null;
    setList((prev) =>
      prev.map((item) =>
        item.id === listEditDraft.id
          ? { ...item, name: trimmedName, quantity: qtyNum !== null && Number.isFinite(qtyNum) ? qtyNum : null, unit: listEditDraft.unit.trim() || null }
          : item
      )
    );
    setListEditDraft(null);
  }

  function startEditKitchenItem(item: KitchenItem) {
    setKitchenEditDraft({
      id: item.id,
      name: item.name,
      qty: item.quantity !== null ? String(item.quantity) : "",
      unit: item.unit ?? "",
      aisle: item.aisle,
    });
  }

  function cancelEditKitchenItem() {
    setKitchenEditDraft(null);
  }

  function saveEditKitchenItem() {
    if (!kitchenEditDraft) return;
    const trimmedName = kitchenEditDraft.name.trim();
    if (!trimmedName) return;
    const qtyNum = kitchenEditDraft.qty.trim() ? Number(kitchenEditDraft.qty.trim()) : null;
    setKitchen((prev) =>
      prev.map((item) =>
        item.id === kitchenEditDraft.id
          ? {
              ...item,
              name: trimmedName,
              quantity: qtyNum !== null && Number.isFinite(qtyNum) ? qtyNum : null,
              unit: kitchenEditDraft.unit.trim() || null,
              aisle: kitchenEditDraft.aisle,
            }
          : item
      )
    );
    setKitchenEditDraft(null);
  }

  function clearKitchen() {
    if (kitchen.length === 0) return;
    if (confirm("Clear everything from My Kitchen? This can't be undone.")) {
      setKitchen([]);
    }
  }

  function deleteKitchenItem(id: string) {
    setKitchen((prev) => prev.filter((item) => item.id !== id));
  }

  // "Ran out" restocks are applied to the screen instantly, then confirmed by the server's merge in
  // the background. Each in-flight restock remembers what it changed so the server call can be made
  // against the list as it was *before* the optimistic edit (no double-counting), and so a failure
  // can be undone. Requests run one at a time so rapid taps don't overwrite each other's results.
  type PendingRestock = { item: KitchenItem; provisionalId: string | null; originalLine: Ingredient | null };
  const pendingRestocks = useRef(new Map<string, PendingRestock>());
  const restockQueue = useRef<Promise<void>>(Promise.resolve());

  function commitList(next: Ingredient[]) {
    listRef.current = next; // keep reads in the same tick (rapid taps) in sync before the effect runs
    setList(next);
  }

  /** The list as the server should see it: every pending restock's optimistic edit undone. */
  function listWithoutPendingRestocks(current: Ingredient[]): Ingredient[] {
    const provisional = new Set<string>();
    const originals = new Map<string, Ingredient>();
    for (const p of pendingRestocks.current.values()) {
      if (p.provisionalId) provisional.add(p.provisionalId);
      if (p.originalLine) originals.set(p.originalLine.id, p.originalLine);
    }
    return current
      .filter((i) => !provisional.has(i.id))
      .map((i) => {
        const original = originals.get(i.id);
        return original ? { ...original, checked: i.checked } : i;
      });
  }

  function moveKitchenItemToList(item: KitchenItem) {
    const requestId = newId();
    const current = listRef.current;
    const key = simpleNameKey(item.name);
    const match = current.find((i) => simpleNameKey(i.name) === key && !i.id.startsWith("pending-"));
    const contribution = { recipeName: RAN_OUT_SOURCE, quantity: item.quantity, unit: item.unit, note: null };

    // 1. Instant: drop it from My Kitchen and show it on the list (bumping an existing line, or a
    //    provisional new one) before any network round-trip.
    let optimistic: Ingredient[];
    let pending: PendingRestock;
    if (match) {
      const sameUnit = match.unit === item.unit;
      const quantity = sameUnit && match.quantity !== null && item.quantity !== null ? match.quantity + item.quantity : match.quantity;
      const bumped: Ingredient = {
        ...match,
        quantity,
        checked: false,
        sourceRecipes: Array.from(new Set([...match.sourceRecipes, RAN_OUT_SOURCE])),
        contributions: [...match.contributions, contribution],
      };
      optimistic = current.map((i) => (i.id === match.id ? bumped : i));
      pending = { item, provisionalId: null, originalLine: match };
    } else {
      const provisionalId = `pending-${requestId}`;
      optimistic = [
        ...current,
        {
          id: provisionalId,
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
          note: null,
          aisle: item.aisle,
          checked: false,
          sourceRecipes: [RAN_OUT_SOURCE],
          contributions: [contribution],
        },
      ];
      pending = { item, provisionalId, originalLine: null };
    }
    pendingRestocks.current.set(requestId, pending);
    commitList(optimistic);
    setKitchen((prev) => prev.filter((k) => k.id !== item.id));
    setRestockError(null);
    setToast(`Added "${item.name}" to your grocery list`);

    // 2. Background: let the server do the real merge, then swap its result in for the guess.
    restockQueue.current = restockQueue.current.then(async () => {
      // Base = the list with every still-pending optimistic edit (this one included) undone.
      const base = listWithoutPendingRestocks(listRef.current);
      try {
        const result = await mergeRecipeIntoList(
          [{ name: item.name, quantity: item.quantity, unit: item.unit, note: null, aisle: item.aisle }],
          RAN_OUT_SOURCE,
          base
        );
        const baseIds = new Set(base.map((i) => i.id));
        const resultById = new Map(result.list.map((i) => [i.id, i]));
        const addedLines = result.list.filter((i) => !baseIds.has(i.id));
        // Swap the server's version in for our guess, against the *latest* list so anything the
        // user did in the meantime (checking items off, other restocks) is kept.
        const reconciled: Ingredient[] = [];
        for (const line of listRef.current) {
          if (line.id === pending.provisionalId) {
            reconciled.push(...addedLines.map((a) => ({ ...a, checked: line.checked })));
          } else if (line.id === pending.originalLine?.id) {
            const confirmed = resultById.get(line.id);
            reconciled.push(confirmed ? { ...confirmed, checked: line.checked } : line);
          } else {
            reconciled.push(line);
          }
        }
        // We guessed it would merge into an existing line but the server's stricter matching made a
        // new one instead — show that new line too. (A provisional line the user already removed
        // stays removed, since its replacement is only placed where the provisional line still is.)
        if (pending.originalLine) reconciled.push(...addedLines);
        pendingRestocks.current.delete(requestId);
        commitList(reconciled);
      } catch (err) {
        pendingRestocks.current.delete(requestId);
        // Roll back: take the line edit off the list and put the item back in My Kitchen.
        const latest = listRef.current;
        commitList(
          latest
            .filter((l) => l.id !== pending.provisionalId)
            .map((l) => (pending.originalLine && l.id === pending.originalLine.id ? { ...pending.originalLine, checked: l.checked } : l))
        );
        setKitchen((prev) => (prev.some((k) => k.id === item.id) ? prev : [...prev, item]));
        setRestockError({ item, message: err instanceof Error ? err.message : "Something went wrong" });
      }
    });
  }

  const totalCount = list.length;
  const checkedCount = list.filter((i) => i.checked).length;
  const visibleRecipes = recipeFilter === "favorites" ? recipes.filter((r) => r.favorite) : recipes;
  const recipeNamesInList = new Set(list.flatMap((item) => item.sourceRecipes));
  const favoriteCount = recipes.filter((r) => r.favorite).length;
  const pillLabel = totalCount === 0 ? "Empty" : `${totalCount} item${totalCount === 1 ? "" : "s"}`;
  const recipeNamesInCurrentList = Array.from(new Set(list.flatMap((item) => item.sourceRecipes))).sort();
  // Edge fades on the recipe-chip rail; re-measured whenever the screen or the set of chips changes.
  const { ref: chipRailRef, fades: chipRailFades, onScroll: onChipRailScroll } = useScrollFades([
    view,
    recipeNamesInCurrentList.join("|"),
  ]);
  const displayedList = recipeChips.size === 0 ? list : list.filter((item) => item.sourceRecipes.some((n) => recipeChips.has(n)));
  const kitchenKeySet = new Set(kitchen.map((k) => simpleNameKey(k.name)));
  // Recomputed from the list on every render, so any change that introduces a new pair (a scan,
  // a manual add, a "ran out" move) shows up as another row in the same open review.
  const sharedItemCandidates = findAllSharedItemDuplicateCandidates(list, dismissedSharedItemPairs);

  /** Applies the whole duplicate review in one go: checked pairs get combined, unchecked pairs
   * are dismissed for the session. Checked pairs that overlap (e.g. three olive oils → A+B, A+C,
   * B+C) are grouped so each connected group folds into a single line. */
  function resolveSharedItemDuplicates() {
    const parent = new Map<string, string>();
    const find = (id: string): string => {
      while (parent.has(id) && parent.get(id) !== id) id = parent.get(id)!;
      return id;
    };
    const toDismiss: string[] = [];
    for (const c of sharedItemCandidates) {
      if (uncheckedSharedItemPairs.has(c.pairKey)) {
        toDismiss.push(c.pairKey);
        continue;
      }
      if (!parent.has(c.a.id)) parent.set(c.a.id, c.a.id);
      if (!parent.has(c.b.id)) parent.set(c.b.id, c.b.id);
      parent.set(find(c.b.id), find(c.a.id));
    }

    const groups = new Map<string, string[]>();
    for (const id of parent.keys()) {
      const root = find(id);
      groups.set(root, [...(groups.get(root) ?? []), id]);
    }

    if (groups.size > 0) {
      setList((prev) => {
        const mergedAway = new Set<string>();
        const replacements = new Map<string, Ingredient>();
        for (const ids of groups.values()) {
          // Fold in list order so the earliest line's name/unit wins, same as the old one-pair flow.
          const members = prev.filter((i) => ids.includes(i.id));
          if (members.length < 2) continue;
          const combined = members.slice(1).reduce((acc, item) => combineTwoIngredients(acc, item), members[0]);
          replacements.set(members[0].id, combined);
          members.slice(1).forEach((m) => mergedAway.add(m.id));
        }
        return prev.filter((i) => !mergedAway.has(i.id)).map((i) => replacements.get(i.id) ?? i);
      });
    }
    if (toDismiss.length > 0) setDismissedSharedItemPairs((prev) => new Set([...prev, ...toDismiss]));
    setUncheckedSharedItemPairs(new Set());

    const combinedCount = Array.from(groups.values()).filter((ids) => ids.length > 1).length;
    if (combinedCount > 0) setToast(`Combined ${combinedCount} duplicate${combinedCount === 1 ? "" : "s"}`);
  }

  function toggleSharedItemPair(pairKey: string) {
    setUncheckedSharedItemPairs((prev) => {
      const next = new Set(prev);
      if (next.has(pairKey)) next.delete(pairKey);
      else next.add(pairKey);
      return next;
    });
  }

  // Help & Settings can be opened from Home or the Grocery List; its back button returns there.
  const helpReturnView = useRef<View>("home");

  function goTo(v: View) {
    if (v === "help" && view !== "help") helpReturnView.current = view;
    setView(v);
    setSheetOpen(false);
  }

  function closeSheet() {
    setSheetOpen(false);
    setDragY(0);
  }

  // Lets the Quick Access sheet be dragged down and dismissed with a swipe, instead of
  // only being closeable by tapping the dark overlay behind it.
  function handleSheetTouchStart(e: React.TouchEvent) {
    dragStartY.current = e.touches[0].clientY;
    dragging.current = true;
  }

  function handleSheetTouchMove(e: React.TouchEvent) {
    if (!dragging.current || dragStartY.current === null) return;
    const delta = e.touches[0].clientY - dragStartY.current;
    if (delta > 0) setDragY(delta);
  }

  function handleSheetTouchEnd() {
    if (dragging.current && dragY > 80) {
      closeSheet();
    } else {
      setDragY(0);
    }
    dragging.current = false;
    dragStartY.current = null;
  }

  // Manual "+ Add item" form for the Grocery List, shown from both the populated and empty list.
  const listManualAddCard = addItemOpen && (
    <div className="manual-add-card">
      <input
        className="manual-input manual-input-name"
        placeholder="Ingredient name"
        value={manualName}
        onChange={(e) => setManualName(e.target.value)}
        onBlur={listAutoAisle.onNameBlur}
        autoFocus
      />
      <input
        className="manual-input manual-input-qty"
        placeholder="Qty"
        inputMode="decimal"
        value={manualQty}
        onChange={(e) => setManualQty(e.target.value)}
      />
      <input
        className="manual-input manual-input-unit"
        placeholder="Unit"
        value={manualUnit}
        onChange={(e) => setManualUnit(e.target.value)}
      />
      <select
        className="manual-input manual-input-aisle"
        value={manualAisle}
        onChange={(e) => listAutoAisle.onAisleChange(e.target.value as Aisle)}
      >
        {AISLES.map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </select>
      {listAutoAisle.guessing && <div className="manual-aisle-hint">Picking an aisle…</div>}
      <div className="manual-add-actions">
        <button className="secondary-button" onClick={() => setAddItemOpen(false)}>
          Cancel
        </button>
        <button className="secondary-button primary-ish" onClick={handleManualAdd} disabled={!manualName.trim()}>
          Add
        </button>
      </div>
    </div>
  );

  return (
    <div className="app">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={onFileInputChange}
        style={{ display: "none" }}
      />
      <input
        ref={pantryFileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={onPantryFileInputChange}
        style={{ display: "none" }}
      />
      <input
        ref={listPhotoInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={onListPhotoInputChange}
        style={{ display: "none" }}
      />

      {/* ---------------- HOME ---------------- */}
      {view === "home" && (
        <div className="screen">
          <header className="home-header">
            <div className="home-header-top">
              <h1>
                <Wordmark />
              </h1>
              <button className="circle-icon-button" onClick={() => goTo("help")} aria-label="Help & Settings">
                <IconHelp />
              </button>
            </div>
            <div className="tagline">
              SNAP <span className="tagline-sep">▸</span> SHOP <span className="tagline-sep">▸</span> COOK
            </div>
            <p className="subtitle">Snap a recipe photo, get an organized shopping list.</p>
          </header>

          <button className="cta-card" onClick={openScanner} disabled={status.kind === "scanning"}>
            <span className="cta-icon-badge">
              <IconCamera color="#FAF9F6" size={32} strokeWidth={1.6} />
            </span>
            <span className="cta-text">
              <span className="cta-title">{status.kind === "scanning" ? "Working…" : "What's cooking?"}</span>
              <span className="cta-subtitle">
                {status.kind === "scanning" ? "Reading your recipe photo…" : "Tap to add a recipe photo"}
              </span>
            </span>
            <IconChevronRight color="#C9C6BC" size={16} />
          </button>

          {status.kind === "error" && <p className="error-text">{status.message}</p>}
          {status.kind === "done" && (
            <>
              <p className="success-text">Added ingredients from "{status.recipeName}"</p>
              {(status.cookbookName || status.pageNumber) && (
                <p className="cookbook-confirm-text">
                  We noticed this is from the cookbook "{status.cookbookName ?? "?"}" and the recipe is on page "
                  {status.pageNumber ?? "?"}" — look correct? You can fix it on the recipe card.
                </p>
              )}
            </>
          )}

          <button className="pantry-cta" onClick={() => goTo("kitchenScan")} disabled={status.kind === "scanning"}>
            <span className="pantry-cta-icon">
              <IconBook color="var(--accent-deep)" size={27} strokeWidth={1.6} />
            </span>
            <span className="pantry-cta-text">
              <span className="pantry-cta-title">What's in my kitchen?</span>
              <span className="pantry-cta-subtitle">Snap your shelves so we don't double up</span>
            </span>
            <IconChevronRight color="#8FB5A6" />
          </button>

          <div className="shortcuts-label">SHORTCUTS</div>
          <div className="shortcuts-card">
            <button className="shortcut-row" onClick={() => goTo("list")}>
              <span className="icon-strip" style={{ background: "var(--strip-mint)" }}>
                <IconCart color="var(--accent-deep)" size={30} strokeWidth={1.6} />
              </span>
              <span className="shortcut-text">
                <span className="shortcut-title">Current List</span>
                <span className="shortcut-sub">{totalCount === 0 ? "No items yet" : `${checkedCount} / ${totalCount} picked up`}</span>
              </span>
              <IconChevronRight />
            </button>
            <button
              className="shortcut-row"
              onClick={() => {
                setRecipeFilter("all");
                goTo("recipes");
              }}
            >
              <span className="icon-strip" style={{ background: "var(--strip-stone)" }}>
                <IconBook color="var(--text)" size={32} strokeWidth={1.5} pageLines />
              </span>
              <span className="shortcut-text">
                <span className="shortcut-title">Your Recipes</span>
                <span className="shortcut-sub">{recipes.length === 0 ? "None saved yet" : `${recipes.length} saved`}</span>
              </span>
              <IconChevronRight />
            </button>
            <button
              className="shortcut-row"
              onClick={() => {
                setRecipeFilter("favorites");
                goTo("recipes");
              }}
            >
              <span className="icon-strip" style={{ background: "var(--strip-honey)" }}>
                <IconStar color="var(--icon-star)" size={30} filled />
              </span>
              <span className="shortcut-text">
                <span className="shortcut-title">Favorites</span>
                <span className="shortcut-sub">{favoriteCount === 0 ? "None starred yet" : `${favoriteCount} starred`}</span>
              </span>
              <IconChevronRight />
            </button>
            <button className="shortcut-row" onClick={() => goTo("kitchen")}>
              <span className="icon-strip" style={{ background: "var(--strip-sand)" }}>
                <IconFridge color="var(--icon-kitchen)" size={30} strokeWidth={1.6} />
              </span>
              <span className="shortcut-text">
                <span className="shortcut-title">My Kitchen</span>
                <span className="shortcut-sub">
                  {kitchen.length === 0 ? "Nothing tracked yet" : `${kitchen.length} item${kitchen.length === 1 ? "" : "s"} on hand`}
                </span>
              </span>
              <IconChevronRight />
            </button>
          </div>

          <div className="tip-card">
            <IconTip color="var(--tip-icon)" size={20} />
            <span>Ingredients from multiple recipes merge automatically — no duplicate entries to clean up.</span>
          </div>
        </div>
      )}

      {/* ---------------- GROCERY LIST ---------------- */}
      {view === "list" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={() => goTo("home")} aria-label="Back home">
              <IconChevronLeft />
            </button>
            <h1>
              <Wordmark small />
            </h1>
            <div className="header-pills">
              <button
                className="pill-chip"
                onClick={() => {
                  setRecipeFilter("all");
                  goTo("recipes");
                }}
              >
                <IconBook size={17} /> Recipes
              </button>
              <button className="circle-icon-button" onClick={() => goTo("help")} aria-label="Help & Settings">
                <IconHelp />
              </button>
            </div>
          </header>

          <div className="add-pill-row">
            <button className="add-another-pill" onClick={openScanner} disabled={status.kind === "scanning"}>
              <IconCamera color="var(--accent)" />
              {status.kind === "scanning" ? "Working…" : "Add another recipe"}
            </button>
            <button className="add-another-pill" onClick={openListPhotoScanner} disabled={status.kind === "scanning"}>
              <IconNote color="var(--accent)" />
              Snap a handwritten list
            </button>
          </div>

          {status.kind === "error" && <p className="error-text">{status.message}</p>}
          {status.kind === "done" && (
            <>
              <p className="success-text">Added ingredients from "{status.recipeName}"</p>
              {(status.cookbookName || status.pageNumber) && (
                <p className="cookbook-confirm-text">
                  We noticed this is from the cookbook "{status.cookbookName ?? "?"}" and the recipe is on page "
                  {status.pageNumber ?? "?"}" — look correct? You can fix it on the recipe card.
                </p>
              )}
            </>
          )}

          {totalCount > 0 ? (
            <>
              <div className="list-toolbar">
                <span className="progress-text">
                  {checkedCount} / {totalCount} picked up
                </span>
                <button onClick={handleShare} className="secondary-button">
                  Share
                </button>
              </div>
              <div className="list-subtoolbar">
                <button onClick={() => setAddItemOpen((v) => !v)} className="secondary-button small">
                  + Add item
                </button>
                <button onClick={handleDownload} className="secondary-button small">
                  .txt
                </button>
                {checkedCount > 0 && (
                  <button onClick={clearChecked} className="secondary-button small">
                    Clear checked
                  </button>
                )}
                <button onClick={clearAll} className="secondary-button small danger">
                  Clear all
                </button>
              </div>

              {listManualAddCard}

              {recipeNamesInCurrentList.length > 0 && (
                <div
                  className={`recipe-chip-rail${chipRailFades.left ? " fade-left" : ""}${chipRailFades.right ? " fade-right" : ""}`}
                >
                  <div className="recipe-chip-row" ref={chipRailRef} onScroll={onChipRailScroll}>
                    <button
                      className={`recipe-chip ${recipeChips.size === 0 ? "recipe-chip-active" : ""}`}
                      onClick={() => setRecipeChips(new Set())}
                    >
                      All
                    </button>
                    {recipeNamesInCurrentList.map((name) => (
                      <span key={name} className="recipe-chip-wrap">
                        <button
                          className={`recipe-chip ${recipeChips.has(name) ? "recipe-chip-active" : ""}`}
                          onClick={() => toggleRecipeChip(name)}
                        >
                          {name}
                        </button>
                        <button
                          className="remove-circle"
                          onClick={() => removeRecipeByName(name)}
                          aria-label={`Clear "${name}" from your list`}
                          title={`Not shopping for "${name}" this week — clear its items`}
                        >
                          <IconX />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="grocery-list">
                {AISLES.map((aisle) => {
                  const items = displayedList.filter((i) => i.aisle === aisle);
                  if (items.length === 0) return null;
                  return (
                    <section key={aisle} className="aisle-section">
                      <h2 className="aisle-title">{aisle}</h2>
                      <ul className="item-list">
                        {items.map((item) =>
                          listEditDraft?.id === item.id ? (
                            <li key={item.id} className="item-row item-row-editing">
                              <div className="inline-edit-form">
                                <input
                                  className="manual-input manual-input-name"
                                  value={listEditDraft.name}
                                  onChange={(e) => setListEditDraft({ ...listEditDraft, name: e.target.value })}
                                  autoFocus
                                />
                                <input
                                  className="manual-input manual-input-qty"
                                  placeholder="Qty"
                                  inputMode="decimal"
                                  value={listEditDraft.qty}
                                  onChange={(e) => setListEditDraft({ ...listEditDraft, qty: e.target.value })}
                                />
                                <input
                                  className="manual-input manual-input-unit"
                                  placeholder="Unit"
                                  value={listEditDraft.unit}
                                  onChange={(e) => setListEditDraft({ ...listEditDraft, unit: e.target.value })}
                                />
                                <div className="inline-edit-actions">
                                  <button className="secondary-button" onClick={cancelEditListItem}>
                                    Cancel
                                  </button>
                                  <button className="secondary-button primary-ish" onClick={saveEditListItem} disabled={!listEditDraft.name.trim()}>
                                    Save
                                  </button>
                                </div>
                              </div>
                            </li>
                          ) : (
                            <li
                              key={item.id}
                              className={`item-row ${item.checked ? "checked" : ""} ${
                                pendingRemovalIds.has(item.id) ? "pending-removal" : ""
                              }`}
                            >
                              <label className="item-label">
                                <input type="checkbox" checked={item.checked} onChange={() => toggleChecked(item.id)} />
                                <span className="item-text">
                                  <span className="item-line">
                                    <span className="item-name">{item.name}</span>
                                    {formatListQuantity(item) && <span className="item-qty"> — {formatListQuantity(item)}</span>}
                                    {item.note && <span className="item-note"> ({item.note})</span>}
                                  </span>
                                  <span className="item-source">{item.sourceRecipes.join(", ")}</span>
                                  {pendingRemovalIds.has(item.id) && (
                                    <span className="pending-removal-note">Removing in 10s — uncheck to keep it</span>
                                  )}
                                </span>
                              </label>
                              <div className="item-row-actions">
                                {item.sourceRecipes.length > 1 && <SharedRecipeBadge count={item.sourceRecipes.length} />}
                                {kitchenKeySet.has(simpleNameKey(item.name)) && (
                                  <span className="kitchen-badge" title="In your kitchen — check the amount">
                                    <IconFridge color="var(--icon-kitchen)" size={30} strokeWidth={1.6} />
                                  </span>
                                )}
                                {!pendingRemovalIds.has(item.id) && (
                                  <button className="edit-button" onClick={() => startEditListItem(item)} aria-label={`Edit ${item.name}`}>
                                    ✎
                                  </button>
                                )}
                                <button className="remove-circle" onClick={() => removeItem(item.id)} aria-label={`Remove ${item.name}`}>
                                  <IconX />
                                </button>
                              </div>
                            </li>
                          )
                        )}
                      </ul>
                    </section>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="empty-state">
                <p>No items yet. Take a photo of a recipe's ingredient list to get started, or add items by hand.</p>
                {!addItemOpen && (
                  <button onClick={() => setAddItemOpen(true)} className="secondary-button">
                    + Add item
                  </button>
                )}
              </div>
              {listManualAddCard}
            </>
          )}
        </div>
      )}

      {/* ---------------- RECIPES / FAVORITES ---------------- */}
      {view === "recipes" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={() => goTo("home")} aria-label="Back home">
              <IconChevronLeft />
            </button>
            <h1>Your recipes</h1>
            <button className="add-new-pill" onClick={() => goTo("home")}>
              + Add New
            </button>
          </header>

          <div className="filter-chips">
            <button className={`chip ${recipeFilter === "all" ? "chip-active" : ""}`} onClick={() => setRecipeFilter("all")}>
              All
            </button>
            <button
              className={`chip ${recipeFilter === "favorites" ? "chip-active" : ""}`}
              onClick={() => setRecipeFilter("favorites")}
            >
              <IconStar color={recipeFilter === "favorites" ? "#fff" : "#666"} filled={recipeFilter === "favorites"} /> Favorites
            </button>
          </div>

          {visibleRecipes.length === 0 && (
            <p className="empty-state small">
              {recipeFilter === "favorites"
                ? "No favorites yet — tap the star on a recipe to save it here."
                : "No recipes yet — scan one from the home screen to get started."}
            </p>
          )}

          <div className="recipe-cards">
            {visibleRecipes.map((recipe) => {
              const isCollapsed = collapsedIds.has(recipe.id);
              const isInList = recipeNamesInList.has(recipe.name);
              return (
                <div key={recipe.id} className="recipe-card">
                  <div className="recipe-card-heading">
                    <h3 className="recipe-name">{recipe.name}</h3>
                    <button
                      className="star-button"
                      onClick={() => toggleFavorite(recipe.id)}
                      aria-label={recipe.favorite ? "Unfavorite" : "Favorite"}
                    >
                      <IconStar color="#d9a441" filled={recipe.favorite} />
                    </button>
                  </div>

                  <img src={recipe.photoDataUrl} alt={recipe.name} className="recipe-photo" />

                  <div className="recipe-source-row">
                    <input
                      className="recipe-source-input"
                      placeholder="Cookbook name"
                      value={recipe.cookbookName ?? ""}
                      onChange={(e) => updateRecipeMeta(recipe.id, "cookbookName", e.target.value)}
                    />
                    <input
                      className="recipe-source-input recipe-source-input-page"
                      placeholder="Page #"
                      value={recipe.pageNumber ?? ""}
                      onChange={(e) => updateRecipeMeta(recipe.id, "pageNumber", e.target.value)}
                    />
                  </div>

                  <div className="recipe-card-footer">
                    <span className="recipe-meta">
                      {recipe.ingredients.length} ingredients{isInList ? " · in your list" : ""}
                    </span>
                    <div className="recipe-card-actions">
                      {isInList ? (
                        <button className="secondary-button danger" onClick={() => removeRecipeFromCurrentList(recipe)}>
                          Remove from list
                        </button>
                      ) : (
                        <button className="secondary-button" onClick={() => addRecipeToList(recipe)}>
                          Add to list
                        </button>
                      )}
                      <button
                        className="secondary-button primary-ish"
                        onClick={() => markRecipeMade(recipe)}
                        title="Clears this recipe's used-up items (produce, canned goods, etc.) from My Kitchen — keeps staples like oil and spices"
                      >
                        Made this recipe
                      </button>
                      <button className="secondary-button danger" onClick={() => deleteRecipe(recipe.id)}>
                        Delete recipe
                      </button>
                    </div>
                  </div>

                  <button className="toggle-expand" onClick={() => toggleExpand(recipe.id)}>
                    {isCollapsed ? "Show extracted ingredients ▾" : "Hide extracted ingredients ▴"}
                  </button>

                  {!isCollapsed && (
                    <ul className="extracted-list">
                      {recipe.ingredients.map((ing, idx) => (
                        <li key={idx} className="extracted-item">
                          <span className="item-name">{ing.name}</span>
                          {formatQuantity(ing) && <span className="item-qty"> — {formatQuantity(ing)}</span>}
                          {ing.note && <span className="item-note"> ({ing.note})</span>}
                          <span className="extracted-aisle"> · {ing.aisle}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ---------------- MY KITCHEN ---------------- */}
      {view === "kitchen" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={() => goTo("home")} aria-label="Back home">
              <IconChevronLeft />
            </button>
            <h1>My Kitchen</h1>
          </header>

          <p className="subtitle">What's already in your fridge and pantry, so recipes can flag what you don't need to buy.</p>

          {restockError && (
            <div className="inline-error" role="alert">
              <span>
                Couldn't add "{restockError.item.name}" to your list — it's back in My Kitchen. ({restockError.message})
              </span>
              <span className="inline-error-actions">
                <button className="secondary-button small" onClick={() => moveKitchenItemToList(restockError.item)}>
                  Retry
                </button>
                <button className="remove-circle" onClick={() => setRestockError(null)} aria-label="Dismiss">
                  <IconX />
                </button>
              </span>
            </div>
          )}

          <div className="kitchen-toolbar">
            <button className="snap-button" onClick={() => goTo("kitchenScan")}>
              <IconCamera color="#ffffff" size={20} strokeWidth={1.8} /> Snap new pics
            </button>
            <button className="secondary-button" onClick={() => setAddKitchenItemOpen((v) => !v)}>
              + Add item
            </button>
            {kitchen.length > 0 && (
              <button className="secondary-button small danger kitchen-clear" onClick={clearKitchen}>
                Clear my kitchen
              </button>
            )}
          </div>

          {addKitchenItemOpen && (
            <div className="manual-add-card">
              <input
                className="manual-input manual-input-name"
                placeholder="Item name"
                value={manualKitchenName}
                onChange={(e) => setManualKitchenName(e.target.value)}
                onBlur={kitchenAutoAisle.onNameBlur}
                autoFocus
              />
              <input
                className="manual-input manual-input-qty"
                placeholder="Qty"
                inputMode="decimal"
                value={manualKitchenQty}
                onChange={(e) => setManualKitchenQty(e.target.value)}
              />
              <input
                className="manual-input manual-input-unit"
                placeholder="Unit"
                value={manualKitchenUnit}
                onChange={(e) => setManualKitchenUnit(e.target.value)}
              />
              <select
                className="manual-input manual-input-aisle"
                value={manualKitchenAisle}
                onChange={(e) => kitchenAutoAisle.onAisleChange(e.target.value as Aisle)}
              >
                {AISLES.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
              {kitchenAutoAisle.guessing && <div className="manual-aisle-hint">Picking an aisle…</div>}
              <div className="manual-add-actions">
                <button className="secondary-button" onClick={() => setAddKitchenItemOpen(false)}>
                  Cancel
                </button>
                <button className="secondary-button primary-ish" onClick={handleManualKitchenAdd} disabled={!manualKitchenName.trim()}>
                  Add
                </button>
              </div>
            </div>
          )}

          {kitchen.length === 0 ? (
            <div className="empty-state">
              <p>Nothing tracked yet. Snap a photo of your fridge or pantry and we'll keep a running list of what you've got.</p>
            </div>
          ) : (
            <div className="kitchen-list">
              {kitchen
                .slice()
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((item) =>
                  kitchenEditDraft?.id === item.id ? (
                    <div key={item.id} className="kitchen-row kitchen-row-editing">
                      <div className="inline-edit-form">
                        <input
                          className="manual-input manual-input-name"
                          value={kitchenEditDraft.name}
                          onChange={(e) => setKitchenEditDraft({ ...kitchenEditDraft, name: e.target.value })}
                          autoFocus
                        />
                        <input
                          className="manual-input manual-input-qty"
                          placeholder="Qty"
                          inputMode="decimal"
                          value={kitchenEditDraft.qty}
                          onChange={(e) => setKitchenEditDraft({ ...kitchenEditDraft, qty: e.target.value })}
                        />
                        <input
                          className="manual-input manual-input-unit"
                          placeholder="Unit"
                          value={kitchenEditDraft.unit}
                          onChange={(e) => setKitchenEditDraft({ ...kitchenEditDraft, unit: e.target.value })}
                        />
                        <select
                          className="manual-input manual-input-aisle"
                          value={kitchenEditDraft.aisle}
                          onChange={(e) => setKitchenEditDraft({ ...kitchenEditDraft, aisle: e.target.value as Aisle })}
                        >
                          {AISLES.map((a) => (
                            <option key={a} value={a}>
                              {a}
                            </option>
                          ))}
                        </select>
                        <div className="inline-edit-actions">
                          <button className="secondary-button" onClick={cancelEditKitchenItem}>
                            Cancel
                          </button>
                          <button
                            className="secondary-button primary-ish"
                            onClick={saveEditKitchenItem}
                            disabled={!kitchenEditDraft.name.trim()}
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div key={item.id} className="kitchen-row">
                      <div className="kitchen-row-text">
                        <span className="item-name">{item.name}</span>
                        {formatListQuantity(item) && <span className="item-qty"> — {formatListQuantity(item)}</span>}
                        {item.confidence === "low" && <span className="confidence-badge">best guess</span>}
                      </div>
                      <div className="kitchen-row-actions">
                        <button
                          className="ran-out-button"
                          onClick={() => moveKitchenItemToList(item)}
                          aria-label={`Ran out of ${item.name} — add it to the list`}
                          title="Ran out — add to list"
                        >
                          <RanOutMark />
                        </button>
                        <button className="edit-button" onClick={() => startEditKitchenItem(item)} aria-label={`Edit ${item.name}`}>
                          ✎
                        </button>
                        <button className="remove-circle" onClick={() => deleteKitchenItem(item.id)} aria-label={`Remove ${item.name}`}>
                          <IconX />
                        </button>
                      </div>
                    </div>
                  )
                )}
            </div>
          )}
        </div>
      )}

      {/* ---------------- KITCHEN PHOTO SCAN ---------------- */}
      {view === "kitchenScan" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={() => goTo("kitchen")} aria-label="Back">
              <IconChevronLeft />
            </button>
            <h1>What's in my kitchen?</h1>
          </header>

          <p className="subtitle">
            Snap a few photos — fridge, freezer, pantry shelf, wherever. They'll stay here until you scan them or
            remove them, so you won't have to retake them if you step away.
          </p>

          {pantryPhotos.length > 0 && (
            <div className="pantry-photo-strip">
              {pantryPhotos.map((p, idx) => (
                <div key={p.id} className="pantry-photo-thumb">
                  <img src={p.dataUrl} alt={`Kitchen photo ${idx + 1}`} />
                  <button className="pantry-photo-remove" onClick={() => removePantryPhoto(p.id)} aria-label="Remove photo">
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}

          <button className="add-another-pill" onClick={openPantryScanner} disabled={status.kind === "scanning"}>
            <IconCamera color="currentColor" />
            {pantryPhotos.length === 0 ? "Take a photo" : "Add another photo"}
          </button>

          {status.kind === "error" && <p className="error-text">{status.message}</p>}

          <div className="kitchen-scan-actions">
            <button className="secondary-button" onClick={() => goTo("kitchen")}>
              Cancel
            </button>
            <button
              className="secondary-button primary-ish"
              onClick={submitPantryScan}
              disabled={pantryPhotos.length === 0 || status.kind === "scanning"}
            >
              {status.kind === "scanning" ? "Looking…" : `Scan ${pantryPhotos.length} photo${pantryPhotos.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </div>
      )}

      {/* ---------------- KITCHEN SCAN REVIEW ---------------- */}
      {/* ---------------- HANDWRITTEN LIST REVIEW ---------------- */}
      {view === "listReview" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={cancelListPhotoReview} aria-label="Back">
              <IconChevronLeft />
            </button>
            <h1>Check your list</h1>
          </header>

          <p className="subtitle">Fix anything we misread, then add it to your Grocery List.</p>
          {status.kind === "error" && <p className="error-text">{status.message}</p>}

          <div className="kitchen-review-list">
            {listPhotoReview.length === 0 && (
              <p className="empty-state small">We couldn't read any items. Add them by hand below, or go back and try another photo.</p>
            )}
            {listPhotoReview.map((item) => (
              <div key={item.id} className="kitchen-review-row list-review-row">
                <input
                  className="manual-input manual-input-name"
                  placeholder="Item name"
                  value={item.name}
                  onChange={(e) => updateListPhotoReviewItem(item.id, { name: e.target.value })}
                />
                <input
                  className="manual-input manual-input-qty"
                  placeholder="Qty"
                  inputMode="decimal"
                  value={item.quantity ?? ""}
                  onChange={(e) => {
                    const v = e.target.value.trim();
                    updateListPhotoReviewItem(item.id, { quantity: v === "" ? null : Number(v) });
                  }}
                />
                <button className="remove-circle" onClick={() => removeListPhotoReviewItem(item.id)} aria-label={`Remove ${item.name || "item"}`}>
                  <IconX />
                </button>
                <div className="list-review-meta">
                  <select
                    className="manual-input manual-input-aisle"
                    value={item.aisle}
                    onChange={(e) => updateListPhotoReviewItem(item.id, { aisle: e.target.value as Aisle })}
                    aria-label={`Aisle for ${item.name || "item"}`}
                  >
                    {AISLES.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                  {item.unit && <span className="list-review-detail">{item.unit}</span>}
                  {item.note && <span className="list-review-detail">{item.note}</span>}
                  {item.confidence === "low" && <span className="confidence-badge">best guess</span>}
                </div>
              </div>
            ))}
          </div>

          <button className="secondary-button" onClick={addListPhotoReviewBlank}>
            + Add item
          </button>

          <div className="kitchen-scan-actions">
            <button className="secondary-button" onClick={cancelListPhotoReview}>
              Cancel
            </button>
            <button
              className="secondary-button primary-ish"
              onClick={saveListPhotoReview}
              disabled={status.kind === "scanning" || listPhotoReview.every((item) => !item.name.trim())}
            >
              {status.kind === "scanning" ? "Adding…" : "Add to Grocery List"}
            </button>
          </div>
        </div>
      )}

      {view === "kitchenReview" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={cancelKitchenReview} aria-label="Back">
              <IconChevronLeft />
            </button>
            <h1>Check what we found</h1>
          </header>

          <p className="subtitle">Fix anything we got wrong, then save it to My Kitchen.</p>

          <div className="kitchen-review-list">
            {pantryReview.length === 0 && (
              <p className="empty-state small">Nothing found — add items by hand below, or go back and snap another photo.</p>
            )}
            {pantryReview.map((item) => (
              <div key={item.id} className="kitchen-review-row">
                <input
                  className="manual-input manual-input-name"
                  placeholder="Item name"
                  value={item.name}
                  onChange={(e) => updatePantryReviewItem(item.id, "name", e.target.value)}
                />
                <input
                  className="manual-input manual-input-qty"
                  placeholder="Qty"
                  inputMode="decimal"
                  value={item.quantity ?? ""}
                  onChange={(e) => {
                    const v = e.target.value;
                    updatePantryReviewItem(item.id, "quantity", v.trim() === "" ? null : Number(v));
                  }}
                />
                {item.confidence === "low" && <span className="confidence-badge">best guess</span>}
                <button className="remove-circle" onClick={() => removePantryReviewItem(item.id)} aria-label={`Remove ${item.name || "item"}`}>
                  <IconX />
                </button>
              </div>
            ))}
          </div>

          <button className="secondary-button" onClick={addPantryReviewBlank}>
            + Add item
          </button>

          <div className="kitchen-scan-actions">
            <button className="secondary-button" onClick={cancelKitchenReview}>
              Cancel
            </button>
            <button
              className="secondary-button primary-ish"
              onClick={saveKitchenReview}
              disabled={pantryReview.every((item) => !item.name.trim())}
            >
              Save to My Kitchen
            </button>
          </div>
        </div>
      )}

      {/* ---------------- HELP & SETTINGS ---------------- */}
      {view === "help" && (
        <div className="screen">
          <header className="page-header">
            <button className="back-link" onClick={() => goTo(helpReturnView.current)} aria-label="Back">
              <IconChevronLeft />
            </button>
            <h1>Help &amp; Settings</h1>
          </header>

          <div className="settings-label">What the icons mean</div>
          <div className="settings-card">
            <div className="settings-row">
              <span className="icon-strip" style={{ background: "var(--strip-honey)" }}>
                <IconFridge color="var(--icon-kitchen)" size={28} strokeWidth={1.6} />
              </span>
              <span className="settings-text">
                <span className="settings-title">In your kitchen</span>
                <span className="settings-caption">Double-check the amount</span>
              </span>
            </div>
            <div className="settings-row">
              <span className="icon-strip" style={{ background: "var(--strip-slate)" }}>
                <SharedRecipeBadge count={2} iconSize={28} />
              </span>
              <span className="settings-text">
                <span className="settings-title">Shared recipe</span>
                <span className="settings-caption">Needed by more than one</span>
              </span>
            </div>
            <div className="settings-row">
              <span className="icon-strip" style={{ background: "var(--strip-stone)" }}>
                <span className="ran-out-icon">
                  <RanOutMark size={26} />
                </span>
              </span>
              <span className="settings-text">
                <span className="settings-title">Ran out</span>
                <span className="settings-caption">Tap to add back to the list</span>
              </span>
            </div>
          </div>

          <div className="settings-label">Family share</div>
          <div className="settings-card">
            <div className="settings-row">
              <span className="icon-strip" style={{ background: "var(--strip-mint)" }}>
                <IconPeople color="var(--accent-deep)" />
              </span>
              <span className="settings-text">
                <span className="settings-title">Share with family</span>
                <span className="settings-caption">Coming soon</span>
              </span>
            </div>
            <button className="settings-wide-button" disabled>
              Invite household members
            </button>
          </div>

          <div className="settings-label">Appearance</div>
          <div className="settings-card">
            <div className="settings-row">
              <span className="icon-strip" style={{ background: "var(--strip-stone)" }}>
                <IconMoon color="var(--text)" />
              </span>
              <span className="settings-text">
                <span className="settings-title">Dark mode</span>
              </span>
              <button
                className={`toggle-switch${darkModePreview ? " on" : ""}`}
                role="switch"
                aria-checked={darkModePreview}
                aria-label="Dark mode"
                onClick={() => setDarkModePreview((v) => !v)}
              >
                <span className="toggle-thumb" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------- FLOATING GROCERY-LIST PILL (every screen except the list itself) ---------------- */}
      {view !== "list" && (
        <div className="floating-pill">
          <button className="pill-segment-list" onClick={() => goTo("list")}>
            <IconCart color="var(--accent)" size={19} />
            <span className="pill-title">Grocery List</span>
            <span className="pill-status">· {pillLabel}</span>
          </button>
          <div className="pill-divider" />
          <button className="pill-segment-chevron" onClick={() => setSheetOpen(true)} aria-label="Quick access">
            <IconChevronUp color="#ffffff" />
          </button>
        </div>
      )}

      {/* ---------------- QUICK ACCESS SHEET ---------------- */}
      {sheetOpen && (
        <div className="sheet-overlay" onClick={closeSheet}>
          <div
            className="sheet"
            style={{ transform: `translateY(${dragY}px)`, transition: dragging.current ? "none" : "transform 0.2s ease" }}
            onClick={(e) => e.stopPropagation()}
            onTouchStart={handleSheetTouchStart}
            onTouchMove={handleSheetTouchMove}
            onTouchEnd={handleSheetTouchEnd}
          >
            <div className="sheet-handle" />
            <div className="sheet-title">Quick Access</div>
            <div className="sheet-subtitle">Jump to your list or recipes, or send this list elsewhere</div>

            <div className="sheet-section-label">Go to</div>
            <div className="sheet-nav-list">
              <button className="sheet-nav-row highlight" onClick={() => goTo("list")}>
                <IconCart color="var(--accent)" />
                <span className="sheet-nav-text">
                  Current List <span className="sheet-nav-sub">· {pillLabel}</span>
                </span>
                <IconChevronRight />
              </button>
              <button
                className="sheet-nav-row"
                onClick={() => {
                  setRecipeFilter("all");
                  goTo("recipes");
                }}
              >
                <IconBook color="currentColor" />
                <span className="sheet-nav-text">Your Recipes</span>
                <IconChevronRight />
              </button>
              <button
                className="sheet-nav-row"
                onClick={() => {
                  setRecipeFilter("favorites");
                  goTo("recipes");
                }}
              >
                <IconStar color="currentColor" />
                <span className="sheet-nav-text">Favorites</span>
                <IconChevronRight />
              </button>
            </div>

            <div className="sheet-section-label">Share list to</div>
            <div className="sheet-share-row">
              <button
                className="sheet-share-item"
                onClick={() => {
                  handleShare();
                  setSheetOpen(false);
                }}
                disabled={totalCount === 0}
              >
                <span className="sheet-share-icon">
                  <IconNote color="#5b6572" />
                </span>
                Share
              </button>
              <button
                className="sheet-share-item"
                onClick={() => {
                  handleDownload();
                  setSheetOpen(false);
                }}
                disabled={totalCount === 0}
              >
                <span className="sheet-share-icon">
                  <IconReminder color="#5b6572" />
                </span>
                .txt file
              </button>
            </div>

            <button className="sheet-cancel" onClick={closeSheet}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ---------------- SHARED-ITEM REVIEW (every likely-duplicate pair, reviewed in one pop-up) ---------------- */}
      {sharedItemCandidates.length > 0 && (
        <div className="sheet-overlay">
          <div className="shared-duplicate-modal" onClick={(e) => e.stopPropagation()}>
            <div className="shared-duplicate-title">Possible duplicate purchases</div>
            <p className="shared-duplicate-text">
              These items look like the same thing named differently. Checked pairs will be combined into one
              line; untick any you really want to buy separately.
            </p>
            <ul className="shared-duplicate-list">
              {sharedItemCandidates.map((c) => {
                const checked = !uncheckedSharedItemPairs.has(c.pairKey);
                return (
                  <li key={c.pairKey}>
                    <label className={`shared-duplicate-row${checked ? "" : " unchecked"}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleSharedItemPair(c.pairKey)} />
                      <span className="shared-duplicate-pair">
                        {[c.a, c.b].map((item) => (
                          <span key={item.id} className="shared-duplicate-item">
                            <span className="shared-duplicate-name">
                              {item.name}
                              {formatQuantity(item) && <span className="shared-duplicate-qty"> · {formatQuantity(item)}</span>}
                            </span>
                            <span className="shared-duplicate-source">{item.sourceRecipes.join(", ")}</span>
                          </span>
                        ))}
                        <span className="shared-duplicate-hint">{checked ? "Combine into one line" : "Keep both"}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
            <div className="shared-duplicate-actions">
              <button className="secondary-button primary-ish" onClick={resolveSharedItemDuplicates}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
