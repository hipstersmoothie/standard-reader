"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { Alert } from "@standard-reader/design-system/alert";
import { Avatar } from "@standard-reader/design-system/avatar";
import { Button } from "@standard-reader/design-system/button";
import { DirectionalIcon } from "@standard-reader/design-system/directional-icon";
import { Flex } from "@standard-reader/design-system/flex";
import { IconButton } from "@standard-reader/design-system/icon-button";
import { useResolveImageSrc } from "@standard-reader/design-system/image-source";
import { Lightbox } from "@standard-reader/design-system/lightbox";
import {
  LIGHTBOX_IMAGE_TRANSITION_NAME,
  startLightboxViewTransition,
} from "@standard-reader/design-system/lightbox/transition";
import { Menu, MenuItem } from "@standard-reader/design-system/menu";
import {
  animationDuration,
  animationTimingFunction,
} from "@standard-reader/design-system/theme/animations.stylex";
import {
  criticalColor,
  primaryColor,
  uiColor,
} from "@standard-reader/design-system/theme/color.stylex";
import { mediaQueries } from "@standard-reader/design-system/theme/media-queries.stylex";
import { radius } from "@standard-reader/design-system/theme/radius.stylex";
import {
  gap,
  horizontalSpace,
  verticalSpace,
} from "@standard-reader/design-system/theme/semantic-spacing.stylex";
import { shadow } from "@standard-reader/design-system/theme/shadow.stylex";
import { spacing } from "@standard-reader/design-system/theme/spacing.stylex";
import {
  fontFamily,
  fontSize,
  fontWeight,
  lineHeight,
  tracking,
} from "@standard-reader/design-system/theme/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  BookOpen,
  Images,
  Bookmark,
  Bot,
  Circle,
  CircleCheck,
  ExternalLink,
  Headphones,
  Heart,
  MoreHorizontal,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { AppLink } from "#/components/reader/app-link";
import { AuthorProfileLink } from "#/components/reader/author-profile-link";
import { PublicationNameLink } from "#/components/reader/publication-name-link";
import { labelerApi } from "#/integrations/tanstack-query/api-labelers.functions";
import type { ArticleDetail } from "#/integrations/tanstack-query/api-publication.functions";
import { readerApi } from "#/integrations/tanstack-query/api-reader.functions";
import { user } from "#/integrations/tanstack-query/api-user.functions";
import {
  LEAFLET_DOCUMENT_FORMAT,
  leafletDocumentContent,
} from "#/lib/document/content-formats";
import { articleHeadingOutline } from "#/lib/document/heading-outline";
import { documentImages } from "#/lib/document/images";
import { resolveArticleHeroImage } from "#/lib/document/lead-image";
import { leafletHasRootCanvas } from "#/lib/leaflet/blocks";
import { articleCbzUrl, articleEpubUrl } from "#/lib/opds/urls";
import { usePageReader } from "#/lib/page-reader/page-reader-context";
import { getPublicUrlClient } from "#/lib/public-url";
import { publishingPlatform } from "#/lib/publishing-platform";
import { useFormatters } from "#/lib/use-formatters";
import { useOpenCollectionsInMagazine } from "#/lib/use-open-collections-in-magazine";
import { useReadingTypography } from "#/lib/use-reading-typography";
import { useTrackReadingHistory } from "#/lib/use-track-reading-history";
import { prefetchCollectionMagazine } from "#/magazine/load-magazine-data";

import { AccountLabelsForDid } from "./account-labels";
import { ArticleBelowFold } from "./article-below-fold";
import { ArticleTableOfContentsButton } from "./article-table-of-contents";
import { FollowButton } from "./cards";
import { ArticleContent } from "./content/article-content";
import { articleMeasureStyle } from "./content/body-styles";
import {
  articleDescriptionIsBodyExcerpt,
  articleReadingText,
  articleSpeechText,
} from "./content/extract-text";
import { HeadingAnchorProvider } from "./content/heading-anchors";
import { canvasSizes } from "./content/renderers/leaflet-canvas.stylex";
import { MarkdownArticle } from "./content/renderers/shared/markdown-article";
import { DocumentShareMenu } from "./document-share-menu";
import { useEngagementCountsVisible } from "./engagement-visibility";
import {
  articlePublicationUrl,
  documentLinkParams,
  formatReaders,
  formatReadingTime,
  initials,
  primaryAuthor,
  publicationLinkParams,
} from "./format";
import { formatArticleReadStats } from "./format-i18n";
import { LabelerPill } from "./labeler-pill";
import {
  ArticleEngagement,
  Handle,
  Kicker,
  PublicationAvatar,
  Topic,
} from "./primitives";
import { publicationPageCard } from "./publication-theme-tokens";
import { QuoteShareLayer } from "./quote-share-layer";
import { ReadOnPlatformButton } from "./read-on-platform";
import { applyMarkReadOptimisticUpdate } from "./read-optimistic";
import { ReaderWordHighlighter } from "./reader-word-highlighter";
import { SaveDraftConsumer } from "./save-draft-consumer";
import { useArticleBookmark } from "./use-article-bookmark";
import { useArticleReadToggle } from "./use-article-read-toggle";
import { useArticleRecommend } from "./use-article-recommend";
import { useReadingProgress } from "./use-reading-progress";

/**
 * How tall the article's own top bar is, measured rather than assumed — it wraps
 * differently by title length and grows with the reader's text-size dial, so the
 * distance it has to travel to clear the screen is never a constant. Published
 * on the sticky chrome by {@link useTopBarHeight} and read back by
 * `styles.stickyChrome`.
 */
const READER_TOP_BAR_HEIGHT = "--reader-top-bar-height";

/**
 * Keeps {@link READER_TOP_BAR_HEIGHT} on `host` in sync with the measured height
 * of the returned ref's element. Written straight to the DOM: the height changes
 * on resize and on the text-size dial, neither of which anything needs to
 * re-render for.
 */
function useTopBarHeight(host: React.RefObject<HTMLElement | null>) {
  return useCallback(
    (node: HTMLElement | null) => {
      if (!node) return;

      const publish = () => {
        host.current?.style.setProperty(
          READER_TOP_BAR_HEIGHT,
          `${node.getBoundingClientRect().height}px`,
        );
      };

      publish();
      const resizeObserver = new ResizeObserver(publish);
      resizeObserver.observe(node);

      return () => {
        resizeObserver.disconnect();
        host.current?.style.removeProperty(READER_TOP_BAR_HEIGHT);
      };
    },
    [host],
  );
}

