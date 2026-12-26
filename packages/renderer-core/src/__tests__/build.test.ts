import { describe, expect, it } from "vitest";

import { buildRenderTree } from "../build.js";
import { segmentInline } from "../inline.js";
import type { BlockNode } from "../nodes.js";
import type { StandardSiteDocument } from "../types.js";

const AUTHOR = "did:plc:testauthor";

function leafletDoc(
  blocks: Array<Record<string, unknown>>,
  extra?: Partial<StandardSiteDocument>,
): StandardSiteDocument {
  return {
    content: {
      $type: "pub.leaflet.content",
      pages: [{ $type: "pub.leaflet.pages.linearDocument", id: "p1", blocks }],
    },
    authorDid: AUTHOR,
    ...extra,
  };
}

const lf = {
  text: (plaintext: string, facets?: Array<unknown>) => ({
    $type: "pub.leaflet.blocks.text",
    plaintext,
    ...(facets ? { facets } : {}),
  }),
  header: (plaintext: string, level = 2) => ({
    $type: "pub.leaflet.blocks.header",
    level,
    plaintext,
  }),
  image: (cid: string, alt = "") => ({
    $type: "pub.leaflet.blocks.image",
    image: { ref: { $link: cid }, mimeType: "image/png" },
    alt,
  }),
  poll: (uri: string) => ({
    $type: "pub.leaflet.blocks.poll",
    pollRef: { uri },
  }),
  html: (html: string, height?: number) => ({
    $type: "pub.leaflet.blocks.html",
    html,
    ...(height == null ? {} : { height }),
  }),
  unorderedList: (items: Array<string>) => ({
    $type: "pub.leaflet.blocks.unorderedList",
    children: items.map((plaintext) => ({
      $type: "pub.leaflet.blocks.unorderedList#listItem",
      content: { $type: "pub.leaflet.blocks.text", plaintext },
    })),
  }),
};

const alignedEntry = (
  block: Record<string, unknown>,
  alignment: string,
): Record<string, unknown> => ({
  $type: "pub.leaflet.pages.linearDocument#block",
  block,
  alignment,
});

function facet(byteStart: number, byteEnd: number, ...features: Array<object>) {
  return { index: { byteStart, byteEnd }, features };
}

/** buildRenderTree, asserting a non-null tree so tests can use it directly. */
function build(
  doc: StandardSiteDocument,
  opts?: Parameters<typeof buildRenderTree>[1],
) {
  const tree = buildRenderTree(doc, opts);
  if (tree === null) throw new Error("expected a render tree");
  return tree;
}

