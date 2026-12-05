import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createShoppingHttpServer } from "../src/server.js";
import { createBrightDataProvider } from "../src/bright-data.js";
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
const apiKey = "mock-bright-data-key";
async function fixture(t, reply, withClient = true) {
  const requests = [];
  const provider = createBrightDataProvider({
    wait: async () => {},
    apiKey, fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return reply(url, options);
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

test("Bright Data exposes only Amazon tools and caps keyword discovery", async (t) => {
  let polls = 0;
  const asin = "B0B2MLRF93";
  const { client, requests } = await fixture(t, (url) => {
    if (url.pathname.endsWith("/trigger")) return Response.json({ snapshot_id: "sd_example" });
    if (url.pathname.includes("/progress/")) {
      return Response.json({ status: ++polls === 1 ? "running" : "ready" });
    }
    return Response.json([
      { asin, brand: "Anker", title_clean: "Anker Nano 30W", final_price: 15.99,
        sponsered: true, is_coupon: false, amazon_prime: true, rank_on_page: 4 },
      { asin: "B0B42T3Y48", title: "Anker Lilac Purple" },
    ]);
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name),
    ["amazon_search", "amazon_product", "amazon_reviews"]);
  for (const tool of tools) {
    assert.equal(tool.outputSchema.type, "object");
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true,
    });
    for (const parameter of Object.values(tool.inputSchema.properties)) {
      assert.ok(parameter.description);
    }
  }
  const invalid = await client.callTool({ name: "amazon_search", arguments: { query: "charger", limit: 11 } });
  assert.equal(invalid.isError, true);
  assert.equal(requests.length, 0);
  const { structuredContent: result, content } = await client.callTool({
    name: "amazon_search", arguments: { query: "Anker charger", zip: "90031" },
  });
  assert.deepEqual(JSON.parse(content[0].text), result);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].url.origin, "https://api.brightdata.com");
  assert.equal(requests[0].url.searchParams.get("discover_by"), "keyword");
  assert.deepEqual(JSON.parse(requests[0].options.body),
    { input: [{ keyword: "Anker charger", zipcode: "90031" }], limit_per_input: 3 });
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${apiKey}`);
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(requests[1].options.method, "GET");
  assert.equal(result.results[0].title, "Anker Nano 30W");
  assert.equal(result.results[0].price, 15.99);
  assert.equal(result.results[0].sponsored, true);
  assert.equal(result.results[0].hasCoupon, false);
  assert.equal(result.results[0].primeEligible, true);
  assert.equal(result.results[0].rankOnPage, 4);
  assert.equal(result.results[1].primeEligible, null);
  assert.equal(result.results[1].hasCoupon, null);
  assert.equal(result.results[1].sponsored, null);
  assert.equal(result.results[1].rankOnPage, null);
  assert.equal(result.results[0].deliveryScope, "generic_not_zip_specific");
});

test("Bright Data product preserves coupon and ZIP delivery; reviews are separate", async (t) => {
  const asin = "B0B2MLRF93";
  const { client, requests } = await fixture(t, (url) => {
    if (url.pathname.endsWith("/trigger")) {
      return Response.json({ snapshot_id: url.searchParams.get("dataset_id") === "gd_le8e811kzy4ggddlq" ? "sd_reviews" : "sd_product" });
    }
    if (url.pathname.includes("/progress/")) return Response.json({ status: "ready" });
    return Response.json(url.pathname.endsWith("sd_reviews")
      ? [{ review_text: "Compact charger", review_header: "Helpful", rating: 5, is_verified: true, author_name: "Not needed" }]
      : [{ asin, title: "Full title", final_price: 15.99, zipcode: "90031",
        coupon_description: "Save $2 with coupon", delivery: ["Free delivery Thursday"], amazon_prime: false,
        variations: [{ asin: "B0B42T3Y48", name: "Lilac Purple 1 pack", color: "Lilac Purple",
          size: "1 pack", price: 16.99, currency: "USD" }, null, { asin: "not-an-asin" }] }]);
  });
  const { structuredContent: product, content: productContent } = await client.callTool({
    name: "amazon_product", arguments: { asin, zip: "90031" },
  });
  assert.deepEqual(JSON.parse(productContent[0].text), product);
  assert.deepEqual(JSON.parse(requests[0].options.body), [{ url: `https://www.amazon.com/dp/${asin}`, zipcode: "90031" }]);
  assert.equal(product.deliveryScope, "zip_specific_estimate");
  assert.equal(product.deliveryText, "Free delivery Thursday");
  assert.equal(product.couponLabel, "Save $2 with coupon");
  assert.equal(product.hasCoupon, true);
  assert.equal(product.primeEligible, false);
  assert.deepEqual(product.variants, [{
    asin: "B0B42T3Y48", url: "https://www.amazon.com/dp/B0B42T3Y48", name: "Lilac Purple 1 pack",
    color: "Lilac Purple", size: "1 pack", price: 16.99, currency: "USD",
  }]);
  assert.deepEqual(product.reviewSample, []);
  const { structuredContent: result, content: reviewContent } = await client.callTool({
    name: "amazon_reviews", arguments: { asin, limit: 1 },
  });
  assert.deepEqual(JSON.parse(reviewContent[0].text), result);
  assert.equal(JSON.parse(requests[3].options.body)[0].max_reviews, 1);
  assert.equal(result.reviews[0].body, "Compact charger");
  assert.equal(result.reviews[0].verifiedPurchase, true);
  assert.equal(result.reviews[0].author_name, undefined);
});

