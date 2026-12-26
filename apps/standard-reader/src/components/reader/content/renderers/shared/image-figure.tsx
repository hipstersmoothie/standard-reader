"use client";

import { useLingui } from "@lingui/react/macro";
import {
  AspectRatio,
  AspectRatioImage,
} from "@standard-reader/design-system/aspect-ratio";
import { useResolveImageSrc } from "@standard-reader/design-system/image-source";
import { Lightbox } from "@standard-reader/design-system/lightbox";
import {
  LIGHTBOX_IMAGE_TRANSITION_NAME,
  startLightboxViewTransition,
} from "@standard-reader/design-system/lightbox/transition";
import { radius } from "@standard-reader/design-system/theme/radius.stylex";
import { spacing } from "@standard-reader/design-system/theme/spacing.stylex";
import * as stylex from "@stylexjs/stylex";
import { use, useId, useState } from "react";
import { flushSync } from "react-dom";

import { normalizeImageAlt } from "#/lib/document/structured-content/image";
import { MagazineColorContext } from "#/magazine/context";

import { articleBodyStyles } from "../../body-styles";
import { canvasBlockStyles } from "../leaflet-canvas-styles";

/** Caps how tall a naturally-proportioned image can render, matching the
 *  lightbox's own image cap so inline and expanded sizing feel consistent. */
const MAX_NATURAL_IMAGE_HEIGHT = "72vh";

/** Another rendering of the image, for a figure at least so wide. */
export interface ImageFigureVariant {
  /** The narrowest figure, in CSS pixels, it is for. */
  minWidth: number;
  src: string;
  /** Width ÷ height of the shape to cover. Without one it is drawn whole. */
  aspectRatio?: number;
}

interface Rendition {
  src: string;
  aspectRatio: number;
  crop: boolean;
  /** The narrowest figure this is drawn in; 0 for the image's own fields. */
  from: number;
}

/**
 * The rules that show one rendition at a time, by the figure's width: each
 * from its own threshold up to the next one's. They are written out for each
 * figure because the thresholds are the document's, and a query's condition
 * can't be a variable. Only integers and an id made here go into them.
 */
function renditionRules(id: string, renditions: Array<Rendition>): string {
  return renditions
    .map((rendition, index) => {
      const selector = `[data-image-renditions=${id}] [data-rendition=r${index}]`;
      const next = renditions[index + 1];
      return [
        index > 0 ? `${selector}{display:none}` : "",
        index > 0
          ? `@container (min-width:${rendition.from}px){${selector}{display:block}}`
          : "",
        next
          ? `@container (min-width:${next.from}px){${selector}{display:none}}`
          : "",
      ].join("");
    })
    .join("");
}

/**
 * Safari gives every copy of an SVG at one address the same light or dark
 * colours, and takes them from a hidden copy if there is one. So a rendition
 * that draws the same image as one before it has an address of its own.
 */
function renditionSrc(renditions: Array<Rendition>, index: number): string {
  const { src, from } = renditions[index];
  const repeated = renditions.findIndex((other) => other.src === src) < index;
  if (!repeated || src.startsWith("data:")) return src;
  return `${src}${src.includes("?") ? "&" : "?"}from=${from}`;
}

const styles = stylex.create({
  /** The figure is what its renditions are chosen by the width of. */
  container: {
    containerType: "inline-size",
  },
  imageButton: {
    padding: spacing["0"],
    borderWidth: 0,
    backgroundColor: "transparent",
    width: "100%",
  },
  imageButtonInteractive: {
    cursor: "zoom-in",
  },
  naturalWrapper: {
    display: "flex",
    justifyContent: "center",
    width: "100%",
  },
  naturalImage: (aspectRatio: number) => ({
    aspectRatio: `auto ${aspectRatio}`,
    display: "block",
    height: "auto",
    maxHeight: MAX_NATURAL_IMAGE_HEIGHT,
    maxWidth: "100%",
    width: "auto",
  }),
  // An image that asks to be drawn at its whole height, however tall.
  naturalImageUncapped: {
    maxHeight: "none",
  },
  // Fills the figure, however small the file is, within any limit on height.
  naturalImageFullBleed: {
    objectFit: "contain",
    width: "100%",
  },
  // The limit on height is put on the width, so that it keeps the shape.
  croppedImage: (aspectRatio: number) => ({
    aspectRatio: `${aspectRatio}`,
    maxHeight: "none",
    maxWidth: `min(100%, calc(${MAX_NATURAL_IMAGE_HEIGHT} * ${aspectRatio}))`,
    objectFit: "cover",
  }),
  croppedImageUncapped: {
    maxWidth: "100%",
  },
  naturalImageRounded: {
    borderRadius: radius.lg,
    cornerShape: "squircle",
  },
});