const styles = stylex.create({
  root: {
    "--current-word-highlight-background-color": primaryColor.solid1,
    "--current-word-highlight-color": primaryColor.textContrast,
    // Stand-in for the OS text selection while the selection toolbar is open on
    // touch. Matches the quote-share mark so a held passage reads the same as a
    // shared one; the text colour is left to the rule's `inherit` fallback.
    "--selection-retain-background-color": primaryColor.component3,
    boxSizing: "border-box",
    maxWidth: "100%",
    minWidth: 0,
    // Deliberately no `overflow-x: clip` here, and the app shell drops its own
    // clip for this view (see `scroller` in app-shell). A horizontal clip
    // anywhere above the sticky article header makes WebKit re-snap the clip
    // rect to whole device pixels every frame while the page scrolls at
    // fractional offsets, so the header visibly jitters ~1px and leaks a sliver
    // of content along its top edge. Wide body content (code blocks, tables,
    // math, carousels) already scrolls inside its own `overflow-x: auto` box,
    // so nothing here needs an outer clip.
    // The floating bottom-nav pill overlays the app scroller on mobile, so
    // reserve room for trailing content; the nav is hidden at desktop widths.
    paddingBottom: {
      default: `calc(env(safe-area-inset-bottom, 0px) + ${spacing["28"]})`,
      "@media (min-width: 60rem)": 0,
    },
  },
  // The floating page-reader bar overlays the scroller on every width while a
  // document is playing, so reserve extra room for trailing content.
  rootReader: {
    paddingBottom: {
      default: `calc(env(safe-area-inset-bottom, 0px) + ${spacing["40"]})`,
      "@media (min-width: 60rem)": spacing["28"],
    },
  },
  // What a full-bleed image is as wide as, unless the page is drawn as a card.
  pane: {
    "--article-full-bleed": "var(--pub-page-full-bleed, 100cqi)",
    containerType: "inline-size",
  },
  stickyChrome: {
    backgroundColor: `color-mix(in oklch, ${uiColor.bg} 95%, transparent)`,
    position: "sticky",
    // Pins to the bottom edge of the app shell's mobile navbar, which publishes
    // it as `--app-navbar-offset` (see `navbarOffset` in app-shell.tsx) — zero
    // whenever that bar is hidden or absent, so this pins
    // to the viewport top everywhere else. The bar animates its own sticky `top`
    // rather than a transform precisely so this can animate `top` alongside it:
    // same property, same duration, same easing, one timeline, no seam opening
    // between the two as they move. Offsetting `top` rather than transforming
    // also keeps it out of the way near the top of the page, where this header
    // rides along in normal flow instead of sticking.
    //
    // The second term is what a reader moving forward through an article is left
    // with. Once the app bar has scrolled away it also publishes
    // `--app-chrome-hidden: 1`, and this pulls itself up by exactly the height of
    // its own top bar — so the back button, byline and actions clear the top of
    // the screen and the progress track underneath them lands flush against it.
    // The whole of the screen is then the article, with a hairline of progress
    // above it. Scrolling up hands both back at once: one `top`, one transition,
    // so the bar and this header never separate mid-flight.
    transitionDuration: animationDuration.slow,
    transitionProperty: {
      default: "top",
      [mediaQueries.reducedMotion]: "none",
    },
    transitionTimingFunction: animationTimingFunction.easeInOut,
    zIndex: 20,
    top: `calc(var(--app-navbar-offset, 0px) - var(--app-chrome-hidden, 0) * var(${READER_TOP_BAR_HEIGHT}, 0px))`,
  },
  topBar: {
    alignItems: "center",
    backdropFilter: "blur(12px)",
    backgroundColor: `color-mix(in oklch, ${uiColor.bg} 90%, transparent)`,
    columnGap: {
      default: gap.sm,
      "@media (min-width: 40rem)": gap.lg,
    },
    display: "flex",
    flexShrink: 0,
    justifyContent: "space-between",
    paddingInlineEnd: {
      default: spacing["4"],
      "@media (min-width: 40rem)": spacing["5"],
    },
    paddingInlineStart: {
      default: spacing["4"],
      "@media (min-width: 40rem)": spacing["5"],
    },
    rowGap: gap.lg,
    borderBottomColor: uiColor.border1,
    borderBottomStyle: "solid",
    borderBottomWidth: 1,
    paddingBottom: spacing["3"],
    paddingTop: spacing["3"],
  },
  progressTrack: {
    backgroundColor: uiColor.component2,
    flexShrink: 0,
    position: "relative",
    height: spacing["1"],
    width: "100%",
  },
  resumedNotice: {
    alignItems: "center",
    backgroundColor: uiColor.bg,
    borderColor: uiColor.border1,
    borderRadius: radius.full,
    borderStyle: "solid",
    borderWidth: 1,
    boxShadow: shadow.lg,
    columnGap: gap.md,
    display: "flex",
    // Clears the floating page-reader bar and the home indicator, so the two
    // never stack on top of each other on a phone.
    bottom: `calc(env(safe-area-inset-bottom, 0px) + ${spacing["6"]})`,
    // Centred with auto margins rather than a 50% inset + translate: the
    // translate would push the pill off-centre the moment the locale is RTL.
    insetInline: 0,
    marginInline: "auto",
    maxWidth: `calc(100% - ${spacing["8"]})`,
    paddingBottom: verticalSpace.xs,
    paddingInlineEnd: horizontalSpace.xs,
    paddingInlineStart: horizontalSpace.md,
    paddingTop: verticalSpace.xs,
    position: "fixed",
    width: "fit-content",
    zIndex: 30,
  },
  resumedText: {
    color: uiColor.text1,
    fontFamily: fontFamily.sans,
    fontSize: fontSize.sm,
    lineHeight: lineHeight.sm,
    whiteSpace: "nowrap",
  },
  topLeft: {
    alignItems: "center",
    columnGap: gap.lg,
    display: "flex",
    flexBasis: "0%",
    flexGrow: 1,
    flexShrink: 1,
    rowGap: gap.lg,
    minWidth: 0,
  },
  topActs: {
    alignItems: "center",
    columnGap: {
      default: gap.xs,
      "@media (min-width: 40rem)": gap.md,
    },
    display: "flex",
    flexShrink: 0,
    rowGap: gap.md,
  },
  topActsInline: {
    alignItems: "center",
    columnGap: gap.md,
    // Individual secondary buttons on desktop; folded into an overflow menu below
    // this breakpoint (see `topActsOverflow`).
    display: {
      default: "none",
      "@media (min-width: 40rem)": "flex",
    },
  },
  topActsOverflow: {
    alignItems: "center",
    display: {
      default: "flex",
      "@media (min-width: 40rem)": "none",
    },
  },
  pubByline: {
    borderWidth: 0,
    textDecoration: { default: "none", ":hover": "underline" },
    alignItems: "center",
    backgroundColor: "transparent",
    color: "inherit",
    columnGap: gap.md,
    cursor: "pointer",
    display: "flex",
    fontFamily: fontFamily.sans,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.medium,
    paddingInlineEnd: spacing["0"],
    paddingInlineStart: spacing["0"],
    rowGap: gap.md,
    textUnderlineOffset: "2px",
    minWidth: 0,
    paddingBottom: spacing["0"],
    paddingTop: spacing["0"],
  },
  pubBylineName: {
    overflow: "hidden",
    color: uiColor.text2,
    flexShrink: 1,
    textOverflow: "ellipsis",
    // Single-line NAME/TITLE in a UI row: isolate for correct character
    // ordering, but let alignment follow the surrounding UI (right under
    // RTL). `dir="auto"` here would left-align it and break the column.
    unicodeBidi: "isolate",
    whiteSpace: "nowrap",
    minWidth: 0,
  },
  progress: {
    backgroundColor: primaryColor.solid1,
    insetInlineStart: 0,
    position: "absolute",
    transitionDuration: animationDuration.fast,
    transitionProperty: "width",
    transitionTimingFunction: "linear",
    height: "100%",
    top: 0,
  },
  article: {
    boxSizing: "border-box",
    marginInlineEnd: "auto",
    marginInlineStart: "auto",
    paddingInlineEnd: spacing["6"],
    paddingInlineStart: spacing["6"],
    maxWidth: "100%",
    minWidth: 0,
    paddingBottom: `var(--pub-page-content-bottom, ${spacing["24"]})`,
    // The page card already floats the content off the chrome above it, so the
    // article needs less of its own lead-in there; unchanged without a canvas.
    paddingTop: `var(--pub-page-content-top, ${spacing["14"]})`,
    width: "100%",
  },
  /** A Leaflet canvas post gets the canvas's own width (plus the article's
   *  side padding), so it draws at full size instead of fitting the measure. */
  canvasMeasure: {
    maxWidth: `calc(${canvasSizes.width} + 2 * ${spacing["6"]})`,
  },
  kicker: {
    gap: gap.sm,
    alignItems: "center",
    display: "flex",
    flexDirection: "column",
    textAlign: "center",
    marginBottom: spacing["5"],
  },
  labelBadges: {
    gap: gap.sm,
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
  },
  topics: {
    gap: gap.xs,
    alignItems: "center",
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
  },
  topicSeparator: {
    color: uiColor.text1,
    fontFamily: fontFamily.sans,
    fontSize: fontSize.xs,
  },
  title: {
    color: uiColor.text2,
    fontFamily: fontFamily.serif,
    fontSize: {
      default: "2.125rem",
      "@media (min-width: 40rem)": "3.125rem",
    },
    fontWeight: fontWeight.semibold,
    letterSpacing: tracking.tight,
    lineHeight: lineHeight.sm,
    textAlign: "center",
    // eslint-disable-next-line @stylexjs/valid-styles
    textWrap: "balance",
    marginBottom: spacing["5"],
    marginTop: spacing["0"],
  },
  dek: {
    color: uiColor.text1,
    fontFamily: fontFamily.serif,
    fontSize: fontSize.xl,
    fontStyle: "italic",
    lineHeight: lineHeight.sm,
    marginInlineEnd: "auto",
    marginInlineStart: "auto",
    textAlign: "center",
    // eslint-disable-next-line @stylexjs/valid-styles
    textWrap: "balance",
    marginBottom: spacing["7"],
    marginTop: spacing["0"],
    maxWidth: "48ch",
  },
  magazineIntro: {
    marginBottom: spacing["12"],
  },
  byline: {
    alignItems: "center",
    boxSizing: "border-box",
    columnGap: gap.lg,
    display: "flex",
    justifyContent: "center",
    rowGap: gap.lg,
    borderBottomColor: uiColor.border1,
    borderBottomStyle: "solid",
    borderBottomWidth: 1,
    borderTopColor: uiColor.border1,
    borderTopStyle: "solid",
    borderTopWidth: 1,
    marginBottom: spacing["2"],
    maxWidth: "100%",
    minWidth: 0,
    paddingBottom: spacing["5"],
    paddingTop: spacing["5"],
    width: "100%",
  },
  bylineWho: {
    gap: gap.sm,
    display: "flex",
    flexBasis: "0%",
    flexDirection: "column",
    flexGrow: 1,
    flexShrink: 1,
    textAlign: "start",
    minWidth: 0,
  },
  bylineName: {
    alignItems: {
      default: "flex-start",
      "@media (min-width: 40rem)": "center",
    },
    color: uiColor.text2,
    // On mobile the name + @handle rarely fit on one line, so stack them as a
    // tight two-line byline instead of letting the handle wrap with the wide
    // inline gap. From `sm` up they sit inline again.
    columnGap: gap.lg,
    display: "flex",
    flexDirection: { default: "column", "@media (min-width: 40rem)": "row" },
    flexWrap: "wrap",
    fontFamily: fontFamily.serif,
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
    rowGap: spacing["1"],
    maxWidth: "100%",
    minWidth: 0,
  },
  bylineNameLink: {
    textDecoration: { default: "none", ":hover": "underline" },
    color: "inherit",
    textDecorationColor: "currentColor",
    textUnderlineOffset: "2px",
    minWidth: 0,
  },
  bylineBot: {
    alignItems: "center",
    color: uiColor.text1,
    columnGap: spacing["1"],
    display: "inline-flex",
    flexShrink: 0,
  },
  srOnly: {
    borderWidth: 0,
    clipPath: "inset(50%)",
    height: spacing.px,
    overflow: "hidden",
    position: "absolute",
    whiteSpace: "nowrap",
    width: spacing.px,
  },
  bylineHandleLink: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: "100%",
  },
  bylineMeta: {
    color: uiColor.text1,
    fontFamily: fontFamily.sans,
    fontSize: fontSize.sm,
  },
  // Each meta segment (date, reading time, read count) is its own bidi
  // paragraph. Without isolation the Unicode bidi algorithm reorders the Latin
  // digits/words across the `·` separators under an RTL UI, so the row renders
  // scrambled (e.g. `قراءة min read · 13 2 2026 يوليو 17`).
  bylineMetaItem: {
    unicodeBidi: "isolate",
  },
  hero: {
    padding: spacing["0"],
    borderRadius: radius.lg,
    borderWidth: 0,
    overflow: "hidden",
    aspectRatio: "16 / 9",
    backgroundColor: "transparent",
    cursor: "zoom-in",
    display: "block",
    marginBottom: spacing["8"],
    width: "100%",
  },
  heroImg: {
    display: "block",
    objectFit: "cover",
    height: "100%",
    width: "100%",
  },
  foot: {
    alignItems: "center",
    columnGap: gap.xl,
    display: "flex",
    rowGap: gap.xl,
    borderTopColor: uiColor.border1,
    borderTopStyle: "solid",
    borderTopWidth: 1,
    marginTop: spacing["14"],
    paddingTop: spacing["7"],
  },
  footGrow: {
    flexBasis: "0%",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  footName: {
    color: uiColor.text2,
    fontFamily: fontFamily.serif,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.semibold,
  },
  colophon: {
    textAlign: "center",
    borderTopColor: uiColor.border1,
    borderTopStyle: "solid",
    borderTopWidth: 1,
    marginTop: spacing["14"],
    paddingTop: spacing["7"],
  },
  colophonBody: {
    color: uiColor.text1,
    fontFamily: fontFamily.serif,
    fontSize: fontSize.lg,
    fontStyle: "italic",
    lineHeight: lineHeight.base,
    marginInlineEnd: "auto",
    marginInlineStart: "auto",
    maxWidth: "46ch",
  },
  emptyNote: {
    color: uiColor.text1,
    fontFamily: fontFamily.serif,
    fontSize: fontSize.lg,
    fontStyle: "italic",
    textAlign: "center",
    paddingBottom: spacing["16"],
    paddingTop: spacing["16"],
  },
  bookmarkActive: {
    color: primaryColor.text2,
  },
  likePrompt: {
    gap: gap["2xl"],
    alignItems: "center",
    display: "flex",
    flexDirection: "column",
    textAlign: "center",
    borderTopColor: uiColor.border1,
    borderTopStyle: "solid",
    borderTopWidth: 1,
    marginTop: spacing["14"],
    paddingBottom: spacing["7"],
    paddingTop: spacing["10"],
  },
  likePromptTitle: {
    margin: spacing["0"],
    color: uiColor.text2,
    fontFamily: fontFamily.serif,
    fontSize: fontSize["2xl"],
    fontStyle: "italic",
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.sm,
  },
  likePromptSubtext: {
    margin: spacing["0"],
    color: uiColor.text1,
    fontFamily: fontFamily.serif,
    fontSize: fontSize.lg,
    lineHeight: lineHeight.base,
    maxWidth: "42ch",
  },
  likeButton: {
    borderColor: uiColor.border1,
    borderRadius: radius.full,
    borderStyle: "solid",
    borderWidth: 1,
    gap: gap.lg,
    alignItems: "center",
    backgroundColor: uiColor.bg,
    display: "inline-flex",
    paddingInlineEnd: horizontalSpace["2xl"],
    paddingInlineStart: horizontalSpace["2xl"],
    transitionDuration: animationDuration.fast,
    transitionProperty: "background-color, border-color, color",
    transitionTimingFunction: "ease-in-out",
    paddingBottom: verticalSpace.md,
    paddingTop: verticalSpace.md,
  },
  likeButtonActive: {
    borderColor: criticalColor.border1,
    backgroundColor: criticalColor.bgSubtle,
  },
  likeButtonHeart: {
    alignItems: "center",
    color: criticalColor.solid1,
    display: "flex",
    flexShrink: 0,
    justifyContent: "center",
  },
  likeButtonLabel: {
    color: uiColor.text2,
    fontFamily: fontFamily.sans,
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
  },
  likeButtonDivider: {
    alignSelf: "stretch",
    borderInlineStartColor: uiColor.border1,
    borderInlineStartStyle: "solid",
    borderInlineStartWidth: 1,
    width: spacing["0"],
  },
  likeButtonCount: {
    color: uiColor.text1,
    fontFamily: fontFamily.sans,
    fontSize: fontSize.base,
    fontWeight: fontWeight.normal,
    minWidth: spacing["6"],
  },
});