describe("buildRenderTree — leaflet", () => {
  it("maps blocks onto the unified node vocabulary", () => {
    const tree = build(
      leafletDoc([lf.header("Title", 1), lf.text("Body"), lf.poll("at://p/1")]),
    );
    expect(tree).not.toBeNull();
    expect(tree.format).toBe("pub.leaflet.content");
    expect(tree.children.map((n) => n.type)).toEqual([
      "heading",
      "paragraph",
      "leaflet.poll",
    ]);
    const heading = tree.children[0] as Extract<BlockNode, { type: "heading" }>;
    expect(heading.level).toBe(1);
    expect(heading.text.plaintext).toBe("Title");
  });

  it("resolves blob images to CDN URLs", () => {
    const tree = build(leafletDoc([lf.image("bafycid", "Alt")]));
    const image = tree.children[0] as Extract<BlockNode, { type: "image" }>;
    expect(image.type).toBe("image");
    expect(image.src).toBe(
      `https://cdn.bsky.app/img/feed_fullsize/plain/${encodeURIComponent(
        AUTHOR,
      )}/bafycid@png`,
    );
    expect(image.alt).toBe("Alt");
  });

  it("keeps an image from being zoomable only when it says so", () => {
    const tree = build(
      leafletDoc([
        { ...lf.image("bafystill"), zoomable: false },
        { ...lf.image("bafyopens"), zoomable: true },
        lf.image("bafyunsaid"),
      ]),
    );
    const images = tree.children as Array<
      Extract<BlockNode, { type: "image" }>
    >;
    expect(images.map((image) => image.zoomable)).toEqual([
      false,
      undefined,
      undefined,
    ]);
  });

  it("reads an image's caption, shape and variants", () => {
    const tree = build(
      leafletDoc([
        {
          ...lf.image("bafynarrow", "Alt"),
          aspectRatio: { width: 400, height: 500 },
          caption: { plaintext: " A caption " },
          variants: [
            {
              minWidth: 900,
              image: lf.image("bafylate").image,
              aspectRatio: { width: 2, height: 1 },
            },
            // A second for the same width, and ones without a width: left out.
            { minWidth: 900, image: lf.image("bafysecond").image },
            { image: lf.image("bafynowhere").image },
            { minWidth: "wide", image: lf.image("bafyword").image },
            // No image or usable shape of its own: the block's.
            { minWidth: 480, aspectRatio: { width: 0, height: 1 } },
            // Its own image and no shape: drawn whole.
            { minWidth: 640, image: lf.image("bafywhole").image },
          ],
        },
      ]),
    );
    const image = tree.children[0] as Extract<BlockNode, { type: "image" }>;
    const cdn = (cid: string) =>
      `https://cdn.bsky.app/img/feed_fullsize/plain/${encodeURIComponent(
        AUTHOR,
      )}/${cid}@png`;

    expect(image.caption).toBe("A caption");
    expect(image.aspectRatio).toBe(0.8);
    expect(image.crop).toBe(true);
    expect(image.variants).toEqual([
      { minWidth: 480, src: cdn("bafynarrow"), aspectRatio: 0.8 },
      { minWidth: 640, src: cdn("bafywhole") },
      { minWidth: 900, src: cdn("bafylate"), aspectRatio: 2 },
    ]);
  });

  it("keeps how a page aligns its text, but not a list or an image", () => {
    const token = "pub.leaflet.pages.linearDocument#textAlign";
    const tree = build(
      leafletDoc([
        alignedEntry(lf.text("Centred"), `lex:${token}Center`),
        alignedEntry(lf.header("Right"), "#textAlignRight"),
        alignedEntry(lf.text("Justified"), `lex:${token}Justify`),
        alignedEntry(lf.text("Left"), `lex:${token}Left`),
        alignedEntry(lf.text("Unknown"), "sideways"),
        alignedEntry(lf.unorderedList(["Item"]), `lex:${token}Center`),
        alignedEntry(lf.image("bafycid"), `lex:${token}Center`),
      ]),
      { dropCap: true },
    );

    expect(
      tree.children.map((node) =>
        "alignment" in node ? node.alignment : undefined,
      ),
    ).toEqual([
      "center",
      "right",
      "justify",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // Centred text gets no drop cap.
    expect(tree.children[0]).toMatchObject({ dropCap: false });
  });

  it("leaves an image without them as it was", () => {
    const tree = build(leafletDoc([lf.image("bafycid", "Alt")]));
    const image = tree.children[0] as Extract<BlockNode, { type: "image" }>;
    expect(image.caption).toBeUndefined();
    expect(image.crop).toBeUndefined();
    expect(image.variants).toBeUndefined();
  });

  it("builds blob image URLs on a custom image CDN", () => {
    const tree = build(leafletDoc([lf.image("bafycid", "Alt")]), {
      imageCdn: "https://porxie-bsky.dollware.net/",
    });
    const image = tree.children[0] as Extract<BlockNode, { type: "image" }>;
    expect(image.src).toBe(
      `https://porxie-bsky.dollware.net/img/feed_fullsize/plain/${encodeURIComponent(
        AUTHOR,
      )}/bafycid@png`,
    );
  });

  it("lets resolveImageUrl win over imageCdn", () => {
    const tree = build(leafletDoc([lf.image("bafycid", "Alt")]), {
      imageCdn: "https://porxie-bsky.dollware.net",
      resolveImageUrl: () => "https://example.com/custom.png",
    });
    const image = tree.children[0] as Extract<BlockNode, { type: "image" }>;
    expect(image.src).toBe("https://example.com/custom.png");
  });

  it("collects and numbers footnotes", () => {
    const tree = build(
      leafletDoc([
        lf.text("A claim.[n]", [
          facet(8, 11, {
            $type: "pub.leaflet.richtext.facet#footnote",
            footnoteId: "fn1",
            contentPlaintext: "Evidence.",
          }),
        ]),
      ]),
    );
    expect(tree.footnotes).toHaveLength(1);
    expect(tree.footnotes[0]).toMatchObject({ id: "fn1", number: 1 });
    expect(tree.footnoteNumbers.get("fn1")).toBe(1);
  });

  it("carries an html block through as a sized embed", () => {
    const tree = build(
      leafletDoc([lf.html("<p>widget</p>", 243), lf.text("After")]),
    );
    expect(tree.children.map((n) => n.type)).toEqual([
      "htmlEmbed",
      "paragraph",
    ]);
    const embed = tree.children[0] as Extract<BlockNode, { type: "htmlEmbed" }>;
    expect(embed.html).toBe("<p>widget</p>");
    expect(embed.height).toBe(243);
  });

  it("drops an html block with no markup rather than rendering an empty frame", () => {
    const tree = build(leafletDoc([lf.html("   "), lf.text("After")]));
    expect(tree.children.map((n) => n.type)).toEqual(["paragraph"]);
  });

  it("drops the blocks Leaflet fills in at render time", () => {
    const tree = build(
      leafletDoc([
        { $type: "pub.leaflet.blocks.postHeader" },
        lf.text("Body"),
        { $type: "pub.leaflet.blocks.recommendedPubs" },
        { $type: "pub.leaflet.blocks.reply" },
      ]),
    );
    expect(tree.children.map((n) => n.type)).toEqual(["paragraph"]);
  });

  it("renders a drawing as a self-contained SVG image", () => {
    const tree = build(
      leafletDoc([
        {
          $type: "pub.leaflet.blocks.drawing",
          viewBox: { x: 0, y: 0, width: 200, height: 100 },
          strokes: [
            { points: [0, 0, 500, 10, 10, 500], color: "primary", size: 8 },
          ],
        },
      ]),
    );
    const image = tree.children[0] as Extract<BlockNode, { type: "image" }>;
    expect(image.type).toBe("image");
    expect(image.aspectRatio).toBe(2);
    expect(image.alt).toBe("");
    const svg = decodeURIComponent(
      image.src.replace("data:image/svg+xml,", ""),
    );
    expect(svg).toContain('viewBox="0 0 200 100"');
    expect(svg).toContain('d="M0 0L10 10"');
    expect(svg).toContain('class="stroke-primary"');
    expect(svg).toContain("prefers-color-scheme:dark");
  });

  it("marks where a members-only post's gated part begins", () => {
    const tree = build(
      leafletDoc([
        lf.text("Free part"),
        {
          $type: "pub.leaflet.blocks.membersOnlyDelimiter",
          audience: "paid",
        },
      ]),
    );
    expect(tree.children[1]).toMatchObject({
      type: "callout",
      kind: "note",
      text: { plaintext: "The rest of this post is for paid members." },
    });
  });

  it("builds nested list items", () => {
    const tree = build(leafletDoc([lf.unorderedList(["a", "b"])]));
    const list = tree.children[0] as Extract<BlockNode, { type: "bulletList" }>;
    expect(list.type).toBe("bulletList");
    expect(list.items).toHaveLength(2);
    expect(list.items[0]?.runs[0]?.plaintext).toBe("a");
  });
});

describe("buildRenderTree — options", () => {
  it("marks the first paragraph for a drop cap", () => {
    const tree = build(leafletDoc([lf.text("First"), lf.text("Second")]), {
      dropCap: true,
    });
    const paras = tree.children.filter((n) => n.type === "paragraph");
    expect(
      (paras[0] as Extract<BlockNode, { type: "paragraph" }>).dropCap,
    ).toBe(true);
    expect(
      (paras[1] as Extract<BlockNode, { type: "paragraph" }>).dropCap,
    ).toBe(false);
  });

  it("skips a leading image", () => {
    const tree = build(leafletDoc([lf.image("cid", "hero"), lf.text("Body")]), {
      skipLeadingImage: true,
    });
    expect(tree.children.map((n) => n.type)).toEqual(["paragraph"]);
  });

  it("drops a leading heading matching the description", () => {
    const tree = build(
      leafletDoc([lf.header("Title", 1), lf.text("Body")], {
        description: "Title",
      }),
    );
    expect(tree.children.map((n) => n.type)).toEqual(["paragraph"]);
  });

  it("returns null for an unknown format", () => {
    expect(buildRenderTree({ content: { $type: "com.unknown/x" } })).toBeNull();
  });
});

describe("buildRenderTree — pckt + offprint", () => {
  it("renders pckt blocks", () => {
    const tree = build({
      content: {
        $type: "blog.pckt.content",
        items: [
          { $type: "blog.pckt.block.heading", level: 2, plaintext: "H" },
          { $type: "blog.pckt.block.gallery", ref: "at://g/1" },
        ],
      },
    });
    expect(tree.children.map((n) => n.type)).toEqual([
      "heading",
      "pckt.gallery",
    ]);
  });

  it("renders offprint callouts and components", () => {
    const tree = build({
      content: {
        $type: "app.offprint.content",
        items: [
          {
            $type: "app.offprint.block.callout",
            plaintext: "Note",
            emoji: "💡",
          },
          {
            $type: "app.offprint.block.component",
            component: "at://c/1",
          },
        ],
      },
    });
    expect(tree.children.map((n) => n.type)).toEqual([
      "callout",
      "offprint.component",
    ]);
  });
});

describe("segmentInline", () => {
  it("builds a nested mark tree", () => {
    const nodes = segmentInline({
      plaintext: "Hello bold world",
      facets: [facet(6, 10, { $type: "pub.leaflet.richtext.facet#bold" })],
    });
    expect(nodes[0]).toEqual({ type: "text", value: "Hello " });
    expect(nodes[1]).toMatchObject({ type: "mark", mark: "strong" });
    expect(nodes[2]).toEqual({ type: "text", value: " world" });
  });

  it("produces link and mention nodes", () => {
    const link = segmentInline({
      plaintext: "see here",
      facets: [
        facet(4, 8, {
          $type: "pub.leaflet.richtext.facet#link",
          uri: "https://x.test",
        }),
      ],
    });
    expect(link[1]).toMatchObject({ type: "link", href: "https://x.test" });

    const mention = segmentInline({
      plaintext: "hi @me",
      facets: [
        facet(3, 6, {
          $type: "pub.leaflet.richtext.facet#didMention",
          did: "did:plc:me",
        }),
      ],
    });
    expect(mention[1]).toMatchObject({ type: "mention", did: "did:plc:me" });
  });

  it("resolves footnote reference numbers from the map", () => {
    const nodes = segmentInline(
      {
        plaintext: "x[n]",
        facets: [
          facet(1, 4, {
            $type: "pub.leaflet.richtext.facet#footnote",
            footnoteId: "fn1",
          }),
        ],
      },
      new Map([["fn1", 3]]),
    );
    const ref = nodes.find((n) => n.type === "footnoteRef");
    expect(ref).toMatchObject({
      type: "footnoteRef",
      footnoteId: "fn1",
      number: 3,
    });
  });
});
