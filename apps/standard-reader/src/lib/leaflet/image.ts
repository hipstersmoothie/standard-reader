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

/** One of an image block's `variants`, with what it leaves out filled in. */
export interface LeafletImageVariant {
  /** The narrowest figure, in CSS pixels, this rendering is for. */
  minWidth: number;
  /** The variant's own blob, or the block's when it has none. */
  image: unknown;
  /** Width ÷ height of the shape `image` covers. Without one it is drawn whole. */
  aspectRatio?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Width ÷ height of a `{ width, height }` pair, when it is a real shape. */
function ratioOf(value: unknown): number | undefined {
  if (!isObject(value)) return undefined;
  const { width, height } = value;
  return typeof width === "number" &&
    typeof height === "number" &&
    width > 0 &&
    height > 0
    ? width / height
    : undefined;
}

/** The caption's text. Its facets aren't read yet: a caption is drawn plain. */
export function leafletImageCaption(
  block: LeafletImageBlock,
): string | undefined {
  if (!isObject(block.caption)) return undefined;
  const { plaintext } = block.caption;
  return typeof plaintext === "string" && plaintext.trim()
    ? plaintext.trim()
    : undefined;
}

/** Whether the block gives a shape to crop its image to, not only a fallback. */
export function leafletImageIsCropped(block: LeafletImageBlock): boolean {
  return ratioOf(block.aspectRatio) !== undefined;
}

/**
 * The block's `variants`: renderings for a wider figure than its own fields are for,
 * narrowest first. One without a usable `minWidth`, or a second for the same width, is
 * left out. The widest one the figure has room for is the one to draw.
 */
export function leafletImageVariants(
  block: LeafletImageBlock,
): Array<LeafletImageVariant> {
  if (!Array.isArray(block.variants)) return [];
  const given: Array<unknown> = block.variants;
  const found = new Map<number, LeafletImageVariant>();

  for (const variant of given) {
    if (!isObject(variant)) continue;
    const { minWidth } = variant;
    if (
      typeof minWidth !== "number" ||
      !Number.isInteger(minWidth) ||
      minWidth <= 0 ||
      found.has(minWidth)
    ) {
      continue;
    }

    const own = variant.image !== undefined && variant.image !== null;
    const aspectRatio =
      ratioOf(variant.aspectRatio) ??
      (own ? undefined : ratioOf(block.aspectRatio));

    found.set(minWidth, {
      minWidth,
      image: own ? variant.image : block.image,
      ...(aspectRatio === undefined ? {} : { aspectRatio }),
    });
  }

  return [...found.values()].toSorted((a, b) => a.minWidth - b.minWidth);
}
