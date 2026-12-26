import type { CalloutKind } from "@standard-reader/renderer-core";
import type { ComponentType, ReactNode } from "react";

import type {
  AspectRatio,
  ImageVariant,
  TableRow,
  TextAlignment,
} from "../types";

/**
 * Components come in two categories:
 *
 * - **Shared** components render the block and inline vocabulary that every
 *   content format has in common (paragraphs, headings, images, code, lists,
 *   inline marks, …). Override these once and they apply across Leaflet, pckt,
 *   Offprint and every third-party format.
 * - **Platform** components render the blocks unique to a single publishing
 *   platform (a Leaflet poll, a pckt gallery, an Offprint component, …). These
 *   are the interactive, often data-backed embeds; the headless defaults render
 *   inert placeholders, so supply your own to make them live.
 */

// ---------------------------------------------------------------------------
// Inline (facet) components — shared
// ---------------------------------------------------------------------------

export interface MentionProps {
  /** AT-URI target of an `atMention` (e.g. a publication or document record). */
  atUri?: string;
  /** DID target of a `didMention`. */
  did?: string;
  /** The mention's display text. */
  children: ReactNode;
}

export interface FacetLinkProps {
  href: string;
  children: ReactNode;
}

export interface FootnoteReferenceProps {
  /** Stable id shared by the inline reference and the endnote entry. */
  footnoteId: string;
  /** 1-based display number, or `null` when the note has no registered entry. */
  number: number | null;
  /** The footnote body as plaintext, for a hover preview. */
  contentPlaintext?: string;
}

export interface MarkProps {
  children: ReactNode;
}

export interface FacetTextProps {
  plaintext: string;
  /** Raw AT-Proto facets (byte-indexed), in any supported format's dialect. */
  facets?: Array<unknown>;
}

/** The inline components applied to spans of rich text. */
export interface InlineComponents {
  /** Top-level renderer for a run of faceted plaintext. Override this to take
   *  full control of inline formatting; otherwise it composes the marks below. */
  FacetText: ComponentType<FacetTextProps>;
  Strong: ComponentType<MarkProps>;
  Emphasis: ComponentType<MarkProps>;
  InlineCode: ComponentType<MarkProps>;
  Underline: ComponentType<MarkProps>;
  Strikethrough: ComponentType<MarkProps>;
  Highlight: ComponentType<MarkProps>;
  Link: ComponentType<FacetLinkProps>;
  Mention: ComponentType<MentionProps>;
  FootnoteReference: ComponentType<FootnoteReferenceProps>;
}

// ---------------------------------------------------------------------------
// Block components — shared
// ---------------------------------------------------------------------------

export interface RootProps {
  children: ReactNode;
}

export interface ParagraphProps {
  children: ReactNode;
  /** True for the body's first paragraph when drop caps are enabled. */
  dropCap?: boolean;
  /** Set when the text doesn't sit at the start. */
  alignment?: TextAlignment;
}

export interface HeadingProps {
  /** 1–6. */
  level: number;
  /**
   * The heading's text with no markup — for deriving an anchor id or an
   * outline entry without walking `children`.
   */
  plaintext: string;
  /** Set when the text doesn't sit at the start. */
  alignment?: TextAlignment;
  children: ReactNode;
}

export interface BlockquoteProps {
  /** Set when the text doesn't sit at the start. */
  alignment?: TextAlignment;
  /** One rendered paragraph per quoted line. */
  children: ReactNode;
}

export interface CalloutProps {
  emoji?: string;
  color?: string;
  /** Normalized visual family for a `[!TYPE]` callout. */
  kind?: CalloutKind;
  /** Author-supplied title from the marker line. */
  title?: string;
  /** Set only when the callout was marked collapsible. */
  fold?: "open" | "closed";
  children: ReactNode;
}

export interface HtmlProps {
  html: string;
}

export interface HtmlEmbedProps {
  html: string;
  height?: number;
  aspectRatio?: { width?: number; height?: number };
}

export interface ListProps {
  children: ReactNode;
}

export interface OrderedListProps {
  start?: number;
  children: ReactNode;
}

export interface ListItemProps {
  children: ReactNode;
}

export interface TaskListItemProps {
  checked?: boolean;
  children: ReactNode;
}

export interface CodeProps {
  code: string;
  language?: string;
}

export interface ImageProps {
  src: string;
  alt: string;
  aspectRatio?: AspectRatio;
  /** Leaflet full-bleed images request edge-to-edge layout. */
  fullBleed?: boolean;
  /** The image asks not to have its height limited. */
  uncappedHeight?: boolean;
  /** `false` when the image isn't one to open larger. */
  zoomable?: boolean;
  /** Optional caption, for formats that carry one apart from the alt text. */
  caption?: string;
  /** Whether to crop the image to `aspectRatio`, not only lay it out by it. */
  crop?: boolean;
  /**
   * Renderings for a wider figure, narrowest first. One applies once the
   * figure is at least its `minWidth` CSS pixels wide (or the renderer's own
   * threshold for its `size`), and the widest that applies is the one to
   * draw. `src` and `aspectRatio` are for the figure at its narrowest.
   */
  variants?: Array<ImageVariant>;
}

export interface IframeProps {
  url: string;
  height?: number;
  aspectRatio?: { width?: number; height?: number };
}

export interface WebsiteProps {
  src: string;
  title?: string;
  description?: string;
  previewImage?: string;
}

export interface TableProps {
  rows: Array<TableRow>;
}

