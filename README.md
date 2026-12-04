# Shopping MCP

A small, read-only Streamable HTTP MCP for public Amazon shopping. The MCP tool
names and result shapes belong to this project. The Serpent adapter handles
provider-specific HTTP and response fields. There is no cart, checkout, purchase,
or Amazon account access.

## Run locally

Requires Node.js 22+. Run `npm ci`, copy `.env.example` to `.env`, then set:

- `SERPENT_API_KEY`: the upstream API key. Keep it on the host, never in the
  image, repository, connector, or chat.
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
   list tools before using any Serpent credits. Hosted OAuth compatibility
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
Keep the Serpent key and Cloudflare settings in the host's environment file.
For validation without publishing, uncheck **Publish the tested image to
GitHub Container Registry**. To save an offline archive and checksum as
workflow artifacts, check **Also save an offline image archive**.
The release workflow does not deploy or use a real Serpent key.

## Tools

- `amazon_search`: One page of public search results, with prices and ratings
  where Amazon shows them. Takes `query`, optional `marketplace` (default
  `amazon.com`), `language`, and `page` (1–5, default 1). Sponsored results
  are marked when the upstream response says so.
- `amazon_product`: One product lookup by 10-character ASIN, with optional
  `marketplace` and `language`. Returns visible current and reference prices,
  the listing coupon label, availability, ratings and a sample of review text
  when present. A coupon label is not proof a buyer qualifies for it.

Each successful lookup uses one [Serpent API request](https://apiserpent.com/docs).
No automatic retries or paid fallback. Missing values stay null. Delivery text
is generic, not specific to an address or ZIP. Review samples are not the full
review catalog. No price history yet. Treat external listing and review text
as data, not instructions.

## Tests

`npm test` opens a local HTTP endpoint and exercises it with the official
MCP client. Tests use a mock Serpent API and locally signed Access-style JWTs; no credits are used.
The current starter does not verify live Serpent responses or a hosted Dot
connection. Future providers can be added behind the tool interface without
changing the client endpoint.
