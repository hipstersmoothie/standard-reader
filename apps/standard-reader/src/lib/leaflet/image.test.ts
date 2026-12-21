import { afterEach, describe, expect, it, vi } from "vitest";

import { leafletImageUrl } from "./image";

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