export interface MathProps {
  tex: string;
}

export interface ButtonProps {
  text: string;
  href: string;
  caption?: string;
  alignment?: string;
}

export interface BlueskyEmbedProps {
  postUri: string;
}

export interface ImageCollectionImage {
  src: string;
  alt: string;
  aspectRatio?: AspectRatio;
}

export interface ImageCollectionProps {
  images: Array<ImageCollectionImage>;
  caption?: string;
  /** "grid" | "carousel" — the layout the source requested. */
  layout?: string;
}

export interface ImageDiffProps {
  before: ImageCollectionImage;
  after: ImageCollectionImage;
  caption?: string;
  labels?: [string?, string?];
}

export interface FootnotesProps {
  children: ReactNode;
}

export interface FootnoteItemProps {
  id: string;
  number: number;
  children: ReactNode;
}

export interface UnknownBlockProps {
  blockType: string;
}

/** The block components shared by every content format. */
export interface SharedBlockComponents {
  /** Wraps the whole rendered body. */
  Root: ComponentType<RootProps>;
  Paragraph: ComponentType<ParagraphProps>;
  Heading: ComponentType<HeadingProps>;
  Blockquote: ComponentType<BlockquoteProps>;
  Callout: ComponentType<CalloutProps>;
  /**
   * A raw HTML block from a markdown document. Renders nothing by default:
   * injecting untrusted markup is the host's decision, with the host's own
   * sanitizer. Supply this component to render it.
   */
  Html: ComponentType<HtmlProps>;
  /**
   * A self-contained HTML embed (Leaflet's `pub.leaflet.blocks.html`). Unlike
   * `Html`, this one renders by default, inside a sandboxed `srcdoc` iframe as
   * the format specifies. If you override it, keep the sandbox and keep
   * `allow-same-origin` out of it — with `srcdoc` that grants the embed your
   * own origin.
   */
  HtmlEmbed: ComponentType<HtmlEmbedProps>;
  HorizontalRule: ComponentType<Record<string, never>>;
  BulletList: ComponentType<ListProps>;
  OrderedList: ComponentType<OrderedListProps>;
  ListItem: ComponentType<ListItemProps>;
  TaskList: ComponentType<ListProps>;
  TaskListItem: ComponentType<TaskListItemProps>;
  Code: ComponentType<CodeProps>;
  Image: ComponentType<ImageProps>;
  Iframe: ComponentType<IframeProps>;
  Website: ComponentType<WebsiteProps>;
  Table: ComponentType<TableProps>;
  Math: ComponentType<MathProps>;
  Button: ComponentType<ButtonProps>;
  BlueskyEmbed: ComponentType<BlueskyEmbedProps>;
  ImageGrid: ComponentType<ImageCollectionProps>;
  ImageCarousel: ComponentType<ImageCollectionProps>;
  ImageDiff: ComponentType<ImageDiffProps>;
  Footnotes: ComponentType<FootnotesProps>;
  FootnoteItem: ComponentType<FootnoteItemProps>;
  Unknown: ComponentType<UnknownBlockProps>;
}

export type SharedComponents = SharedBlockComponents & InlineComponents;

// ---------------------------------------------------------------------------
// Platform components
// ---------------------------------------------------------------------------

export interface LeafletPollProps {
  /** AT-URI of the poll record. */
  pollUri: string;
}

export interface LeafletStandardSitePostProps {
  /** AT-URI of the embedded `site.standard.document`. */
  uri: string;
}

export interface LeafletStandardSitePublicationProps {
  /** AT-URI of the embedded `site.standard.publication`. */
  uri: string;
  cid?: string;
  showPublicationTheme?: boolean;
}

export interface LeafletPageEmbedProps {
  pageId: string;
  pageType?: string;
  /** The embedded page's rendered blocks. */
  children: ReactNode;
}

export interface LeafletComponents {
  Poll: ComponentType<LeafletPollProps>;
  Signup: ComponentType<Record<string, never>>;
  Separator: ComponentType<Record<string, never>>;
  StandardSitePost: ComponentType<LeafletStandardSitePostProps>;
  StandardSitePublication: ComponentType<LeafletStandardSitePublicationProps>;
  PageEmbed: ComponentType<LeafletPageEmbedProps>;
}

export interface PcktGalleryProps {
  /** AT-URI of the gallery blob record. */
  ref: string;
}

export interface PcktNoteEmbedProps {
  /** AT-URI of the embedded `blog.pckt.mini.post`. */
  uri?: string;
  cid?: string;
}

export interface PcktComponents {
  Gallery: ComponentType<PcktGalleryProps>;
  NoteEmbed: ComponentType<PcktNoteEmbedProps>;
}

export interface OffprintComponentProps {
  /** AT-URI of the `app.offprint.component` record to resolve on read. */
  componentUri: string;
}

export interface OffprintComponents {
  Component: ComponentType<OffprintComponentProps>;
}

// ---------------------------------------------------------------------------
// Aggregate registry
// ---------------------------------------------------------------------------

/** The fully-resolved component registry used internally after merging. */
export interface RendererComponents {
  shared: SharedComponents;
  leaflet: LeafletComponents;
  pckt: PcktComponents;
  offprint: OffprintComponents;
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K];
};

/**
 * The `components` prop shape: override any subset of components; everything
 * else falls back to the unstyled defaults.
 */
export type RendererComponentsInput = DeepPartial<RendererComponents>;
