import { PZ_ID_REGEX } from "./config.js";

export interface PrfDeepLinkOptions {
  camref: string;
  creativeref?: string;
  pubref?: string;
  adref?: string;
  destinationUrl?: string;
  trackingDomain?: string;
  /**
   * Official server-generated tracking_url examples (api-docs.partnerize.com)
   * emit the destination RAW (e.g. `destination:http://test.com`), so raw is
   * the default. Set true to percent-encode the destination segment.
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
  linkRel: "nofollow sponsored noopener";
}

function sanitizeTrackingSegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[/\r\n]/.test(trimmed)) {
    throw new Error(`Invalid Partnerize ${label} '${value}': cannot contain slashes or newlines.`);
  }
  return encodeURIComponent(trimmed);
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
    throw new Error(`Invalid camref '${options.camref}'. Expected alphanumeric Partnerize camref.`);
  }

  const rawDomain = options.trackingDomain?.trim() || "https://prf.hn";
  const normalizedHost = /^https?:\/\//i.test(rawDomain)
    ? rawDomain.replace(/\/+$/, "")
    : `https://${rawDomain.replace(/\/+$/, "")}`;

  const segments: string[] = [`${normalizedHost}/click/camref:${camref}`];

  const creativeref = options.creativeref?.trim() || null;
  if (creativeref) {
    if (!PZ_ID_REGEX.test(creativeref)) {
      throw new Error(`Invalid creativeref '${creativeref}'.`);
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
  if (destinationUrl) {
    let parsed: URL;
    try {
      parsed = new URL(destinationUrl);
    } catch {
      throw new Error(`Invalid destinationUrl '${destinationUrl}'. Full http(s) URL required.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported destinationUrl protocol '${parsed.protocol}'.`);
    }
    const serializedDest =
      options.encodeDestination === true ? encodeURIComponent(parsed.toString()) : parsed.toString();
    segments.push(`destination:${serializedDest}`);
  }

  return {
    trackingUrl: segments.join("/"),
    camref,
    creativeref,
    pubref,
    adref,
    destinationUrl,
    linkRel: "nofollow sponsored noopener",
  };
}