/**
 * Every tag the author filed the article under, else the owning publication's
 * topic. All of them render in the kicker — a piece tagged several ways
 * shouldn't hide the rest behind whichever tag happens to come first.
 */
function articleTopics(article: ArticleDetail): Array<string> {
  const tags = (article.tags ?? []).filter((tag) => tag.trim().length > 0);
  if (tags.length > 0) return tags;
  return article.publication?.topic ? [article.publication.topic] : [];
}

/** The author's bare @handle (lead contributor, else publication owner). */
function authorHandle(article: ArticleDetail): string | null {
  return (
    article.contributors[0]?.handle ?? article.publicationOwnerHandle ?? null
  );
}

/** Avatar for the article's author (lead contributor, else publication owner). */
function authorAvatarUrl(article: ArticleDetail): string | null {
  return (
    article.contributors[0]?.avatarUrl ??
    article.publication?.ownerAvatarUrl ??
    null
  );
}

/**
 * Whether the byline account self-declares as a bot — same lead-contributor,
 * else publication-owner fallback as the rest of the byline. A publication owned
 * by a bot counts as a bot.
 */
function authorIsBot(article: ArticleDetail): boolean {
  const lead = article.contributors[0];
  return lead ? lead.isBot : article.publicationOwnerIsBot;
}

