import { afterEach, describe, expect, it, vi } from "vitest";

import {
  leafletImageCaption,
  leafletImageIsCropped,
  leafletImageUrl,
  leafletImageVariants,
} from "./image";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const CID = "bafkreihl6pndcndcvpsg4mrccrqkasbnap7jim7s5t7mvcla65ej3rvsa4";

function imageBlock(mimeType: string) {
  return {
    $type: "pub.leaflet.blocks.image" as const,
    image: { $type: "blob" as const, ref: { $link: CID }, mimeType, size: 1 },
    aspectRatio: { width: 4, height: 3 },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("leafletImageUrl", () => {
  it("sends a raster image to the Bluesky CDN as PNG", () => {
    expect(leafletImageUrl(imageBlock("image/png"), DID)).toBe(
      `https://cdn.bsky.app/img/feed_fullsize/plain/${encodeURIComponent(DID)}/${CID}@png`,
    );
  });

  it("sends an SVG to the reader's own route, as an absolute URL", () => {
    vi.stubEnv("PUBLIC_URL", "https://reader.example/");
    vi.stubEnv("RAILWAY_PUBLIC_DOMAIN", "");
    expect(leafletImageUrl(imageBlock("image/svg+xml"), DID)).toBe(
      `https://reader.example/api/blob/svg/${encodeURIComponent(DID)}/${CID}`,
    );
  });

  it("returns null when the blob ref is missing", () => {
    expect(
      leafletImageUrl({ $type: "pub.leaflet.blocks.image" as const }, DID),
    ).toBeNull();
  });
});

const blob = (cid: string) => ({ ref: { $link: cid }, mimeType: "image/png" });

describe("leaflet image hints", () => {
  it("reads nothing from a block without them", () => {
    const block = { image: blob("a") };
    expect(leafletImageCaption(block)).toBeUndefined();
    expect(leafletImageIsCropped(block)).toBe(false);
    expect(leafletImageVariants(block)).toEqual([]);
  });

  it("reads the caption's text, and whether there is a shape to crop to", () => {
    expect(leafletImageCaption({ caption: { plaintext: " Hi " } })).toBe("Hi");
    expect(leafletImageCaption({ caption: "Hi" })).toBeUndefined();
    expect(
      leafletImageIsCropped({ aspectRatio: { width: 3, height: 4 } }),
    ).toBe(true);
    expect(leafletImageIsCropped({ aspectRatio: { width: 3 } })).toBe(false);
  });

  it("gives one variant for each width, narrowest first", () => {
    const variants = leafletImageVariants({
      image: blob("narrow"),
      aspectRatio: { width: 4, height: 5 },
      variants: [
        {
          minWidth: 640,
          image: blob("wide"),
          aspectRatio: { width: 16, height: 9 },
        },
        { minWidth: 480, aspectRatio: { width: 2, height: 1 } },
        { minWidth: 500 },
        { minWidth: 560, image: blob("whole") },
        { minWidth: 480, image: blob("second") },
        { minWidth: -1, image: blob("negative") },
        { image: blob("anywhere") },
        "not a variant",
      ],
    });

    expect(variants).toEqual([
      // No image of its own: the block's, in the variant's shape or the block's.
      { minWidth: 480, image: blob("narrow"), aspectRatio: 2 },
      { minWidth: 500, image: blob("narrow"), aspectRatio: 0.8 },
      // Its own image isn't cropped to the block's shape.
      { minWidth: 560, image: blob("whole") },
      { minWidth: 640, image: blob("wide"), aspectRatio: 16 / 9 },
    ]);
  });
});
