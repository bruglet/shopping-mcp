# Shopping MCP

A small, read-only Streamable HTTP MCP for public Amazon shopping. The MCP tool
names and result shapes belong to this project. Bright Data and Serpent adapters
handle provider-specific HTTP and response fields. There is no cart, checkout, purchase,
or Amazon account access.

## Run locally

Requires Node.js 22+. Run `npm ci`, copy `.env.example` to `.env`, then set:

- `BRIGHT_DATA_API_KEY`: use Bright Data for Amazon US. If unset, the app
  uses `SERPENT_API_KEY` instead. Only one provider runs; there is no paid
  fallback. Keep API keys on the host, out of the image, repository, and chat.
- `CF_ACCESS_TEAM_NAME`: the subdomain in
  `https://<team>.cloudflareaccess.com`, not the full URL.
- `CF_ACCESS_AUD`: the Application Audience (AUD) tag for **this MCP's**
  Cloudflare Access application, not the account ID or a service-token secret.

Run `npm start`. The app listens on loopback by default. The unauthenticated
`GET /healthz` reports process health only. `POST /mcp` requires a signed,
unexpired Cloudflare **application** JWT for the configured team and audience
in `Cf-Access-Jwt-Assertion`. There is no generic bearer-token fallback.
The verifier checks the team’s published signing keys via HTTPS and caches them.
If a trusted MCP client sends an Origin header, set `MCP_ALLOWED_ORIGINS` to a
comma-separated list of exact origins. Do not add a wildcard.

## Cloudflare Tunnel and Access

1. Run the app on a private origin. If `cloudflared` runs on the same host,
   point the tunnel's public HTTPS hostname at `http://127.0.0.1:3000`;
   don't publish the origin on all host interfaces.
2. Create a Cloudflare Access self-hosted application covering the hostname.
   Allow only the intended users or service identities. Enable **Protect with
   Access** on the tunnel ingress with the same team and AUD tag. Access
   validates the client at the edge, and the app verifies the Access assertion
   again before accepting any MCP request.
3. For an interactive ChatGPT connector, enable **Managed OAuth** on the Access
   app and test the exact connector's OAuth sign-in at the HTTPS `/mcp` URL.
   Configure the client registration and allowed redirect URI shown by your
   connector. A noninteractive client that supports Cloudflare service-token
   headers can instead use an Access Service Auth policy. Both routes must
   produce the same per-application assertion at the origin. Do not turn off
   Access to get a client working.
4. Verify unauthenticated requests do not reach the tools, then connect and
   list tools before using any provider credits. Hosted OAuth compatibility
   requires a live test of your Cloudflare application and client.

[Cloudflare Access JWT verification](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
· [Tunnel origin settings](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/#access)
· [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)

## Run in Docker

Build with `docker build -t shopping-mcp .`. Set the key and Access settings in a local
`.env` file (it is ignored by Git and Docker builds), then run:

```sh
docker run --rm --env-file .env -e HOST=0.0.0.0 -e PORT=3000 \
  -p 127.0.0.1:3000:3000 shopping-mcp
```

The container runs as a non-root user. The loopback port mapping keeps the
service local; for remote use, put it behind an HTTPS reverse proxy. Use
`docker build --target test .` to run the mocked MCP tests in Docker.
Pushes and pull requests targeting `main` run the MCP tests only; they
do not build a Docker image. When a version is ready, open **Actions →
Build release image → Run workflow**, choose `main`, and enter the version
(e.g. `0.1.0`). The workflow runs tests in Docker, builds the versioned
Linux/amd64 image, and checks startup, non-root execution, and authentication.

After the checks pass, the workflow publishes the same tested image to
[GitHub Container Registry](https://github.com/bruglet/shopping-mcp/pkgs/container/shopping-mcp).
Use the versioned image reference in your Quadlet:

```ini
[Container]
Image=ghcr.io/bruglet/shopping-mcp:0.1.0
```

Or pull it with `podman pull ghcr.io/bruglet/shopping-mcp:0.1.0`.
Keep the provider key and Cloudflare settings in the host's environment file.
For validation without publishing, uncheck **Publish the tested image to
GitHub Container Registry**. To save an offline archive and checksum as
workflow artifacts, check **Also save an offline image archive**.
The release workflow does not deploy or use a real provider key.

## Tools

| Tool | Bright Data (Amazon US) |
| --- | --- |
| `amazon_search` | Keyword search with full titles and prices. Set `limit` (default 3, max 10) and optionally a US `zip`. |
| `amazon_product` | One ASIN, optionally with a US `zip`, for price, visible coupon, and delivery estimate. |
| `amazon_reviews` | Review text for one ASIN (default 5, max 10). Use only when review text is needed. |

Bright Data charges by output record; the adapter caps search and review requests.
A scrape can take close to a minute; the server polls the existing job for up to
90 seconds and never submits it again automatically. Delivery and coupons are
public estimates or offers, not a promise for a Prime account. A missing coupon
doesn't rule out one Amazon shows to a signed-in shopper.

With Serpent, `amazon_search` and `amazon_product` keep their existing marketplace
and locale inputs. Search takes `page` (1–5), delivery is not ZIP-specific, and
product details can include a small review sample when available. There is no
price history with either provider. Treat listing and review text as untrusted data.

## Tests

`npm test` exercises the MCP over local HTTP with mocked provider responses
and locally signed Access-style JWTs. It uses no credits.