/** DID for the byline author (lead contributor, else publication owner). */
function authorDid(article: ArticleDetail): string | null {
  return (
    article.contributors[0]?.did ?? article.publication?.did ?? article.did
  );
}

function BookmarkButton({
  bookmarked,
  onToggle,
  isPending = false,
}: {
  bookmarked: boolean;
  onToggle: () => void;
  isPending?: boolean;
}) {
  const { t } = useLingui();
  return (
    <IconButton
      variant="secondary"
      size="md"
      label={bookmarked ? t`Saved for later` : t`Save for later`}
      isDisabled={isPending}
      onPress={onToggle}
      style={bookmarked ? styles.bookmarkActive : undefined}
    >
      <Bookmark size={18} fill={bookmarked ? "currentColor" : "none"} />
    </IconButton>
  );
}

function ReadToggleButton({
  isRead,
  onToggle,
  isPending = false,
}: {
  isRead: boolean;
  onToggle: () => void;
  isPending?: boolean;
}) {
  const { t } = useLingui();
  return (
    <IconButton
      variant="secondary"
      size="md"
      label={isRead ? t`Mark as unread` : t`Mark as read`}
      aria-pressed={isRead}
      isDisabled={isPending}
      onPress={onToggle}
      style={isRead ? styles.bookmarkActive : undefined}
    >
      {isRead ? <CircleCheck size={18} /> : <Circle size={18} />}
    </IconButton>
  );
}

/**
 * Mobile overflow for the article top bar: collapses the secondary actions
 * (magazine / open-on-site / read toggle / save) behind a single "⋯" button so
 * the bar doesn't overflow on narrow screens. On desktop the same actions render
 * as individual icon buttons instead (see `styles.topActsInline`).
 */
