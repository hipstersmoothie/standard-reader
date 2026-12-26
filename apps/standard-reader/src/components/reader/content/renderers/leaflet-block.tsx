"use client";

import {
  Disclosure,
  DisclosurePanel,
  DisclosureTitle,
} from "@standard-reader/design-system/disclosure";
import * as stylex from "@stylexjs/stylex";
import { use } from "react";

import { normalizeImageAlt } from "#/lib/document/structured-content/image";
import { leafletPageEmbedLabel, leafletWebsiteSrc } from "#/lib/leaflet/blocks";
import {
  leafletImageAspectRatio,
  leafletImageCaption,
  leafletImageIsCropped,
  leafletImageUrl,
  leafletImageVariants,
} from "#/lib/leaflet/image";
import type { LeafletRenderableBlock } from "#/lib/leaflet/types";
import type { CodeHighlightsByScheme } from "#/lib/theme";

import { articleBodyStyles, textAlignmentStyle } from "../body-styles";
import type { ContentBlobContext } from "../types";
import { LeafletButtonBlockView } from "./leaflet-button";
import { LeafletBlockList } from "./leaflet-canvas";
import { LeafletCanvasContext } from "./leaflet-canvas-context";
import { LeafletDrawingBlockView } from "./leaflet-drawing";
import { LeafletImageGalleryBlockView } from "./leaflet-image-gallery";
import {
  LeafletOrderedListBlockView,
  LeafletUnorderedListBlockView,
} from "./leaflet-list";
import { LeafletMathBlockView } from "./leaflet-math";
import { LeafletMembersOnlyBlockView } from "./leaflet-members-only";
import { LeafletPollBlockView } from "./leaflet-poll";
import { LeafletSeparatorView } from "./leaflet-separator";
import { LeafletSignupBlockView } from "./leaflet-signup";
import { LeafletStandardSitePostBlockView } from "./leaflet-standard-site-post";
import { LeafletStandardSitePublicationBlockView } from "./leaflet-standard-site-publication";
import { BlockquoteBlockView } from "./shared/blockquote-block";
import { BskyPostEmbedView } from "./shared/bsky-post-embed";
import { CodeBlockView } from "./shared/code-block";
import { TextBlockView } from "./shared/faceted-text";
import { HeadingBlockView } from "./shared/heading-block";
import { HorizontalRuleView } from "./shared/horizontal-rule";
import { HtmlEmbedView } from "./shared/html-embed";
import { IframeEmbedView } from "./shared/iframe-embed";
import { ImageFigureView } from "./shared/image-figure";
import { UnknownBlockView } from "./shared/unknown-block";
import { StructuredWebsiteView } from "./structured-views";

interface LeafletBlockViewProps {
  block: LeafletRenderableBlock;
  blobContext?: ContentBlobContext;
  codeHighlights?: CodeHighlightsByScheme;
  /** The post on its own site. */
  articleUrl?: string | null;
  dropCap?: boolean;
  embedded?: boolean;
}

const ALIGNED = new Set(["text", "header", "blockquote", "button"]);

export function LeafletBlockView(props: LeafletBlockViewProps) {
  const { alignment, kind } = props.block;
  const view = <LeafletBlockContent {...props} />;

  return alignment && ALIGNED.has(kind) ? (
    <div {...stylex.props(textAlignmentStyle(alignment))}>{view}</div>
  ) : (
    view
  );
}