test("Bright Data collects a product that becomes ready after the old poll limit", async (t) => {
  let polls = 0;
  let downloads = 0;
  const asin = "B0B2MLRF93";
  const { client, requests } = await fixture(t, (url) => {
    switch (url.pathname) {
      case "/datasets/v3/trigger":
        return Response.json({ snapshot_id: "sd_product" });
      case "/datasets/v3/progress/sd_product":
        return Response.json({ status: ++polls <= 18 ? "running" : "ready" });
      case "/datasets/v3/snapshot/sd_product":
        if (polls <= 18) return Response.json({ status: "running" }, { status: 202 });
        if (++downloads === 1) return Response.json({ status: "building" }, { status: 202 });
        return Response.json([{ asin, title: "Anker Nano 30W", zipcode: "90031" }]);
      default:
        return assert.fail("unexpected upstream path");
    }
  });
  const result = await client.callTool({ name: "amazon_product", arguments: { asin, zip: "90031" } });
  assert.equal(result.structuredContent?.title, "Anker Nano 30W");
  assert.equal(polls, 19);
  assert.equal(downloads, 2);
  assert.equal(requests.filter(({ options }) => options.method === "POST").length, 1);
});

test("Bright Data reports a failed job without downloading or resubmitting it", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { client, requests } = await fixture(t, (url) => {
    if (url.pathname.endsWith("/trigger")) return Response.json({ snapshot_id: "sd_failed" });
    return Response.json({ status: "failed", error: apiKey });
  });
  const result = await client.callTool({ name: "amazon_product", arguments: { asin: "B0B2MLRF93" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /job failed/);
  assert.deepEqual(requests.map(({ url }) => url.pathname), [
    "/datasets/v3/trigger", "/datasets/v3/progress/sd_failed",
  ]);
  assert.doesNotMatch(JSON.stringify([result, warn.mock.calls[0]?.arguments]), new RegExp(apiKey));
});

test("Bright Data errors do not leak bodies or start a second job", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { client, requests } = await fixture(t, () => new Response(apiKey, { status: 429 }));
  const result = await client.callTool({ name: "amazon_search", arguments: { query: "charger" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /rate limit/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(apiKey));
  assert.equal(requests.length, 1);
  assert.equal(warn.mock.calls.length, 1);
});

test("the Bright Data key is required at startup", () => {
  assert.throws(() => createBrightDataProvider({}), /BRIGHT_DATA_API_KEY is required/);
  assert.throws(() => createBrightDataProvider({ apiKey: " " }), /BRIGHT_DATA_API_KEY is required/);
});
