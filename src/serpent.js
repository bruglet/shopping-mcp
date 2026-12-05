const origin = "https://apiserpent.com";
const deliveryScope = "generic_not_zip_specific";
const text = (value) => typeof value === "string" && value.trim() ? value : null;
const number = (value) => Number.isFinite(value) ? value : null;
const bool = (value) => typeof value === "boolean" ? value : null;
const array = (value) => Array.isArray(value) ? value : [];
const card = (item) => ({
  asin: text(item.asin), url: text(item.url), title: text(item.title),
  price: number(item.price), listPrice: number(item.list_price),
  currency: text(item.currency), rating: number(item.rating),
  ratingsTotal: number(item.ratings_total), deliveryText: text(item.delivery),
});

const errors = {
  400: "Serpent rejected the request. Check the marketplace, locale, page or product ID.",
  401: "Serpent did not accept the configured API key.",
  402: "Serpent credits are exhausted.",
  403: "This Serpent key does not have access to the requested endpoint.",
  404: "Serpent could not find that product in the selected marketplace.",
  429: "Serpent rate limit reached. Try again later.",
};

export class ProviderError extends Error {}

export function createSerpentProvider({ apiKey, fetchImpl = fetch }) {
  if (!apiKey?.trim()) throw new Error("SERPENT_API_KEY is required");
  function logResponse(res, operation, details) {
    const requestId = ["x-request-id", "cf-ray"].map((name) => res.headers.get(name))
      .find((id) => id && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) && !id.includes(apiKey.trim()));
    console.warn(JSON.stringify({ provider: "serpent", operation, status: res.status, requestId, ...details }));
  }

  async function get(path, params) {
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { Accept: "application/json", "X-API-Key": apiKey },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new ProviderError("Could not reach Serpent, or the request timed out. It was not retried.");
    }
    if (!res.ok) {
      logResponse(res, path.split("/").at(-1));
      if (res.body) await res.body.cancel().catch(() => {});
      throw new ProviderError(errors[res.status] ?? `Serpent returned HTTP ${res.status}.`);
    }
    let data;
    try { data = await res.json(); } catch {
      throw new ProviderError("Serpent returned an unreadable response.");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new ProviderError("Serpent returned an unexpected response.");
    }
    return { data, response: res };
  }

  return {
    async search({ query, marketplace, page, language }) {
      const { data } = await get("/api/amazon/search", { q: query, domain: marketplace, page, language });
      if (!Array.isArray(data.results)) throw new ProviderError("Serpent search results were missing.");
      return {
        provider: "serpent", marketplace, query: text(data.search_term) ?? query,
        page: number(data.current_page) ?? page, totalResults: number(data.total_results),
        deliveryScope,
        results: data.results.filter((r) => r && typeof r === "object").map((item) => ({
          ...card(item), position: number(item.position), sponsored: bool(item.is_sponsored),
        })),
      };
    },
    async product({ asin, marketplace, language }) {
      const { data: payload, response } = await get("/api/amazon/product", { asin, domain: marketplace, language });
      const data = payload.success === true && text(payload.product?.asin) ? payload.product : payload;
      if (!text(data.asin)) {
        // Allowlist names as well as types; arbitrary keys can also contain sensitive data.
        const fields = Object.fromEntries(
          ["asin", "title", "data", "product", "result", "results", "error", "message", "code", "status", "success"]
            .filter((key) => Object.hasOwn(payload, key))
            .map((key) => [key, payload[key] === null ? "null" : Array.isArray(payload[key]) ? "array" : typeof payload[key]]),
        );
        logResponse(response, "product", { reason: "missing_product_details", fields });
        throw new ProviderError("Serpent product details were missing.");
      }
      const reviewSample = array(data.reviews).filter((r) => r && typeof r === "object").map((r) => ({
        title: text(r.title), body: text(r.body), rating: number(r.rating),
        date: text(r.date), verifiedPurchase: bool(r.verified_purchase),
      }));
      return {
        provider: "serpent", marketplace, requestedAsin: asin, ...card(data),
        brand: text(data.brand), subscribeAndSavePrice: number(data.sns_price),
        couponLabel: text(data.coupon), availability: text(data.availability),
        soldBy: text(data.sold_by), shipsFrom: text(data.ships_from),
        bullets: array(data.feature_bullets).filter((b) => typeof b === "string"),
        deliveryScope, reviewSample, reviewsAreSample: true,
        ratingBreakdown: array(data.rating_breakdown).filter((r) => r && typeof r === "object")
          .map((r) => ({ stars: number(r.stars), percentage: number(r.percentage) })),
      };
    },
  };
}