function LeafletBlockContent({
  block,
  blobContext,
  codeHighlights,
  articleUrl,
  dropCap = false,
  embedded = false,
}: LeafletBlockViewProps) {
  const canvas = use(LeafletCanvasContext);
  switch (block.kind) {
    case "text": {
      return (
        <TextBlockView
          plaintext={block.block.plaintext}
          facets={block.block.facets}
          textSize={block.block.textSize}
          dropCap={dropCap && !canvas}
          embedded={embedded}
          canvas={canvas}
        />
      );
    }
    case "header": {
      return (
        <HeadingBlockView
          plaintext={block.block.plaintext}
          level={block.block.level}
          facets={block.block.facets}
          embedded={embedded}
          canvas={canvas}
        />
      );
    }
    case "blockquote": {
      return (
        <BlockquoteBlockView
          paragraphs={[
            {
              plaintext: block.block.plaintext,
              facets: block.block.facets,
            },
          ]}
          embedded={embedded}
          canvas={canvas}
        />
      );
    }
    case "horizontalRule": {
      return <HorizontalRuleView embedded={embedded} />;
    }
    case "unorderedList": {
      return (
        <LeafletUnorderedListBlockView
          block={block.block}
          embedded={embedded}
        />
      );
    }
    case "orderedList": {
      return (
        <LeafletOrderedListBlockView block={block.block} embedded={embedded} />
      );
    }
    case "bskyPost": {
      return <BskyPostEmbedView postUri={block.block.postRef?.uri} />;
    }
    case "image": {
      if (!blobContext) return null;
      const src = leafletImageUrl(block.block, blobContext.authorDid);
      if (!src) return null;
      const variants = leafletImageVariants(block.block).flatMap(
        ({ image, ...variant }) => {
          const address = leafletImageUrl({ image }, blobContext.authorDid);
          return address ? [{ ...variant, src: address }] : [];
        },
      );
      return (
        <ImageFigureView
          src={src}
          alt={normalizeImageAlt(block.block.alt)}
          caption={leafletImageCaption(block.block)}
          aspectRatio={leafletImageAspectRatio(block.block)}
          crop={leafletImageIsCropped(block.block)}
          variants={variants}
          fullBleed={block.block.fullBleed}
          uncappedHeight={block.block.uncappedHeight === true}
          lightboxEnabled={block.block.zoomable !== false}
          fit="natural"
          canvas={canvas}
        />
      );
    }
    case "code": {
      return (
        <CodeBlockView
          plaintext={block.block.plaintext}
          language={block.block.language}
          codeHighlights={codeHighlights}
        />
      );
    }
    case "html": {
      return (
        <HtmlEmbedView
          html={block.block.html}
          height={block.block.height}
          aspectRatio={block.block.aspectRatio}
        />
      );
    }
    case "iframe": {
      return (
        <IframeEmbedView
          url={block.block.url ?? ""}
          height={block.block.height}
          aspectRatio={block.block.aspectRatio}
        />
      );
    }
    case "website": {
      const src = leafletWebsiteSrc(block.block);
      if (!src) return null;
      return (
        <StructuredWebsiteView
          src={src}
          title={block.block.title}
          description={block.block.description}
        />
      );
    }
    case "math": {
      return <LeafletMathBlockView block={block.block} />;
    }
    case "button": {
      return <LeafletButtonBlockView block={block.block} />;
    }
    case "poll": {
      return <LeafletPollBlockView block={block.block} />;
    }
    case "separator": {
      return <LeafletSeparatorView />;
    }
    case "standardSitePost": {
      return <LeafletStandardSitePostBlockView block={block.block} />;
    }
    case "standardSitePublication": {
      return <LeafletStandardSitePublicationBlockView block={block.block} />;
    }
    case "imageGallery": {
      return (
        <LeafletImageGalleryBlockView
          block={block.block}
          blobContext={blobContext}
        />
      );
    }
    case "signup": {
      return <LeafletSignupBlockView />;
    }
    case "drawing": {
      return <LeafletDrawingBlockView block={block.block} canvas={canvas} />;
    }
    case "membersOnlyDelimiter": {
      return (
        <LeafletMembersOnlyBlockView
          block={block.block}
          articleUrl={articleUrl}
        />
      );
    }
    case "pageEmbed": {
      return (
        <LeafletPageEmbedView
          blocks={block.blocks}
          blobContext={blobContext}
          codeHighlights={codeHighlights}
          articleUrl={articleUrl}
        />
      );
    }
    case "unknown": {
      return <UnknownBlockView blockType={block.blockType} />;
    }
  }
}

function LeafletPageEmbedView({
  blocks,
  blobContext,
  codeHighlights,
  articleUrl,
}: {
  blocks: Array<LeafletRenderableBlock>;
  blobContext?: ContentBlobContext;
  codeHighlights?: CodeHighlightsByScheme;
  articleUrl?: string | null;
}) {
  if (blocks.length === 0) return null;

  const title = leafletPageEmbedLabel(blocks);
  let skippedTitleHeader = false;
  const bodyBlocks = blocks.filter((block) => {
    if (
      title &&
      !skippedTitleHeader &&
      block.kind === "header" &&
      block.block.plaintext.trim() === title
    ) {
      skippedTitleHeader = true;
      return false;
    }
    return true;
  });

  const label = title ?? "Linked page";

  return (
    <Disclosure size="sm" style={articleBodyStyles.pageEmbedDisclosure}>
      <DisclosureTitle aria-label={`Toggle ${label}`}>{label}</DisclosureTitle>
      {bodyBlocks.length > 0 ? (
        <DisclosurePanel contentStyle={articleBodyStyles.pageEmbedPanelContent}>
          {/* A linked page's own blocks start a fresh canvas nesting: the
              page embed itself may sit on a canvas, but what it opens does
              not. */}
          <LeafletCanvasContext value={false}>
            <LeafletBlockList
              entries={bodyBlocks.map((block, index) => ({ block, index }))}
              blobContext={blobContext}
              renderBlock={(block) => (
                <LeafletBlockView
                  block={block}
                  blobContext={blobContext}
                  codeHighlights={codeHighlights}
                  articleUrl={articleUrl}
                  embedded
                />
              )}
            />
          </LeafletCanvasContext>
        </DisclosurePanel>
      ) : null}
    </Disclosure>
  );
}
