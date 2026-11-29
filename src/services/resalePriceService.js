import { ObjectId } from "mongodb";
import { getDb } from "../config/db.js";
import { collections } from "../models/indexes.js";
import { toCents } from "../config/stripe.js";

// Read-only asking-price guide. Nothing here writes to Mongo, and nothing here
// feeds checkout: it only summarises what eligible listings currently ask.

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "for",
  "in",
  "of",
  "the",
  "with",
  "used",
  "new",
  "like",
  "refurbished",
]);

const MAX_TERMS = 2;
const MIN_SAMPLE = 5;
const CANDIDATE_LIMIT = 60;

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole-word, alphanumeric-bounded match. Built from the sanitised token only, so
// user input can never reach Mongo as a raw pattern.
const wordRegex = (term) => new RegExp(`(^|[^a-z0-9])${escapeRegex(term)}([^a-z0-9]|$)`, "i");

/**
 * Lowercase ASCII terms from a title: length >= 2, no stop words, de-duplicated in
 * order, first two kept. This is literal word overlap, not semantic matching.
 */
export function priceMatchTerms(title) {
  if (typeof title !== "string") return [];
  const terms = [];
  for (const token of title.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (token.length < 2 || STOP_WORDS.has(token) || terms.includes(token)) continue;
    terms.push(token);
    if (terms.length === MAX_TERMS) break;
  }
  return terms;
}

const insufficient = (sampleCount = 0) => ({
  currency: "USD",
  sampleCount,
  state: "insufficient",
  lowCents: null,
  highCents: null,
  suggestedCents: null,
});

/**
 * @param {{ title?: string, category?: string, condition?: string, excludeId?: string }} query
 * @returns {Promise<{currency: 'USD', sampleCount: number, state: 'ready'|'insufficient',
 *   lowCents: number|null, highCents: number|null, suggestedCents: number|null}>}
 */
export async function getResalePriceGuide({ title, category, condition, excludeId } = {}) {
  const terms = priceMatchTerms(title);
  if (terms.length < MAX_TERMS) return insufficient();
  if (typeof category !== "string" || !category || typeof condition !== "string" || !condition) {
    return insufficient();
  }

  const match = {
    category,
    condition,
    status: "available",
    moderationStatus: "approved",
    stock: { $gt: 0 },
    price: { $type: "number", $gt: 0 },
    $and: terms.map((term) => ({ title: wordRegex(term) })),
  };
  if (excludeId && ObjectId.isValid(excludeId)) match._id = { $ne: new ObjectId(excludeId) };

  const rows = await getDb()
    .collection(collections.products)
    .aggregate([
      { $match: match },
      { $sort: { createdAt: -1, _id: -1 } },
      { $project: { _id: 0, price: 1 } },
      { $limit: CANDIDATE_LIMIT },
    ])
    .toArray();

  const prices = rows
    .map((row) => toCents(row.price))
    .filter((cents) => Number.isSafeInteger(cents) && cents > 0)
    .sort((a, b) => a - b);

  const sampleCount = prices.length;
  if (sampleCount < MIN_SAMPLE) return insufficient(sampleCount);

  const last = sampleCount - 1;
  const middle = Math.floor(last / 2);
  const suggestedCents =
    sampleCount % 2 === 0 ? Math.round((prices[middle] + prices[middle + 1]) / 2) : prices[middle];

  return {
    currency: "USD",
    sampleCount,
    state: "ready",
    lowCents: prices[Math.floor(last * 0.25)],
    highCents: prices[Math.ceil(last * 0.75)],
    suggestedCents,
  };
}