function ReaderSecondaryActionsMenu({
  onOpenMagazine,
  onOpenComic,
  onOpenPublication,
  publicationName,
  showReadToggle,
  isRead,
  onToggleRead,
  bookmarked,
  onToggleBookmark,
}: {
  onOpenMagazine: (() => void) | null;
  onOpenComic: (() => void) | null;
  onOpenPublication: (() => void) | null;
  publicationName?: string | null;
  showReadToggle: boolean;
  isRead: boolean;
  onToggleRead: () => void;
  bookmarked: boolean;
  onToggleBookmark: () => void;
}) {
  const { t } = useLingui();
  return (
    <Menu
      trigger={
        <IconButton variant="secondary" size="md" label={t`More actions`}>
          <MoreHorizontal size={18} />
        </IconButton>
      }
    >
      {onOpenMagazine ? (
        <MenuItem
          prefix={<BookOpen size={16} />}
          onPress={onOpenMagazine}
          textValue={t`Open magazine edition`}
        >
          <Trans>Open magazine edition</Trans>
        </MenuItem>
      ) : null}
      {onOpenComic ? (
        <MenuItem
          prefix={<Images size={16} />}
          onPress={onOpenComic}
          textValue={t`Read as comic`}
        >
          <Trans>Read as comic</Trans>
        </MenuItem>
      ) : null}
      {onOpenPublication ? (
        <MenuItem
          prefix={<ExternalLink size={16} />}
          onPress={onOpenPublication}
          textValue={
            publicationName
              ? t`Open on ${publicationName}`
              : t`Open on publication`
          }
        >
          {publicationName ? (
            <Trans>Open on {publicationName}</Trans>
          ) : (
            <Trans>Open on publication</Trans>
          )}
        </MenuItem>
      ) : null}
      {showReadToggle ? (
        <MenuItem
          prefix={isRead ? <CircleCheck size={16} /> : <Circle size={16} />}
          onPress={onToggleRead}
          textValue={isRead ? t`Mark as unread` : t`Mark as read`}
        >
          {isRead ? <Trans>Mark as unread</Trans> : <Trans>Mark as read</Trans>}
        </MenuItem>
      ) : null}
      <MenuItem
        prefix={
          <Bookmark size={16} fill={bookmarked ? "currentColor" : "none"} />
        }
        onPress={onToggleBookmark}
        textValue={bookmarked ? t`Saved for later` : t`Save for later`}
      >
        {bookmarked ? (
          <Trans>Saved for later</Trans>
        ) : (
          <Trans>Save for later</Trans>
        )}
      </MenuItem>
    </Menu>
  );
}

function ArticleLikePrompt({
  recommended,
  onToggle,
  recommendCount,
}: {
  recommended: boolean;
  onToggle: () => void;
  /** `null` when the reader has hidden engagement counts — the button keeps its
   * label and stays pressable, it just drops the tally. */
  recommendCount: number | null;
}) {
  return (
    <div {...stylex.props(styles.likePrompt)}>
      <h2 {...stylex.props(styles.likePromptTitle)}>
        <Trans>Did you enjoy this article?</Trans>
      </h2>
      <p {...stylex.props(styles.likePromptSubtext)}>
        <Trans>
          Recommend it — Standard Reader surfaces well-loved writing to more
          readers across the network.
        </Trans>
      </p>
      <Button
        variant="secondary"
        aria-pressed={recommended}
        onPress={onToggle}
        style={[styles.likeButton, recommended && styles.likeButtonActive]}
      >
        <span {...stylex.props(styles.likeButtonHeart)}>
          <Heart
            size={18}
            strokeWidth={2}
            fill={recommended ? "currentColor" : "none"}
          />
        </span>
        <span {...stylex.props(styles.likeButtonLabel)}>
          {recommended ? (
            <Trans>Recommended</Trans>
          ) : (
            <Trans>Recommend this article</Trans>
          )}
        </span>
        {recommendCount == null ? null : (
          <>
            <span aria-hidden {...stylex.props(styles.likeButtonDivider)} />
            <span {...stylex.props(styles.likeButtonCount)}>
              {formatReaders(recommendCount)}
            </span>
          </>
        )}
      </Button>
    </div>
  );
}

export function ArticleView(props: {
  article: ArticleDetail;
  sharedQuote?: string | null;
}) {
  return <ArticleViewBody {...props} />;
}

/** Top-bar control to start/pause reading this article aloud. */
function TopListenButton({ article }: { article: ArticleDetail }) {
  const { t } = useLingui();
  const { nowPlaying, state, playArticle } = usePageReader();
  const available = useMemo(
    () => (articleSpeechText(article)?.trim().length ?? 0) > 0,
    [article],
  );
  if (!available) return null;

  // Once this article is loaded into the global player, its transport lives in
  // the playback toolbar — drop the header button to avoid a duplicate control.
  const isCurrent = nowPlaying?.uri === article.uri;
  if (isCurrent && state.status !== "idle") return null;

  return (
    <IconButton
      variant="secondary"
      size="md"
      label={t`Listen`}
      onPress={() => playArticle(article)}
    >
      <Headphones size={18} />
    </IconButton>
  );
}

/** Scroll progress bar shown in the article's sticky chrome. */
function ReaderProgress({ progress }: { progress: number }) {
  return (
    <div {...stylex.props(styles.progressTrack)} aria-hidden>
      <div
        {...stylex.props(styles.progress)}
        style={{ width: `${progress * 100}%` }}
      />
    </div>
  );
}

/** How long the resume notice stays up before it gets out of the way. */
const RESUMED_NOTICE_MS = 6000;

/**
 * Says what just happened, and offers the way back.
 *
 * Landing mid-article is ambiguous on its own — a reader can't tell whether we
 * resumed them or whether the piece simply opens that way, and the doubt is
 * enough to make them scroll up to check. One line removes the doubt, and the
 * button makes the jump reversible for the case where they did want the top.
 */
function ResumedNotice({ onStartFromTop }: { onStartFromTop: () => void }) {
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    const timer = globalThis.setTimeout(
      () => setVisible(false),
      RESUMED_NOTICE_MS,
    );
    return () => globalThis.clearTimeout(timer);
  }, []);

  if (!visible) return null;

  return (
    // `status` rather than `alert`: worth mentioning, never worth interrupting.
    <div {...stylex.props(styles.resumedNotice)} role="status">
      <span {...stylex.props(styles.resumedText)}>
        <Trans>Picked up where you left off</Trans>
      </span>
      <Button
        variant="tertiary"
        size="sm"
        onPress={() => {
          onStartFromTop();
          setVisible(false);
        }}
      >
        <Trans>Start from top</Trans>
      </Button>
    </div>
  );
}

const COLLECTION_MAGAZINE_INTRO_KEY = "collection-magazine-intro:v1";

function CollectionColophon({ body }: { body: string }) {
  return (
    <footer {...stylex.props(styles.colophon)}>
      <div {...stylex.props(styles.colophonBody)}>
        <MarkdownArticle
          text={body}
          hasHero={false}
          codeHighlights={undefined}
        />
      </div>
    </footer>
  );
}

function hasSeenCollectionMagazineIntro(): boolean {
  if (globalThis.localStorage === undefined) {
    return true;
  }
  try {
    return (
      globalThis.localStorage.getItem(COLLECTION_MAGAZINE_INTRO_KEY) === "1"
    );
  } catch {
    return true;
  }
}

