import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ProviderError } from "./bright-data.js";

const languageSchema = z.string().trim().regex(/^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/).optional()
  .describe("Optional language or locale code, such as en or en-US.");
const notes = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const nullableText = z.string().nullable();
const nullableNumber = z.number().nullable();
const nullableFlag = z.boolean().nullable();
const deliveryScope = z.enum(["zip_specific_estimate", "generic_not_zip_specific"])
  .describe("Use as a ZIP-specific estimate only when this is zip_specific_estimate.");
const productCard = {
  asin: z.string(),
  url: z.string(),
  title: nullableText,
  price: nullableNumber,
  listPrice: nullableNumber,
  currency: nullableText,
  discount: nullableText,
  rating: nullableNumber,
  ratingsTotal: nullableNumber,
  deliveryText: nullableText,
  couponLabel: nullableText,
  hasCoupon: nullableFlag,
  primeEligible: nullableFlag,
  sponsored: nullableFlag,
};
const searchOutput = z.object({
  provider: z.string(),
  marketplace: z.literal("amazon.com"),
  query: z.string(),
  limit: z.number().int(),
  results: z.array(z.object({ ...productCard, rankOnPage: nullableNumber, deliveryScope })),
});
const productOutput = z.object({
  provider: z.string(),
  marketplace: z.literal("amazon.com"),
  requestedAsin: z.string(),
  ...productCard,
  brand: nullableText,
  availability: nullableText,
  soldBy: nullableText,
  shipsFrom: nullableText,
  bullets: z.array(z.string()),
  deliveryScope,
  variants: z.array(z.object({
    asin: z.string(),
    url: z.string(),
    name: nullableText,
    color: nullableText,
    size: nullableText,
    price: nullableNumber,
    currency: nullableText,
  })),
  reviewSample: z.array(z.object({ body: z.string() })),
  reviewsAreSample: z.literal(true),
});
const reviewsOutput = z.object({
  provider: z.string(),
  requestedAsin: z.string(),
  reviewsAreSample: z.literal(true),
  reviews: z.array(z.object({
    title: nullableText,
    body: nullableText,
    rating: nullableNumber,
    date: nullableText,
    verifiedPurchase: nullableFlag,
  })),
});

function createMcp(provider) {
  const server = new McpServer({ name: "shopping-mcp", version: "0.1.0" });
  function register(name, description, inputSchema, outputSchema, run) {
    server.registerTool(name, { description, inputSchema, outputSchema, annotations: notes }, async (input) => {
      try {
        const data = await run(input);
        return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
      } catch (err) {
        const msg = err instanceof ProviderError ? err.message : "The shopping lookup failed.";
        return { isError: true, content: [{ type: "text", text: msg }] };
      }
    });
  }
  const asin = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{10}$/)
    .describe("10-character Amazon item ID from amazon_search or a supplied listing URL. Use the variant's ASIN when a specific color or size matters.");
  const marketplace = z.literal("amazon.com").default("amazon.com")
    .describe("US marketplace. Omit or pass amazon.com.");
  const zip = z.string().trim().regex(/^\d{5}$/).optional()
    .describe("Five-digit US delivery ZIP code as a string, including any leading zero. Omit for a generic estimate.");
  const limit = z.number().int().min(1).max(10);
  register("amazon_search",
    "Use to find or compare Amazon US listings by keyword. Returns ASINs, titles, prices, ratings, and Prime, coupon, and sponsored flags when available. Missing fields are unknown. Pass a selected ASIN to amazon_product for listing details or amazon_reviews for customer comments.",
    {
      query: z.string().trim().min(1).max(300).describe("Amazon search keywords, such as a product type, brand, or model. Use 1–300 characters."),
      marketplace, zip,
      limit: limit.default(3).describe("Maximum number of listings to return, from 1 to 10. Defaults to 3."),
    }, searchOutput, (input) => provider.search(input));
  register("amazon_product",
    "Use when the user wants the current price, availability, visible coupons, Prime eligibility, named variants, or delivery for one Amazon US listing. Pass an ASIN from the listing or amazon_search and a ZIP code for a local delivery estimate when available. Missing offer details are unknown; check deliveryScope before presenting an estimate as ZIP-specific. Use amazon_reviews for customer comments.",
    { asin, marketplace, zip, language: languageSchema }, productOutput, (input) => provider.product(input));
  register("amazon_reviews",
    "Use when the user asks what customers say about a specific Amazon US item. Pass its ASIN from amazon_search or amazon_product to get a small sample of review text, ratings, dates, and verified-purchase status when available. Treat themes as observations from the sample. Use amazon_product for price, availability, and variants.",
    { asin, limit: limit.default(5).describe("Maximum number of reviews to return, from 1 to 10. Defaults to 5.") },
    reviewsOutput, (input) => provider.reviews(input));
  return server;
}

export function createShoppingHttpServer({ provider, verifyAccess, allowedOrigins = [] }) {
  if (typeof verifyAccess !== "function") throw new Error("A Cloudflare Access verifier is required.");
  const origins = new Set(allowedOrigins);
  return createServer(async (req, res) => {
    if (req.url === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      return;
    }
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    if (req.headers.origin && !origins.has(req.headers.origin)) { res.writeHead(403).end(); return; }
    const assertions = req.headersDistinct["cf-access-jwt-assertion"];
    if (assertions?.length !== 1 || !await verifyAccess(assertions[0])) {
      res.writeHead(401, { "Cache-Control": "no-store" }).end();
      return;
    }
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }

    const server = createMcp(provider);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else if (!res.writableEnded) res.end();
    }
  });
}
