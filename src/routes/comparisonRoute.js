import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getDb } from "../config/db.js";
import { collections } from "../models/indexes.js";
import { validate } from "../middleware/validate.js";
import { ok } from "../utils/apiResponse.js";

// Bounded public comparison: up to three eligible listings, seller ratings from real
// reviews. Read-only — no view counter, no contact details, no MSRP or stock depth.
const router = Router();

const HEX_ID = /^[a-f0-9]{24}$/;

// One comma-separated string of 1–3 distinct ids. No spaces, empty segments,
// duplicates or arrays (a repeated ?ids= arrives as an array and fails the type check).
const compareSchema = {
  query: z.object({
    ids: z
      .string()
      .min(24)
      .max(74)
      .superRefine((value, ctx) => {
        if (/\s/.test(value)) {
          ctx.addIssue({ code: "custom", message: "ids must not contain spaces" });
          return;
        }
        const parts = value.split(",");
        const unique = new Set(parts);
        if (parts.some((part) => !HEX_ID.test(part))) {
          ctx.addIssue({ code: "custom", message: "Each id must be a 24-character hex id" });
          return;
        }
        if (unique.size !== parts.length) {
          ctx.addIssue({ code: "custom", message: "ids must be distinct" });
        }
      }),
  }),
};

const IMAGE_URL = (value) => (typeof value === "string" && value ? value : null);

async function getComparison(ids) {
  const db = getDb();
  const objectIds = ids.map((id) => new ObjectId(id));

  const products = await db
    .collection(collections.products)
    .find(
      {
        _id: { $in: objectIds },
        status: "available",
        moderationStatus: "approved",
        stock: { $gt: 0 },
      },
      {
        projection: {
          title: 1,
          slug: 1,
          images: 1,
          price: 1,
          condition: 1,
          category: 1,
          location: 1,
          "sellerInfo.userId": 1,
          "sellerInfo.name": 1,
        },
      }
    )
    .toArray();

  if (!products.length) return [];

  const sellerIds = [
    ...new Set(products.map((p) => p.sellerInfo?.userId).filter((id) => typeof id === "string" && id)),
  ];

  const [sellers, ratingRows] = await Promise.all([
    sellerIds.length
      ? db
          .collection(collections.user)
          .find(
            { _id: { $in: sellerIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) } },
            { projection: { name: 1, isVerifiedSeller: 1, status: 1 } }
          )
          .toArray()
      : [],
    sellerIds.length
      ? db
          .collection(collections.reviews)
          .aggregate([
            { $match: { sellerId: { $in: sellerIds } } },
            { $group: { _id: "$sellerId", ratingAvg: { $avg: "$rating" }, ratingCount: { $sum: 1 } } },
          ])
          .toArray()
      : [],
  ]);

  const sellerById = new Map(sellers.map((seller) => [seller._id.toString(), seller]));
  const ratingBySeller = new Map(ratingRows.map((row) => [row._id, row]));

  // Caller order, silently skipping anything that did not survive the filters.
  const byId = new Map(products.map((product) => [product._id.toString(), product]));
  return ids.flatMap((id) => {
    const product = byId.get(id);
    if (!product) return [];

    const sellerId = product.sellerInfo?.userId;
    const sellerRow = sellerId ? sellerById.get(sellerId) : null;
    const blocked = !sellerRow || sellerRow.status === "blocked";
    const rating = sellerId ? ratingBySeller.get(sellerId) : null;

    return [
      {
        _id: product._id.toString(),
        slug: product.slug ?? null,
        title: product.title,
        image: IMAGE_URL(product.images?.[0]),
        price: product.price,
        condition: product.condition,
        category: product.category,
        location: product.location ?? null,
        seller: blocked
          ? null
          : {
              name: sellerRow.name ?? product.sellerInfo?.name ?? null,
              isVerified: sellerRow.isVerifiedSeller === true,
              ratingAvg: rating ? Number(rating.ratingAvg.toFixed(1)) : null,
              ratingCount: rating?.ratingCount ?? 0,
            },
      },
    ];
  });
}

router.get("/", validate(compareSchema), async (req, res) => {
  const { ids } = req.validated.query;
  ok(res, await getComparison(ids.split(",")));
});

export default router;