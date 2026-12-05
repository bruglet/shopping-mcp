import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createShoppingHttpServer } from "../src/server.js";
import { createSerpentProvider } from "../src/serpent.js";
import { createCloudflareAccessVerifier } from "../src/cloudflare-access.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const audience = "1".repeat(64);
const issuer = "https://shopping-test.cloudflareaccess.com";
const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
const { privateKey: unrelatedKey } = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(publicKey), kid: "test-key", alg: "RS256", use: "sig" };
function mint({ key = privateKey, iss = issuer, aud = audience, exp = "5m", type = "app", nbf } = {}) {
  let jwt = new SignJWT({ type }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(iss).setAudience(aud).setIssuedAt();
  if (exp !== null) jwt = jwt.setExpirationTime(exp);
  if (nbf !== undefined) jwt = jwt.setNotBefore(nbf);
  return jwt.sign(key);
}
const token = await mint();
const apiKey = "mock-serpent-key";
async function fixture(t, reply, withClient = true) {
  const requests = [];
  const provider = createSerpentProvider({
    apiKey, fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return reply(url);
    },
  });
  const keyRequests = [];
  const verifyAccess = createCloudflareAccessVerifier({
    teamName: "shopping-test", audience, fetchKeys: async (url) => {
      keyRequests.push(String(url));
      return Response.json({ keys: [jwk] });
    },
  });
  const http = createShoppingHttpServer({ provider, verifyAccess });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const base = new URL(`http://127.0.0.1:${http.address().port}/`);
  const client = new Client({ name: "smoke-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await new Promise((resolve) => http.close(resolve));
  });
  if (withClient) await client.connect(new StreamableHTTPClientTransport(new URL("mcp", base), {
    requestInit: { headers: { "Cf-Access-Jwt-Assertion": token } },
  }));
  return { client, base, requests, keyRequests };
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

test("product unwraps a successful Serpent response", async (t) => {
  const asin = "B004YAVF8I";
  const { client, requests } = await fixture(t, () => Response.json({
    success: true,
    product: { asin, title: "Example product", price: 20, coupon: "Save 10%", reviews: [{ body: "Solid" }] },
  }));
  const { structuredContent: result } = await client.callTool({ name: "amazon_product", arguments: { asin } });
  assert.equal(requests.length, 1);
  assert.equal(result.asin, asin);
  assert.equal(result.title, "Example product");
  assert.equal(result.price, 20);
  assert.equal(result.couponLabel, "Save 10%");
  assert.equal(result.reviewSample[0].body, "Solid");
});

test("product does not unwrap a failed Serpent response", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const asin = "B004YAVF8I";
  const { client, requests } = await fixture(t, () => Response.json({ success: false, product: { asin } }));
  const result = await client.callTool({ name: "amazon_product", arguments: { asin } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /product details were missing/);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(warn.mock.calls[0].arguments[0]).fields, { product: "object", success: "boolean" });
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

test("unexpected upstream HTTP errors expose status without leaking request data", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const privateQuery = "private-search-phrase";
  const asin = "B004YAVF8I";
  const { client, requests } = await fixture(t, (url) => new Response(
    `body should not leak: ${apiKey} ${privateQuery} ${asin}`,
    url.pathname.endsWith("/search")
      ? { status: 502, headers: { "x-request-id": "req-abc123" } }
      : { status: 503, headers: { "x-request-id": apiKey, "cf-ray": "abc0123456789def-LAX" } },
  ));
  const search = await client.callTool({ name: "amazon_search", arguments: { query: privateQuery } });
  const product = await client.callTool({ name: "amazon_product", arguments: { asin } });
  assert.equal(search.isError, true);
  assert.equal(product.isError, true);
  assert.match(search.content[0].text, /HTTP 502/);
  assert.match(product.content[0].text, /HTTP 503/);
  assert.equal(requests.length, 2);
  const logs = warn.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(logs, [
    { provider: "serpent", operation: "search", status: 502, requestId: "req-abc123" },
    { provider: "serpent", operation: "product", status: 503, requestId: "abc0123456789def-LAX" },
  ]);
  assert.doesNotMatch(JSON.stringify({ search, product, logs }),
    /mock-serpent-key|private-search-phrase|B004YAVF8I|body should not leak/);
});

test("product shape diagnostics log only known field names and types", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const asin = "B004YAVF8I";
  const { client, requests } = await fixture(t, () => Response.json({
    asin: null, data: { asin }, errors: [apiKey], error: apiKey, [apiKey]: "unexpected key",
  }, { headers: { "x-request-id": "req-shape123" } }));
  const product = await client.callTool({ name: "amazon_product", arguments: { asin } });
  assert.equal(product.isError, true);
  assert.match(product.content[0].text, /product details were missing/);
  assert.equal(requests.length, 1);
  const logs = warn.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(logs, [{
    provider: "serpent", operation: "product", status: 200, requestId: "req-shape123",
    reason: "missing_product_details", fields: { asin: "null", data: "object", error: "string" },
  }]);
  assert.doesNotMatch(JSON.stringify({ product, logs }), /mock-serpent-key|B004YAVF8I/);
});

test("HTTP rejects missing credentials, invalid origins and unsupported methods", async (t) => {
  const { base, requests, keyRequests } = await fixture(t, () => assert.fail("unexpected upstream call"), false);
  const mcp = new URL("mcp", base);
  assert.equal((await fetch(mcp, { method: "POST" })).status, 401);
  assert.equal((await fetch(mcp, { method: "POST",
    headers: { Authorization: `Bearer ${token}` } })).status, 401);
  assert.deepEqual(keyRequests, []);
  const headers = { "Cf-Access-Jwt-Assertion": token };
  assert.equal((await fetch(mcp, { method: "POST", headers: { ...headers, Origin: "https://example.com" } })).status, 403);
  assert.equal((await fetch(mcp, { headers })).status, 405);
  assert.equal((await fetch(new URL("healthz", base))).status, 200);
  assert.equal(requests.length, 0);
});

test("invalid Access assertions never reach the MCP tools", async (t) => {
  const { base, requests, keyRequests } = await fixture(t, () => assert.fail("unexpected upstream call"), false);
  const mcp = new URL("mcp", base);
  const invalid = ["not-a-jwt", token + ", " + token, ...await Promise.all([
    mint({ key: unrelatedKey }),
    mint({ iss: "https://other-team.cloudflareaccess.com" }),
    mint({ aud: "2".repeat(64) }),
    mint({ exp: 1 }),
    mint({ exp: null }),
    mint({ nbf: "5m", exp: "10m" }),
    mint({ type: "org" }),
  ])];
  for (const assertion of invalid) {
    const res = await fetch(mcp, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": assertion } });
    assert.equal(res.status, 401);
    assert.equal(await res.text(), "");
  }
  assert.deepEqual(keyRequests, [issuer + "/cdn-cgi/access/certs"]);
  assert.equal(requests.length, 0);
});

test("missing or malformed Access settings fail at startup", () => {
  assert.throws(() => createCloudflareAccessVerifier({ teamName: "https://other.test", audience }), /CF_ACCESS_TEAM_NAME/);
  assert.throws(() => createCloudflareAccessVerifier({ teamName: "shopping-test" }), /CF_ACCESS_AUD/);
});
