import { createFileRoute } from "@tanstack/react-router";
import { and, eq, sql } from "drizzle-orm";

import { db } from "#/db/index.server";
import * as schema from "#/db/schema";
import { getBlobUrl } from "#/server/atproto/blob";
import { authorPds } from "#/server/atproto/identity";

/**
 * Serves an SVG blob from its author's PDS, unchanged, for `<img src>`.
 *
 * Every other image goes through the Bluesky image CDN (`cdnImageUrl`). That
 * CDN only returns rasters: it turns an SVG into a large PNG/WebP, which is no
 * longer sharp at every size, drops its `prefers-color-scheme` styles and its
 * animation, and weighs many times more. A PDS serves the original, but as a
 * `private` attachment that no cache may hold. This route sits between the two,
 * for SVG only.
 *
 * Caching — the reason this is cheap to run:
 * - A blob is addressed by its content, so a successful answer never changes.
 *   It is sent `public, max-age=31536000, immutable` with the CID as its ETag
 *   and no cookie, which is everything Railway's CDN needs to keep it at the
 *   edge (https://docs.railway.com/networking/cdn). With "Enable CDN Caching"
 *   on for the web service, each drawing reaches this handler about once; later
 *   requests are answered at the edge, compressed there, and cost the service
 *   no compute or egress. Without it, browsers still cache it for good.
 * - Refusals are cached briefly, so a burst of bad requests is absorbed too.
 *   Upstream failures are never cached.
 *
 * Safety:
 * - Only blobs that an indexed document by that author refers to are served,
 *   so this cannot be used to relay arbitrary files through the reader.
 * - The sandboxing policy means that opening this address directly runs
 *   nothing on the reader's origin. Inside an `<img>` a browser never runs an
 *   SVG's scripts or loads anything it refers to.
 */

const SVG = "image/svg+xml";
/** Leaflet's limit for an image blob; nothing larger can be a document image. */
const MAX_BYTES = 1_000_000;
const UPSTREAM_TIMEOUT_MS = 10_000;

const DID = /^did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.%:-]{1,253})$/;
/** CIDv1 in base32, the form blob refs use. Also keeps the LIKE below literal. */
const CID = /^b[a-z2-7]{20,120}$/;

const CACHE_FOREVER = "public, max-age=31536000, immutable";
const CACHE_REFUSAL = "public, max-age=300";

function refuse(status: number, message: string, cache = CACHE_REFUSAL) {
  return new Response(message, {
    status,
    headers: {
      "Cache-Control": cache,
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Whether a request's `Accept` header allows an SVG: it names the type, covers
 * it with a wildcard, or is absent. A type listed with `q=0` is one refused.
 */
function acceptsSvg(accept: string | null): boolean {
  if (!accept) return true;
  return accept.split(",").some((entry) => {
    const [type, ...params] = entry
      .toLowerCase()
      .split(";")
      .map((part) => part.trim());
    if (type !== SVG && type !== "image/*" && type !== "*/*") return false;
    const quality = params.find((param) => param.startsWith("q="));
    return !quality || Number(quality.slice(2)) > 0;
  });
}

/** Whether a stored document by `did` refers to the blob `cid`. */
async function isReferenced(did: string, cid: string): Promise<boolean> {
  const doc = schema.documents;
  const rows = await db
    .select({ uri: doc.uri })
    .from(doc)
    .where(
      and(eq(doc.did, did), sql`${doc.contentJson}::text like ${`%${cid}%`}`),
    )
    .limit(1);
  return rows.length > 0;
}

export const Route = createFileRoute("/api/blob/svg/$did/$cid")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const { did, cid } = params;
        if (!DID.test(did) || !CID.test(cid)) {
          return refuse(400, "Bad Request");
        }

        // This address only ever holds an SVG, so a client that rules one out
        // is told so before any lookup. Never cached: the cache stores one
        // answer per address, and the next client may well accept it.
        if (!acceptsSvg(request.headers.get("accept"))) {
          return refuse(406, "Not Acceptable", "no-store");
        }

        const etag = `"${cid}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: { "Cache-Control": CACHE_FOREVER, ETag: etag },
          });
        }

        try {
          if (!(await isReferenced(did, cid))) {
            return refuse(404, "Not Found");
          }
          const pds = await authorPds(did);
          if (!pds) return refuse(404, "Not Found");

          const upstream = await fetch(getBlobUrl(pds, did, cid), {
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (upstream.status === 400 || upstream.status === 404) {
            return refuse(404, "Not Found");
          }
          if (!upstream.ok) return refuse(502, "Bad Gateway", "no-store");

          const type = upstream.headers.get("content-type") ?? "";
          if (!type.toLowerCase().startsWith(SVG)) {
            return refuse(415, "Not an SVG");
          }
          const declared = Number(upstream.headers.get("content-length") ?? 0);
          if (declared > MAX_BYTES) return refuse(413, "Too Large");
          const body = await upstream.arrayBuffer();
          if (body.byteLength > MAX_BYTES) return refuse(413, "Too Large");

          return new Response(body, {
            headers: {
              "Cache-Control": CACHE_FOREVER,
              "Content-Security-Policy":
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
              "Content-Type": `${SVG}; charset=utf-8`,
              ETag: etag,
              "X-Content-Type-Options": "nosniff",
            },
          });
        } catch {
          return refuse(502, "Bad Gateway", "no-store");
        }
      },
    },
  },
});
