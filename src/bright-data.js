import { setTimeout as sleep } from "node:timers/promises";

export class ProviderError extends Error {}

const origin = "https://api.brightdata.com/datasets/v3/";
const collectionTimeoutMs = 200_000;
const pollIntervalMs = 5_000;
const products = "gd_l7q7dkf244hwjntr0";
const reviews = "gd_le8e811kzy4ggddlq";
const text = (v) => typeof v === "string" && v.trim() ? v : null;
const number = (v) => Number.isFinite(v) ? v : null;
const bool = (v) => typeof v === "boolean" ? v : null;
const array = (v) => Array.isArray(v) ? v : [];
const scope = (zip) => zip ? "zip_specific_estimate" : "generic_not_zip_specific";
const productUrl = (asin) => `https://www.amazon.com/dp/${asin}`;
const validAsin = (v) => typeof v === "string" && /^[A-Z0-9]{10}$/.test(v);
const couponLabel = (r) => text(r.coupon_description) ?? text(r.coupon);
const card = (r) => ({
  asin: text(r.asin), url: productUrl(r.asin), title: text(r.title_clean) ?? text(r.title),
  price: number(r.final_price), listPrice: number(r.initial_price), currency: text(r.currency),
  discount: text(r.discount), rating: number(r.rating), ratingsTotal: number(r.reviews_count),
  deliveryText: array(r.delivery).filter(text).join(" | ") || text(r.delivery),
  couponLabel: couponLabel(r), hasCoupon: bool(r.is_coupon) ?? bool(r.coupon) ?? (couponLabel(r) ? true : null),
  primeEligible: bool(r.amazon_prime) ?? bool(r.is_prime),
  sponsored: bool(r.sponsored) ?? bool(r.sponsered),
});

export function createBrightDataProvider({ apiKey, fetchImpl = fetch, wait = sleep }) {
  const key = apiKey?.trim();
  if (!key) throw new Error("BRIGHT_DATA_API_KEY is required");

  async function collect(operation, datasetId, input, limit) {
    const startedAt = performance.now();
    const signal = AbortSignal.timeout(collectionTimeoutMs);
    let id;
    function diagnostic(details) {
      return JSON.stringify({ provider: "bright-data", operation, snapshotId: id,
        elapsedMs: Math.round(performance.now() - startedAt), ...details });
    }

    async function request(path, body) {
      let response;
      try {
        response = await fetchImpl(new URL(path, origin), {
          method: body ? "POST" : "GET", redirect: "error", signal,
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      } catch {
        throw new ProviderError("Bright Data could not be reached or timed out. No new job was started automatically.");
      }
      if (response.status === 202 && !body) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      if (!response.ok) {
        console.warn(diagnostic({ httpStatus: response.status }));
        await response.body?.cancel().catch(() => {});
        const message = {
          401: "Bright Data did not accept the configured API key.",
          402: "Bright Data credits are exhausted.",
          403: "Bright Data access was denied.",
          429: "Bright Data rate limit reached. Try again later.",
        }[response.status];
        throw new ProviderError(message ?? `Bright Data returned HTTP ${response.status}.`);
      }
      try { return await response.json(); } catch { throw new ProviderError("Bright Data returned an unreadable response."); }
    }

    const params = new URLSearchParams({ dataset_id: datasetId, format: "json", include_errors: "true" });
    if (limit !== undefined) {
      params.set("type", "discover_new");
      params.set("discover_by", "keyword");
    }
    const start = await request(`trigger?${params}`, limit === undefined ? [input] : { input: [input], limit_per_input: limit });
    const snapshotId = start?.snapshot_id;
    if (typeof snapshotId !== "string" || !/^sd_[a-z0-9]+$/i.test(snapshotId)) {
      throw new ProviderError("Bright Data did not return a valid job ID.");
    }
    id = snapshotId;
    let upstreamStatus = "submitted";
    try {
      while (!signal.aborted) {
        await wait(pollIntervalMs, undefined, { signal });
        if (upstreamStatus !== "ready") {
          const progress = await request(`progress/${id}`);
          if (progress === null) continue;
          const status = progress?.status;
          if (!["starting", "running", "building", "ready", "failed"].includes(status)) {
            console.warn(diagnostic({ reason: "unexpected_progress" }));
            throw new ProviderError("Bright Data returned an unrecognized job status.");
          }
          upstreamStatus = status;
          if (status === "failed") {
            console.warn(diagnostic({ upstreamStatus }));
            throw new ProviderError("Bright Data's job failed. It was not resubmitted.");
          }
          if (status !== "ready") continue;
        }
        const snapshot = await request(`snapshot/${id}?format=json`);
        if (snapshot === null || snapshot?.status === "building") continue;
        const rows = Array.isArray(snapshot) ? snapshot : snapshot?.data;
        if (!Array.isArray(rows) || (rows.length && rows.every((r) => r?.error))) {
          console.warn(diagnostic({ upstreamStatus, reason: "missing_records" }));
          throw new ProviderError("Bright Data could not collect records for this request.");
        }
        console.info(diagnostic({ upstreamStatus }));
        return rows.filter((r) => r && !r.error);
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    }
    console.warn(diagnostic({ upstreamStatus, reason: "timeout" }));
    throw new ProviderError("Bright Data's job timed out. It was not resubmitted.");
  }

  return {
    async search({ query, marketplace, zip, limit }) {
      const rows = await collect("search", products, { keyword: query, ...(zip ? { zipcode: zip } : {}) }, limit);
      return { provider: "bright-data", marketplace, query, limit,
        results: rows.filter((r) => validAsin(r.asin)).slice(0, limit).map((r) => ({
          ...card(r), rankOnPage: number(r.rank_on_page), deliveryScope: scope(zip && r.zipcode === zip),
        })),
      };
    },
    async product({ asin, marketplace, zip, language }) {
      const rows = await collect("product", products, {
        url: productUrl(asin), ...(zip ? { zipcode: zip } : {}), ...(language ? { language } : {}),
      });
      const row = rows.find((r) => r.asin === asin);
      if (!row) throw new ProviderError("Bright Data did not return details for the requested ASIN.");
      const review = text(row.top_review);
      return { provider: "bright-data", marketplace, requestedAsin: asin, ...card(row),
        brand: text(row.brand), availability: text(row.availability), soldBy: text(row.buybox_seller),
        shipsFrom: text(row.ships_from), bullets: array(row.features).filter(text),
        deliveryScope: scope(zip && row.zipcode === zip),
        variants: array(row.variations).filter((v) => validAsin(v?.asin)).map((v) => ({
          asin: v.asin, url: productUrl(v.asin), name: text(v.name), color: text(v.color),
          size: text(v.size), price: number(v.price), currency: text(v.currency),
        })),
        reviewSample: review ? [{ body: review }] : [], reviewsAreSample: true,
      };
    },
    async reviews({ asin, limit }) {
      const rows = await collect("reviews", reviews, { url: productUrl(asin), max_reviews: limit, variation_specific: true });
      return { provider: "bright-data", requestedAsin: asin, reviewsAreSample: true,
        reviews: rows.slice(0, limit).map((r) => ({
          title: text(r.review_header), body: text(r.review_text), rating: number(r.rating),
          date: text(r.review_posted_date), verifiedPurchase: bool(r.is_verified),
        })),
      };
    },
  };
}