function ArticleViewBody({
  article,
  sharedQuote,
}: {
  article: ArticleDetail;
  sharedQuote?: string | null;
}) {
  const resolveImageSrc = useResolveImageSrc();
  const { t, i18n } = useLingui();
  const fmt = useFormatters();
  const router = useRouter();
  const { active: readerActive } = usePageReader();
  const { rememberOpenInMagazine } = useOpenCollectionsInMagazine();
  const { preference: readingTypography } = useReadingTypography();
  const articleRef = useRef<HTMLElement>(null);
  // The sticky header lifts itself by the height of its own top bar once the
  // reader is moving forward, leaving only the progress track on screen.
  const stickyChromeRef = useRef<HTMLDivElement>(null);
  const setTopBarNode = useTopBarHeight(stickyChromeRef);
  // One outline feeds both the top bar's table of contents and the headings'
  // anchor ids, so a TOC link and the heading it targets can never disagree.
  const headingOutline = useMemo(
    () =>
      articleHeadingOutline({
        contentFormat: article.contentFormat,
        contentJson: article.contentJson,
        description: article.description,
      }),
    [article.contentFormat, article.contentJson, article.description],
  );
  const [showMagazineIntro, setShowMagazineIntro] = useState(
    () => Boolean(article.collection) && !hasSeenCollectionMagazineIntro(),
  );
  const pub = article.publication;
  const publicationName = pub?.name;
  // File renditions of this article. Offered whenever there is a body to
  // package — the reader is looking at it, so there is. A comic issue gets a
  // CBZ too: comic apps have page turns and a scrubber that a reflowable EPUB
  // cannot give them.
  const articleDownloads = (() => {
    const params = documentLinkParams(article.uri);
    if (!params || article.contentJson == null) return [];
    const baseUrl = getPublicUrlClient();
    const files = [
      {
        label: "Download EPUB",
        url: articleEpubUrl(baseUrl, params.did, params.rkey),
      },
    ];
    if (pub?.serial?.kind === "comic") {
      files.push({
        label: "Download CBZ",
        url: articleCbzUrl(baseUrl, params.did, params.rkey),
      });
    }
    return files;
  })();
  const pubParams = pub ? publicationLinkParams(pub.uri) : null;
  const authorName = primaryAuthor(article);
  const handle = authorHandle(article);
  const bylineDid = authorDid(article);
  const showHandle = handle != null && authorName !== `@${handle}`;
  const topics = articleTopics(article);
  const { data: labelData } = useQuery(
    labelerApi.getDocumentLabelsQueryOptions(article.uri),
  );
  // De-dup by `val` (first emitting labeler wins) but keep the labeler DID
  // (`src`) so each pill can resolve its display name and link to the labeler.
  const labelRefs = (() => {
    const byVal = new Map<string, { src: string; val: string }>();
    for (const l of labelData?.labels ?? []) {
      if (l.visibility === "ignore") continue;
      if (byVal.has(l.val)) continue;
      byVal.set(l.val, { src: l.src, val: l.val });
    }
    return [...byVal.values()];
  })();
  const readingLabel = formatReadingTime(articleReadingText(article));
  const date = fmt.date(article.publishedAt);
  const publicationArticleUrl = articlePublicationUrl(article);
  const canvasPost = useMemo(
    () =>
      leafletHasRootCanvas(
        article.contentFormat === LEAFLET_DOCUMENT_FORMAT
          ? leafletDocumentContent(article.contentJson)
          : article.contentJson,
      ),
    [article.contentFormat, article.contentJson],
  );
  const linkParams = documentLinkParams(article.uri);
  // Leaflet / pckt / Offprint get their own mark in place of the generic
  // external-link glyph, so the destination is legible before the click.
  const platform = publishingPlatform(article);

  const handleOpenMagazine =
    article.collection && linkParams
      ? () => {
          rememberOpenInMagazine();
          void router.navigate({
            to: "/collection/$did/$rkey",
            params: linkParams,
            replace: true,
          });
        }
      : null;
  // A comic issue opened as an article (via "Read the notes", or `?view=reader`)
  // had no way back to the pages — the redirect that brought a reader here only
  // runs without that flag. `replace` so the two views don't stack in history.
  const handleOpenComic =
    article.publication?.serial?.kind === "comic" &&
    linkParams &&
    // A text-only post inside a comic (an announcement, a hiatus note) has no
    // pages, and the comic route would bounce straight back here — so it gets
    // no button offering the trip.
    documentImages(article).length > 0
      ? () => {
          void router.navigate({
            to: "/comic/$did/$rkey",
            params: linkParams,
            replace: true,
          });
        }
      : null;
  const handleOpenPublication = publicationArticleUrl
    ? () => {
        globalThis.open(publicationArticleUrl, "_blank", "noopener,noreferrer");
      }
    : null;

  const dismissMagazineIntro = () => {
    try {
      globalThis.localStorage?.setItem(COLLECTION_MAGAZINE_INTRO_KEY, "1");
    } catch {
      // Private browsing or disabled storage — still hide for this session.
    }
    setShowMagazineIntro(false);
  };

  const { data: session } = useSuspenseQuery(user.getSessionQueryOptions);
  const signedIn = Boolean(session?.user);
  // Account labels are viewer-specific (which labelers you subscribe to, and
  // the visibility you chose), so they key off the reader, not the article.
  const readerScope = user.readerQueryScope(session);

  const {
    recommended,
    recommendCount,
    toggle: toggleRecommend,
  } = useArticleRecommend(article.uri, signedIn, article.recommendCount);

  const {
    bookmarked,
    toggle: toggleBookmark,
    isPending: bookmarkPending,
  } = useArticleBookmark(article.uri, signedIn);

  const readStats = formatArticleReadStats(i18n, article.readCount);
  const metricsVisible = useEngagementCountsVisible();
  // Use the optimistic recommend count so the byline heart fills (and the line
  // appears on a first recommend) the instant the reader taps Recommend.
  const hasEngagement =
    metricsVisible && (recommendCount > 0 || article.commentCount > 0);
  const hero = useMemo(() => resolveArticleHeroImage(article), [article]);
  const [heroLightboxOpen, setHeroLightboxOpen] = useState(false);
  const [heroTransitionActive, setHeroTransitionActive] = useState(false);

  const queryClient = useQueryClient();
  const { enabled: trackReading } = useTrackReadingHistory();
  const { mutate: markRead } = useMutation(readerApi.markReadMutationOptions());
  const markedUriRef = useRef<string | null>(null);

  const {
    isRead,
    toggle: toggleRead,
    isPending: readTogglePending,
  } = useArticleReadToggle(article.uri, {
    signedIn,
    publicationUri: article.publicationUri,
  });

  useEffect(() => {
    if (!signedIn || !trackReading || markedUriRef.current === article.uri) {
      return;
    }
    markedUriRef.current = article.uri;
    applyMarkReadOptimisticUpdate(
      queryClient,
      article.uri,
      article.publicationUri,
    );
    markRead(article.uri);
  }, [
    article.publicationUri,
    article.uri,
    signedIn,
    trackReading,
    markRead,
    queryClient,
  ]);

  useEffect(() => {
    if (!article.collection || !linkParams) return;

    prefetchCollectionMagazine(queryClient, linkParams);

    const preloadMagazine = () => {
      void router.preloadRoute({
        to: "/collection/$did/$rkey",
        params: linkParams,
      });
    };

    if (typeof globalThis.requestIdleCallback === "function") {
      const id = globalThis.requestIdleCallback(preloadMagazine);
      return () => globalThis.cancelIdleCallback(id);
    }

    const timeout = globalThis.setTimeout(preloadMagazine, 1);
    return () => globalThis.clearTimeout(timeout);
  }, [article.collection, article.uri, linkParams, queryClient, router]);

  const { progress, resumed, startFromTop } = useReadingProgress({
    articleRef,
    documentUri: article.uri,
    enabled: trackReading,
    skipRestore: Boolean(sharedQuote?.trim()),
  });

  return (
    <div
      data-unclipped-sticky
      {...stylex.props(styles.root, readerActive && styles.rootReader)}
    >
      {resumed ? <ResumedNotice onStartFromTop={startFromTop} /> : null}
      <div ref={stickyChromeRef} {...stylex.props(styles.stickyChrome)}>
        <div ref={setTopBarNode} {...stylex.props(styles.topBar)}>
          <div {...stylex.props(styles.topLeft)}>
            <IconButton
              variant="secondary"
              size="md"
              label={t`Back`}
              onPress={() => {
                router.history.back();
              }}
            >
              <DirectionalIcon as={ArrowLeft} size={18} />
            </IconButton>

            {pub ? (
              <>
                {pubParams ? (
                  <Link
                    to="/p/$did/$rkey"
                    params={pubParams}
                    {...stylex.props(styles.pubByline)}
                  >
                    <PublicationAvatar pub={pub} size="sm" />
                    <span {...stylex.props(styles.pubBylineName)}>
                      {pub.name}
                    </span>
                  </Link>
                ) : pub.url ? (
                  <AppLink href={pub.url} linkStyle={styles.pubByline}>
                    <PublicationAvatar pub={pub} size="sm" />
                    <span {...stylex.props(styles.pubBylineName)}>
                      {pub.name}
                    </span>
                  </AppLink>
                ) : (
                  <span {...stylex.props(styles.pubByline)}>
                    <PublicationAvatar pub={pub} size="sm" />
                    <span {...stylex.props(styles.pubBylineName)}>
                      {pub.name}
                    </span>
                  </span>
                )}
              </>
            ) : null}
          </div>

          <div {...stylex.props(styles.topActs)}>
            {/* Kept out of the overflow menu on mobile: it's how a reader moves
                around a long piece, so it stays one tap away at every width. */}
            <ArticleTableOfContentsButton outline={headingOutline} />
            <TopListenButton article={article} />

            {/* Secondary actions: individual buttons on desktop… */}
            <div {...stylex.props(styles.topActsInline)}>
              {handleOpenMagazine ? (
                <IconButton
                  variant="secondary"
                  size="md"
                  label={t`Open magazine edition`}
                  onPress={handleOpenMagazine}
                >
                  <BookOpen size={18} />
                </IconButton>
              ) : null}
              {handleOpenComic ? (
                <IconButton
                  variant="secondary"
                  size="md"
                  label={t`Read as comic`}
                  onPress={handleOpenComic}
                >
                  <Images size={18} />
                </IconButton>
              ) : null}
              {/* A recognized platform gets its branded mark pulled out to the
                  end of the row instead (see below) — it reads as the
                  destination, not as one more grey utility glyph. */}
              {handleOpenPublication && !platform ? (
                <IconButton
                  variant="secondary"
                  size="md"
                  label={
                    pub ? t`Open on ${publicationName}` : t`Open on publication`
                  }
                  onPress={handleOpenPublication}
                >
                  <ExternalLink size={18} />
                </IconButton>
              ) : null}
              {signedIn && trackReading ? (
                <ReadToggleButton
                  isRead={isRead}
                  onToggle={toggleRead}
                  isPending={readTogglePending}
                />
              ) : null}
              <BookmarkButton
                bookmarked={bookmarked}
                onToggle={toggleBookmark}
                isPending={bookmarkPending}
              />
            </div>

            {/* …collapsed into an overflow menu on mobile. */}
            <div {...stylex.props(styles.topActsOverflow)}>
              <ReaderSecondaryActionsMenu
                onOpenMagazine={handleOpenMagazine}
                onOpenComic={handleOpenComic}
                // A recognized platform keeps its own branded button visible on
                // mobile (below), so it must not also appear in here.
                onOpenPublication={platform ? null : handleOpenPublication}
                publicationName={publicationName}
                showReadToggle={signedIn && trackReading}
                isRead={isRead}
                onToggleRead={toggleRead}
                bookmarked={bookmarked}
                onToggleBookmark={toggleBookmark}
              />
            </div>

            <DocumentShareMenu
              recordUri={article.uri}
              title={article.title}
              canonicalUrl={article.canonicalUrl}
              description={article.description}
              author={primaryAuthor(article)}
              siteName={pub?.name}
              imageUrl={article.coverImageUrl}
              downloads={articleDownloads}
            />

            {/* Last in the row: the one action that leaves the app, and the
                only colored thing in the header. It stays visible at every
                width — the full lockup on desktop, the mark alone on mobile —
                rather than collapsing into the overflow menu. */}
            {platform && publicationArticleUrl ? (
              <>
                <div {...stylex.props(styles.topActsInline)}>
                  <ReadOnPlatformButton
                    platform={platform}
                    href={publicationArticleUrl}
                    size="sm"
                  />
                </div>
                <div {...stylex.props(styles.topActsOverflow)}>
                  <ReadOnPlatformButton
                    platform={platform}
                    href={publicationArticleUrl}
                    size="icon"
                  />
                </div>
              </>
            ) : null}
          </div>
        </div>

        <ReaderProgress progress={progress} />
      </div>

      <ReaderWordHighlighter rootRef={articleRef} articleUri={article.uri} />
      <SaveDraftConsumer />
      {/* The page card — the sticky chrome above stays outside it, so it reads
          as app furniture rather than part of the publication's page. */}
      <div {...stylex.props(styles.pane)}>
        <div
          {...stylex.props(
            publicationPageCard.card,
            canvasPost
              ? styles.canvasMeasure
              : articleMeasureStyle(readingTypography),
          )}
        >
          <article
            ref={articleRef}
            {...stylex.props(
              styles.article,
              canvasPost
                ? styles.canvasMeasure
                : articleMeasureStyle(readingTypography),
            )}
          >
            {showMagazineIntro ? (
              <div {...stylex.props(styles.magazineIntro)}>
                <Alert
                  title={t`There’s a magazine edition of this collection.`}
                  action={
                    <Button variant="primary" onPress={dismissMagazineIntro}>
                      <Trans>OK</Trans>
                    </Button>
                  }
                >
                  <Trans>
                    Nine pieces, laid out as spreads — made to be read slowly.
                    Click the book icon in the header.
                  </Trans>
                </Alert>
              </div>
            ) : null}

            {topics.length > 0 || labelRefs.length > 0 ? (
              <div {...stylex.props(styles.kicker)}>
                {labelRefs.length > 0 ? (
                  <div {...stylex.props(styles.labelBadges)}>
                    {labelRefs.map((ref) => (
                      <LabelerPill
                        key={`${ref.src}:${ref.val}`}
                        src={ref.src}
                        val={ref.val}
                      />
                    ))}
                  </div>
                ) : null}
                {topics.length > 0 ? (
                  <div {...stylex.props(styles.topics)}>
                    {topics.map((topic, index) => (
                      <Fragment key={topic}>
                        {index > 0 ? (
                          <span
                            aria-hidden
                            {...stylex.props(styles.topicSeparator)}
                          >
                            ·
                          </span>
                        ) : null}
                        <Kicker>
                          <Topic name={topic} />
                        </Kicker>
                      </Fragment>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {hero ? (
              <button
                aria-label={t`Open image`}
                type="button"
                onClick={() => {
                  flushSync(() => setHeroTransitionActive(true));
                  startLightboxViewTransition(() => setHeroLightboxOpen(true));
                }}
                style={
                  heroTransitionActive && !heroLightboxOpen
                    ? { viewTransitionName: LIGHTBOX_IMAGE_TRANSITION_NAME }
                    : undefined
                }
                {...stylex.props(styles.hero)}
              >
                <img
                  src={resolveImageSrc(hero.url)}
                  alt=""
                  referrerPolicy="no-referrer"
                  {...stylex.props(styles.heroImg)}
                />
              </button>
            ) : null}
            {hero ? (
              <Lightbox
                alt={t`Article header image`}
                images={[
                  {
                    src: hero.url,
                    alt: "",
                    transitionName: heroTransitionActive
                      ? LIGHTBOX_IMAGE_TRANSITION_NAME
                      : undefined,
                  },
                ]}
                isOpen={heroLightboxOpen}
                onOpenChange={(open) => {
                  setHeroLightboxOpen(open);
                  if (!open) setHeroTransitionActive(false);
                }}
              />
            ) : null}

            {/* dir="auto" for the same reason as the article body: this is author
            content, not UI chrome, so it must not inherit the UI direction. */}
            <h1 dir="auto" {...stylex.props(styles.title)}>
              {article.title}
            </h1>

            {article.description &&
            !articleDescriptionIsBodyExcerpt(article) ? (
              <p dir="auto" {...stylex.props(styles.dek)}>
                {article.description}
              </p>
            ) : null}

            <div {...stylex.props(styles.byline)}>
              <Avatar
                size="lg"
                src={authorAvatarUrl(article) ?? undefined}
                fallback={initials(authorName)}
                alt={authorName}
              />
              <div {...stylex.props(styles.bylineWho)}>
                <div {...stylex.props(styles.bylineName)}>
                  {bylineDid ? (
                    <Link
                      to="/u/$did"
                      params={{ did: bylineDid }}
                      {...stylex.props(styles.bylineNameLink)}
                    >
                      {authorName}
                    </Link>
                  ) : (
                    authorName
                  )}

                  {authorIsBot(article) ? (
                    <span
                      {...stylex.props(styles.bylineBot)}
                      title={t`This account self-identifies as a bot`}
                    >
                      <Bot size={14} aria-hidden />
                      <span {...stylex.props(styles.srOnly)}>
                        <Trans>Bot</Trans>
                      </span>
                    </span>
                  ) : null}

                  {showHandle && bylineDid ? (
                    <Link
                      to="/u/$did"
                      params={{ did: bylineDid }}
                      {...stylex.props(
                        styles.bylineNameLink,
                        styles.bylineHandleLink,
                      )}
                    >
                      <Handle>@{handle}</Handle>
                    </Link>
                  ) : showHandle ? (
                    <Handle>@{handle}</Handle>
                  ) : null}
                </div>
                <Flex align="center" gap="md" wrap style={styles.bylineMeta}>
                  <span>
                    <span {...stylex.props(styles.bylineMetaItem)}>{date}</span>
                    {readingLabel ? (
                      <>
                        <span aria-hidden> · </span>
                        <span {...stylex.props(styles.bylineMetaItem)}>
                          {readingLabel}
                        </span>
                      </>
                    ) : null}
                    {readStats ? (
                      <>
                        <span aria-hidden> · </span>
                        <span {...stylex.props(styles.bylineMetaItem)}>
                          {readStats}
                        </span>
                      </>
                    ) : null}
                  </span>
                  {hasEngagement ? (
                    <>
                      <span aria-hidden>·</span>
                      <ArticleEngagement
                        recommendCount={recommendCount}
                        commentCount={article.commentCount}
                        size="sm"
                        viewerHasRecommended={recommended}
                      />
                    </>
                  ) : null}
                </Flex>
                {/* What a subscribed labeler says about the byline account. Same
                  placement rule as the profile and publication headers: a third
                  party's statement reads after the account's own identity line,
                  not inside it. */}
                {bylineDid ? (
                  <AccountLabelsForDid
                    did={bylineDid}
                    readerScope={readerScope}
                  />
                ) : null}
              </div>
            </div>

            <HeadingAnchorProvider outline={headingOutline}>
              {linkParams ? (
                <QuoteShareLayer article={article} sharedQuote={sharedQuote}>
                  <ArticleContent article={article} />
                </QuoteShareLayer>
              ) : (
                <ArticleContent article={article} />
              )}
            </HeadingAnchorProvider>

            {article.collection?.colophon?.body ? (
              <CollectionColophon body={article.collection.colophon.body} />
            ) : null}

            <ArticleLikePrompt
              recommended={recommended}
              onToggle={toggleRecommend}
              recommendCount={metricsVisible ? recommendCount : null}
            />

            {pub ? (
              <div {...stylex.props(styles.foot)}>
                <PublicationAvatar pub={pub} size="lg" />
                <Flex direction="column" gap="xs" style={styles.footGrow}>
                  <PublicationNameLink
                    publicationUri={article.publicationUri}
                    url={pub.url}
                    linkStyle={styles.footName}
                  >
                    {pub.name}
                  </PublicationNameLink>
                  {article.publicationOwnerHandle && bylineDid ? (
                    <AuthorProfileLink authorRef={bylineDid}>
                      <Handle>@{article.publicationOwnerHandle}</Handle>
                    </AuthorProfileLink>
                  ) : null}
                </Flex>
                {article.publicationUri ? (
                  <FollowButton
                    publicationUri={article.publicationUri}
                    signedIn={signedIn}
                  />
                ) : null}
              </div>
            ) : null}
          </article>

          <ArticleBelowFold
            article={article}
            showComments={Boolean(linkParams)}
          />
        </div>
      </div>
    </div>
  );
}

export function ArticleNotFound() {
  return (
    <div {...stylex.props(styles.emptyNote)}>
      <Trans>We couldn’t find that article.</Trans>
    </div>
  );
}
