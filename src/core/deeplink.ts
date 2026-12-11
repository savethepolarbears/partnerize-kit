import { PZ_ID_REGEX } from "./config.js";
import { PartnerizeError } from "./errors.js";

export interface PrfDeepLinkOptions {
  camref: string;
  creativeref?: string;
  pubref?: string;
  adref?: string;
  destinationUrl?: string;
  trackingDomain?: string;
  /**
   * Controls percent-encoding of the `destination:` segment:
   * - `undefined` (default, auto): emits bare origin/path URLs raw (matching Partnerize's
   *   `destination:http://test.com` server examples) and automatically percent-encodes
   *   whenever the URL contains `?query` or `#fragment` so browsers do not strip `#`
   *   anchors or attach merchant query parameters onto `prf.hn`.
   * - `true`: always percent-encode `destinationUrl`.
   * - `false`: always emit raw `destinationUrl`.
   */
  encodeDestination?: boolean;
}

export interface BuiltPrfDeepLink {
  trackingUrl: string;
  camref: string;
  creativeref: string | null;
  pubref: string | null;
  adref: string | null;
  destinationUrl: string | null;
  destinationEncoded: boolean;
  linkRel: "nofollow sponsored noopener";
}

function sanitizeTrackingSegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[/\r\n]/.test(trimmed)) {
    throw new PartnerizeError(
      `Invalid Partnerize ${label} '${value}': cannot contain slashes or newlines.`,
      { category: "USAGE", code: "INVALID_TRACKING_SEGMENT" }
    );
  }
  return encodeURIComponent(trimmed);
}

function normalizeTrackingDomain(rawDomain?: string): string {
  const input = rawDomain?.trim() || "https://prf.hn";
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input) ? input : `https://${input}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new PartnerizeError(`Invalid trackingDomain '${rawDomain}'. Expected an http(s) host such as https://prf.hn.`, {
      category: "USAGE",
      code: "INVALID_TRACKING_DOMAIN",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PartnerizeError(`Unsupported trackingDomain protocol '${parsed.protocol}'.`, {
      category: "USAGE",
      code: "INVALID_TRACKING_DOMAIN",
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== "/" && parsed.pathname !== "")) {
    throw new PartnerizeError(
      `Invalid trackingDomain '${rawDomain}': provide origin/host only without credentials, path, query, or fragment.`,
      { category: "USAGE", code: "INVALID_TRACKING_DOMAIN" }
    );
  }
  return parsed.origin;
}

export function extractCamrefFromTrackingUrl(trackingLink?: string | null): string | null {
  if (!trackingLink) return null;
  const match = /\/camref:([a-zA-Z0-9_-]+)/.exec(trackingLink);
  return match?.[1] ?? null;
}

/**
 * Enforces Partnerize's mandatory prf.hn parameter sequence:
 * camref -> creativeref -> pubref -> ar (adref) -> destination
 */
export function buildPrfDeepLink(options: PrfDeepLinkOptions): BuiltPrfDeepLink {
  const camref = options.camref.trim();
  if (!PZ_ID_REGEX.test(camref)) {
    throw new PartnerizeError(`Invalid camref '${options.camref}'. Expected alphanumeric Partnerize camref.`, {
      category: "USAGE",
      code: "INVALID_CAMREF",
    });
  }

  const normalizedHost = normalizeTrackingDomain(options.trackingDomain);
  const segments: string[] = [`${normalizedHost}/click/camref:${camref}`];

  const creativeref = options.creativeref?.trim() || null;
  if (creativeref) {
    if (!PZ_ID_REGEX.test(creativeref)) {
      throw new PartnerizeError(`Invalid creativeref '${creativeref}'.`, {
        category: "USAGE",
        code: "INVALID_CREATIVEREF",
      });
    }
    segments.push(`creativeref:${creativeref}`);
  }

  const pubref = options.pubref?.trim() || null;
  if (pubref) {
    segments.push(`pubref:${sanitizeTrackingSegment("pubref", pubref)}`);
  }

  const adref = options.adref?.trim() || null;
  if (adref) {
    segments.push(`ar:${sanitizeTrackingSegment("adref", adref)}`);
  }

  const destinationUrl = options.destinationUrl?.trim() || null;
  let destinationEncoded = false;
  if (destinationUrl) {
    let parsed: URL;
    try {
      parsed = new URL(destinationUrl);
    } catch {
      throw new PartnerizeError(`Invalid destinationUrl '${destinationUrl}'. Full http(s) URL required.`, {
        category: "USAGE",
        code: "INVALID_DESTINATION_URL",
      });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new PartnerizeError(`Unsupported destinationUrl protocol '${parsed.protocol}'.`, {
        category: "USAGE",
        code: "INVALID_DESTINATION_URL",
      });
    }

    const shouldEncode =
      options.encodeDestination !== undefined
        ? options.encodeDestination
        : Boolean(parsed.search || parsed.hash);
    destinationEncoded = shouldEncode;

    const serializedDest = shouldEncode ? encodeURIComponent(parsed.toString()) : parsed.toString();
    segments.push(`destination:${serializedDest}`);
  }

  return {
    trackingUrl: segments.join("/"),
    camref,
    creativeref,
    pubref,
    adref,
    destinationUrl,
    destinationEncoded,
    linkRel: "nofollow sponsored noopener",
  };
}
