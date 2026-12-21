import {
  blobCid,
  cdnImageUrl,
  isSvgBlob,
  svgBlobUrl,
} from "#/server/atproto/blob";

import type { LeafletImageBlock } from "./types";

/** Pull the CID string from a leaflet `image` blob field. */
export function leafletImageCid(image: unknown): string | null {
  return blobCid(image as Parameters<typeof blobCid>[0]);
}

/** Build an image URL for a leaflet `image` blob. Returns null when the blob ref
 *  is missing. Rasters come from the Bluesky CDN, as PNG to preserve alpha; an
 *  SVG comes from the reader's own route, which serves the original. */
export function leafletImageUrl(
  block: LeafletImageBlock,
  did: string,
): string | null {
  const cid = leafletImageCid(block.image);
  if (!cid) return null;
  if (isSvgBlob(block.image)) return svgBlobUrl(did, cid);
  return cdnImageUrl(did, cid, "png");
}

/** Width ÷ height for layout; falls back to 16∶9 when missing or invalid. */
export function leafletImageAspectRatio(block: LeafletImageBlock): number {
  const width = block.aspectRatio?.width;
  const height = block.aspectRatio?.height;
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    width > 0 &&
    height > 0
  ) {
    return width / height;
  }
  return 16 / 9;
}
