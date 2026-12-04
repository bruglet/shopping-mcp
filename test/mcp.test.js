import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createShoppingHttpServer } from "../src/server.js";
import { createSerpentProvider } from "../src/serpent.js";

const token = "local-test-token-not-used-in-production";
const apiKey = "mock-serpent-key";
async function fixture(t, reply, withClient = true) {
  const requests = [];
  const provider = createSerpentProvider({
    apiKey, fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return reply(url);
    },
  });
  const http = createShoppingHttpServer({ provider, bearerToken: token });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const base = new URL(`http://127.0.0.1:${http.address().port}/`);
  const client = new Client({ name: "smoke-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await new Promise((resolve) => http.close(resolve));
  });
  if (withClient) await client.connect(new StreamableHTTPClientTransport(new URL("mcp", base), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return { client, base, requests };
}

test("list tools and search over authenticated Streamable HTTP", async (t) => {
  const { client, requests } = await fixture(t, () => Response.json({
    current_page: 2, total_results: null,
    results: [{ asin: "B004YAVF8I", price: null, delivery: "Monday", is_sponsored: true }],
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["amazon_search", "amazon_product"]);
  assert.equal(requests.length, 0);
  const { structuredContent: result } = await client.callTool({
    name: "amazon_search", arguments: { query: "USB-C & charger", page: 2, marketplace: "amazon.co.uk", language: "en-GB" },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, "https://apiserpent.com");
  assert.equal(requests[0].url.pathname, "/api/amazon/search");
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    q: "USB-C & charger", domain: "amazon.co.uk", page: "2", language: "en-GB",
  });
  assert.equal(requests[0].options.headers["X-API-Key"], apiKey);
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(result.deliveryScope, "generic_not_zip_specific");
  assert.equal(result.results[0].price, null);
  assert.equal(result.results[0].sponsored, true);
  assert.equal(result.totalResults, null);
});

test("product preserves coupon text and marks reviews as a sample", async (t) => {
  const { client, requests } = await fixture(t, () => Response.json({
    asin: "B004YAVF8I", price: 20, list_price: 24,
    coupon: "Save 10% with coupon", currency: "USD", ratings_total: 500,
    reviews: [{ body: "Solid", rating: 4, verified_purchase: true, author: "Not needed" }],
    rating_breakdown: [{ stars: 5, percentage: 70 }],
  }));
  const { structuredContent: result } = await client.callTool({
    name: "amazon_product", arguments: { asin: "b004yavf8i" },
  });
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { asin: "B004YAVF8I", domain: "amazon.com" });
  assert.equal(result.price, 20);
  assert.equal(result.listPrice, 24);
  assert.equal(result.couponLabel, "Save 10% with coupon");
  assert.equal(result.reviewsAreSample, true);
  assert.equal(result.reviewSample[0].body, "Solid");
  assert.equal(result.reviewSample[0].author, undefined);
  assert.equal(result.ratingsTotal, 500);
});

test("invalid input makes no provider request", async (t) => {
  const { client, requests } = await fixture(t, () => assert.fail("unexpected upstream call"));
  const invalid = await client.callTool({ name: "amazon_search", arguments: { query: "  ", page: 6 } });
  assert.equal(invalid.isError, true);
  assert.equal(requests.length, 0);
});

test("out-of-credit error is sanitized and never retried", async (t) => {
  const { client, requests } = await fixture(t, () => new Response(apiKey, { status: 402 }));
  const result = await client.callTool({ name: "amazon_search", arguments: { query: "charger" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /credits are exhausted/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(apiKey));
  assert.equal(requests.length, 1);
});

test("HTTP rejects missing credentials, invalid origins and unsupported methods", async (t) => {
  const { base, requests } = await fixture(t, () => assert.fail("unexpected upstream call"), false);
  const mcp = new URL("mcp", base);
  assert.equal((await fetch(mcp, { method: "POST" })).status, 401);
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(mcp, { method: "POST", headers: { ...headers, Origin: "https://example.com" } })).status, 403);
  assert.equal((await fetch(mcp, { headers })).status, 405);
  assert.equal((await fetch(new URL("healthz", base))).status, 200);
  assert.equal(requests.length, 0);
});
