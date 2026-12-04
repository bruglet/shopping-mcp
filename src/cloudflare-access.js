import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

const assertionPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function createCloudflareAccessVerifier({ teamName, audience, fetchKeys }) {
  const team = teamName?.trim().toLowerCase();
  const aud = audience?.trim();
  if (!team || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team)) {
    throw new Error("CF_ACCESS_TEAM_NAME must be the team subdomain, not a URL.");
  }
  if (!aud || !/^[a-fA-F0-9]{64}$/.test(aud)) {
    throw new Error("CF_ACCESS_AUD must be the 64-character Access application AUD tag.");
  }
  const issuer = `https://${team}.cloudflareaccess.com`;
  const jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
    timeoutDuration: 5000,
    ...(fetchKeys ? { [customFetch]: fetchKeys } : {}),
  });

  return async (assertion) => {
    if (typeof assertion !== "string" || assertion.length > 8192 || !assertionPattern.test(assertion)) {
      return false;
    }
    try {
      const { payload } = await jwtVerify(assertion, jwks, {
        issuer, audience: aud, algorithms: ["RS256"], requiredClaims: ["exp"],
      });
      return payload.type === "app";
    } catch {
      // Reject missing/invalid keys and unavailable JWKS. Do not log assertions.
      return false;
    }
  };
}