export function ImageFigureView({
  src,
  alt,
  caption,
  aspectRatio = 16 / 9,
  fullBleed = false,
  uncappedHeight = false,
  lightboxEnabled = false,
  fit = "cover",
  canvas = false,
  crop = false,
  variants,
}: {
  src: string;
  alt?: string;
  /** Caption text, when the format carries one separately from `alt` (mochott
   *  puts the image's description here). Alt text is never shown as one. */
  caption?: string;
  aspectRatio?: number;
  fullBleed?: boolean;
  /** Lifts the `MAX_NATURAL_IMAGE_HEIGHT` cap: the image is as tall as its
   *  width makes it. */
  uncappedHeight?: boolean;
  lightboxEnabled?: boolean;
  /** "cover" crops to `aspectRatio` (for grids/carousels with a uniform
   *  layout); "natural" shows the image's real proportions capped by
   *  `MAX_NATURAL_IMAGE_HEIGHT` instead of forcing a fixed box. */
  fit?: "cover" | "natural";
  /** Drawn inside a Leaflet canvas block: fills the block, with no caption
   *  (alt text stays on the image), and keeps the block's width as a cap once
   *  the canvas reflows. */
  canvas?: boolean;
  /** With the "natural" fit, crops the image to `aspectRatio`, which is
   *  otherwise only a guess at its shape until it loads. */
  crop?: boolean;
  /** Renderings for a wider figure, narrowest first. The widest one the
   *  figure has room for is drawn in place of `src`. */
  variants?: Array<ImageFigureVariant>;
}) {
  const resolveImageSrc = useResolveImageSrc();
  const { t } = useLingui();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [transitionActive, setTransitionActive] = useState(false);
  const magazine = use(MagazineColorContext);
  const altText = normalizeImageAlt(alt);
  const captionText = normalizeImageAlt(caption);
  const canOpenLightbox = lightboxEnabled && !magazine;
  const transitionName = LIGHTBOX_IMAGE_TRANSITION_NAME;
  const natural = fit === "natural" && !magazine;
  const renditionsId = `i${useId().replaceAll(/[^a-zA-Z0-9]/g, "")}`;
  const [opened, setOpened] = useState(0);

  // The image's own fields first, then each variant that starts wider than
  // the one before it. A magazine page and a canvas lay images out themselves.
  const renditions: Array<Rendition> = [{ src, aspectRatio, crop, from: 0 }];
  for (const variant of magazine || canvas ? [] : (variants ?? [])) {
    const from = variant.minWidth;
    if (from > (renditions.at(-1)?.from ?? 0)) {
      renditions.push({
        src: variant.src,
        aspectRatio: variant.aspectRatio ?? aspectRatio,
        crop: variant.aspectRatio !== undefined,
        from,
      });
    }
  }
  const responsive = renditions.length > 1;
  const drawn = renditions.map((rendition, index) => ({
    ...rendition,
    src: renditionSrc(renditions, index),
  }));

  const draw = (rendition: Rendition) =>
    natural ? (
      <div {...stylex.props(styles.naturalWrapper)}>
        <img
          alt={altText}
          // One that isn't shown is never fetched.
          loading={responsive ? "lazy" : undefined}
          referrerPolicy="no-referrer"
          src={resolveImageSrc(rendition.src)}
          {...stylex.props(
            styles.naturalImage(rendition.aspectRatio),
            fullBleed && !canvas && styles.naturalImageFullBleed,
            uncappedHeight && styles.naturalImageUncapped,
            rendition.crop && styles.croppedImage(rendition.aspectRatio),
            rendition.crop && uncappedHeight && styles.croppedImageUncapped,
            !fullBleed && styles.naturalImageRounded,
            canvas && canvasBlockStyles.image,
          )}
        />
      </div>
    ) : (
      <AspectRatio aspectRatio={rendition.aspectRatio} rounded={!fullBleed}>
        <AspectRatioImage
          alt={altText}
          referrerPolicy="no-referrer"
          src={rendition.src}
        />
      </AspectRatio>
    );

  const image = responsive
    ? drawn.map((rendition, index) => (
        // Hidden ones are `display: none`, so the alt text is read once.
        <div key={rendition.from} data-rendition={`r${index}`}>
          {draw(rendition)}
        </div>
      ))
    : draw({ src, aspectRatio, crop, from: 0 });

  return (
    <figure
      data-image-renditions={responsive ? renditionsId : undefined}
      {...stylex.props(
        articleBodyStyles.imageFigure,
        fullBleed && !magazine && !canvas
          ? articleBodyStyles.imageFullBleed
          : undefined,
        canvas && canvasBlockStyles.figure,
        responsive && styles.container,
      )}
    >
      {responsive ? (
        <style>{renditionRules(renditionsId, renditions)}</style>
      ) : null}
      {magazine ? (
        <img
          alt={altText}
          data-mag-block-photo=""
          loading="lazy"
          referrerPolicy="no-referrer"
          src={resolveImageSrc(src)}
        />
      ) : canOpenLightbox ? (
        <button
          aria-label={altText || t`Open image`}
          type="button"
          onClick={(event) => {
            // The lightbox opens the rendition that is on screen.
            const shown = [
              ...event.currentTarget.querySelectorAll("[data-rendition]"),
            ].findIndex((element) => element.getClientRects().length > 0);
            flushSync(() => {
              setOpened(Math.max(shown, 0));
              setTransitionActive(true);
            });
            startLightboxViewTransition(() => setLightboxOpen(true));
          }}
          style={
            transitionActive && !lightboxOpen
              ? { viewTransitionName: transitionName }
              : undefined
          }
          {...stylex.props(styles.imageButton, styles.imageButtonInteractive)}
        >
          {image}
        </button>
      ) : (
        image
      )}
      {captionText && !canvas ? (
        <figcaption
          {...stylex.props(
            articleBodyStyles.imageCaption,
            fullBleed && !magazine && articleBodyStyles.imageFullBleedCaption,
          )}
        >
          {captionText}
        </figcaption>
      ) : null}
      {canOpenLightbox ? (
        <Lightbox
          alt={t`Image`}
          images={[
            {
              src: renditions[opened]?.src ?? src,
              alt: altText,
              transitionName: transitionActive ? transitionName : undefined,
            },
          ]}
          isOpen={lightboxOpen}
          onOpenChange={(open) => {
            setLightboxOpen(open);
            if (!open) setTransitionActive(false);
          }}
        />
      ) : null}
    </figure>
  );
}
