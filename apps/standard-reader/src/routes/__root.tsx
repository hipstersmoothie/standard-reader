import { I18nProvider as LinguiProvider } from "@lingui/react";
import { ImageSrcProvider } from "@standard-reader/design-system/image-source";
import { uiColor } from "@standard-reader/design-system/theme/color.stylex";
import { ui } from "@standard-reader/design-system/theme/semantic-color.stylex";
import * as stylex from "@stylexjs/stylex";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import {
  HeadContent,
  Scripts,
  createRootRouteWithContext,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useLayoutEffect } from "react";
// React Aria ships its own `I18nProvider` (drives locale-aware date/number
// primitives); Lingui's drives message translation. Both are needed, so alias
// them apart.
import { I18nProvider as AriaI18nProvider } from "react-aria-components";

import { AtRecordMeta } from "../components/at-record-meta";
import { NavTelemetry } from "../components/nav-telemetry";
import {
  APPEARANCE_SCALE_THEMES,
  interfaceFontTheme,
  paletteThemes,
} from "../components/reader/appearance-themes";
import { appearanceStyleVars } from "../components/reader/appearance-vars";
import { EngagementCountsVisibleProvider } from "../components/reader/engagement-visibility";
import { editorialFonts, editorialShadow } from "../components/reader/theme";
import { RecoverMissingSession } from "../components/recover-missing-session";
import { PlausibleAnalytics } from "../integrations/plausible/analytics";
import { user } from "../integrations/tanstack-query/api-user.functions";
import {
  listsQueryOptions,
  savedListsQueryOptions,
  sidebarPrefQueryOptions,
  sidebarQueryOptions,
} from "../integrations/tanstack-query/shell-queries";
import {
  DEFAULT_APPEARANCE,
  appearanceScheme,
  appearanceThemeColor,
} from "../lib/appearance";
import { googleFontsStylesheetUrl } from "../lib/google-fonts";
import { i18nForLocale } from "../lib/i18n";
import { intlLocale } from "../lib/locale";
import { getPublicUrlClient } from "../lib/public-url";
import { siteOgImageUrl, siteSocialMeta } from "../lib/site-metadata";
import {
  DEFAULT_THEME_MODE,
  PWA_BACKGROUND_COLOR_BY_SCHEME,
  RESOLVED_SCHEME_SCRIPT,
  THEME_COLOR_BY_SCHEME,
  writePwaThemeCookie,
} from "../lib/theme";
import { useFeedMetricsVisible } from "../lib/use-feed-preferences";
import { useImageCdnTransform } from "../lib/use-image-cdn";
import { useLocale } from "../lib/use-locale";
import { ReloadPrompt } from "../pwa/reload-prompt";
import { saveHandle } from "../utils/saved-handles";

import appCss from "../styles.css?url";

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime");
}

interface RouterContext {
  queryClient: QueryClient;
}

/**
 * The text-size dial as a root font-size multiplier.
 *
 * Scaling `html` reaches every rem in the app — type, spacing, radii, control
 * boxes and the fixed widths of the shell — rather than only the tokens we
 * remembered to route through a multiplier. Media queries are unaffected: they
 * resolve against the initial font size, so breakpoints stay where they are and
 * the layout switches at the same viewport width at every text size.
 */
const TEXT_SCALE_CSS = `
html { font-size: calc(100% * var(--sr-text-scale, 1)); }
`.trim();

// A custom palette states its own scheme (its paper decides), so it pins
// `color-scheme` rather than tracking the OS — that pin is also what resolves
// every `light-dark()` in the Radix scales a curated palette is built from.
const COLOR_SCHEME_CSS = `
html[data-theme="light"] { color-scheme: light; }
html[data-theme="dark"] { color-scheme: dark; }
html[data-theme="system"] { color-scheme: light; }
html[data-theme="custom"] { color-scheme: light; }
html[data-theme="custom"][data-palette-scheme="dark"] { color-scheme: dark; }
@media (prefers-color-scheme: dark) {
  html[data-theme="system"] { color-scheme: dark; }
}
`.trim();

/** Tag embed routes before paint (themed background comes from the embed route head). */
const EMBED_CARD_PATH_SCRIPT = `
(function () {
  var p = location.pathname;
  if (p.startsWith("/embed/subscribe/")) {
    document.documentElement.dataset.embed = "subscribe";
  } else if (p.startsWith("/embed/follow/")) {
    document.documentElement.dataset.embed = "follow";
  }
})();
`.trim();

const rootStyles = stylex.create({
  embedShellBody: {
    margin: 0,
  },
  // When installed (standalone), the OS draws the title bar in `theme_color`
  // directly above the web content with no divider. Add a hairline along the
  // top edge of the app so the title bar reads as separated from the content.
  // No-op in a normal browser tab, where the browser chrome already divides it.
  standaloneTitlebarBorder: {
    borderTopColor: uiColor.border1,
    borderTopStyle: "solid",
    borderTopWidth: {
      default: 0,
      "@media (display-mode: standalone)": 1,
    },
  },
});

/**
 * The OAuth callback redirects back with `loginSuccess`, `handle`, and `avatar`
 * appended to the real browser URL. TanStack Router's `location` is built only
 * from validated route search, so we read `window.location` directly, persist
 * the handle for the next sign-in, and strip the params from the URL.
 */
function PersistOAuthSavedHandle() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  useLayoutEffect(() => {
    if (globalThis.window === undefined) return;

    let url: URL;
    try {
      url = new URL(globalThis.location.href);
    } catch {
      return;
    }
    const loginSuccess = url.searchParams.get("loginSuccess");
    const handleParam = url.searchParams.get("handle");
    const avatarParam = url.searchParams.get("avatar");
    if (loginSuccess === "true" && handleParam && handleParam.trim() !== "") {
      const avatar =
        avatarParam && avatarParam.trim() !== "" ? avatarParam : null;
      saveHandle(handleParam.trim(), avatar);

      url.searchParams.delete("loginSuccess");
      url.searchParams.delete("handle");
      url.searchParams.delete("avatar");
      const qs = url.searchParams.toString();
      const next = `${url.pathname}${qs ? `?${qs}` : ""}${url.hash}`;
      globalThis.history.replaceState({}, "", next);
    }
  }, [pathname]);

  return null;
}

/** Session + shell bootstrap — skip re-fetch when hopping between child routes. */
const ROOT_BOOTSTRAP_STALE_TIME_MS = 5 * 60_000;

export const Route = createRootRouteWithContext<RouterContext>()({
  staleTime: ROOT_BOOTSTRAP_STALE_TIME_MS,
  loader: async ({ context }) => {
    const bootstrap = await user.getShellBootstrap();
    context.queryClient.setQueryData(
      user.getSessionQueryOptions.queryKey,
      bootstrap.session,
    );
    context.queryClient.setQueryData(
      user.getThemePreferenceQueryOptions.queryKey,
      bootstrap.theme,
    );
    context.queryClient.setQueryData(
      user.getLocalePreferenceQueryOptions.queryKey,
      bootstrap.locale,
    );
    context.queryClient.setQueryData(
      user.getLocaleHintQueryOptions.queryKey,
      bootstrap.localeHint,
    );
    context.queryClient.setQueryData(
      user.getTrackReadingHistoryPreferenceQueryOptions.queryKey,
      bootstrap.trackReading,
    );
    context.queryClient.setQueryData(
      user.getHomeScopePreferenceQueryOptions.queryKey,
      bootstrap.homeScope,
    );
    context.queryClient.setQueryData(
      user.getReaderVoicePreferenceQueryOptions.queryKey,
      bootstrap.readerVoice,
    );
    context.queryClient.setQueryData(
      user.getOpenLinksPreferenceQueryOptions.queryKey,
      bootstrap.openLinks,
    );
    // Seeded so SSR already writes image URLs on the reader's chosen host —
    // a later client query would swap every `src` after hydration.
    context.queryClient.setQueryData(
      user.getImageCdnPreferenceQueryOptions.queryKey,
      bootstrap.imageCdn,
    );
    context.queryClient.setQueryData(
      user.getOpenCollectionsInMagazinePreferenceQueryOptions.queryKey,
      bootstrap.openCollectionsInMagazine,
    );
    context.queryClient.setQueryData(
      user.getReadingTypographyPreferenceQueryOptions.queryKey,
      bootstrap.readingTypography,
    );
    // Seeded here so the palette, its scheme and the dial multipliers are known
    // during SSR — without this the shell paints the default theme first and
    // swaps once the client query lands.
    context.queryClient.setQueryData(
      user.getAppearancePreferenceQueryOptions.queryKey,
      bootstrap.appearance,
    );
    context.queryClient.setQueryData(
      user.getUsePublicationThemePreferenceQueryOptions.queryKey,
      bootstrap.usePublicationTheme,
    );
    // Seeded so article cards paint their engagement counts (or don't) on the
    // first pass — a later client query would visibly pop the meta line — and
    // so a "Load more" reader never sees the infinite-scroll sentinel fire once
    // before the preference lands.
    context.queryClient.setQueryData(
      user.getHideFeedMetricsPreferenceQueryOptions.queryKey,
      bootstrap.hideFeedMetrics,
    );
    context.queryClient.setQueryData(
      user.getFeedPaginationPreferenceQueryOptions.queryKey,
      bootstrap.feedPagination,
    );
    if (bootstrap.shell) {
      context.queryClient.setQueryData(
        sidebarQueryOptions().queryKey,
        bootstrap.shell.sidebar,
      );
      context.queryClient.setQueryData(
        listsQueryOptions().queryKey,
        bootstrap.shell.lists,
      );
      context.queryClient.setQueryData(
        savedListsQueryOptions().queryKey,
        bootstrap.shell.savedLists,
      );
      context.queryClient.setQueryData(
        sidebarPrefQueryOptions().queryKey,
        bootstrap.shell.sidebarPref,
      );
    }
  },
  head: () => {
    const baseUrl = getPublicUrlClient();
    return {
      meta: [
        { charSet: "utf8" },
        {
          name: "viewport",
          content: "width=device-width, initial-scale=1, viewport-fit=cover",
        },
        // NOTE: `theme-color` is intentionally NOT here — TanStack dedupes meta
        // by `name`, so the light/dark pair would collapse to one. They're
        // rendered as raw tags in RootDocument's <head> instead.
        { name: "apple-mobile-web-app-capable", content: "yes" },
        { name: "apple-mobile-web-app-title", content: "Standard Reader" },
        ...siteSocialMeta({
          url: baseUrl,
          ogImage: siteOgImageUrl(baseUrl),
        }),
        {
          name: "google-site-verification",
          content: "p35WlJ32yt-tsksqm9KFeTHKgWNN99eeCXsVhcMb7-8",
        },
      ],
      links: [
        { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
        {
          rel: "apple-touch-icon",
          href: "/apple-touch-icon.png",
          sizes: "180x180",
        },
        // `use-credentials` even though it's same-origin: a manifest is fetched
        // with credentials omitted by default, and `/manifest.json` is a server
        // route that reads the reader's theme colors off a cookie.
        {
          rel: "manifest",
          href: "/manifest.json",
          crossOrigin: "use-credentials" as const,
        },
        { rel: "preconnect", href: "https://fonts.googleapis.com" },
        {
          rel: "preconnect",
          href: "https://fonts.gstatic.com",
          crossOrigin: "anonymous" as const,
        },
        {
          rel: "stylesheet",
          href: "https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,300;0,6..72,400;0,6..72,500;0,6..72,600;1,6..72,300;1,6..72,400;1,6..72,500&family=Atkinson+Hyperlegible+Next:wght@400;500;600;700;800;900&family=Spline+Sans+Mono:wght@400;500;600&display=optional",
        },
        { rel: "stylesheet", href: appCss },
        import.meta.env.DEV
          ? { rel: "stylesheet", href: "/virtual:stylex.css" }
          : null,
      ].filter((link) => link !== null),
    };
  },
  shellComponent: RootDocument,
});

function isEmbedPath(pathname: string): boolean {
  return pathname.startsWith("/embed/");
}

/**
 * The embed *card* routes — the publication subscribe embed and the author
 * follow embed. They shed the app chrome and the reader's own appearance
 * settings: the card paints in its subject's palette inside someone else's page.
 */
function isEmbedCardPath(pathname: string): boolean {
  return (
    pathname.startsWith("/embed/subscribe/") ||
    pathname.startsWith("/embed/follow/")
  );
}

/** `<html data-embed>` value for an embed card route, matching the pre-paint script. */
function embedCardKind(pathname: string): "subscribe" | "follow" | undefined {
  if (pathname.startsWith("/embed/subscribe/")) return "subscribe";
  if (pathname.startsWith("/embed/follow/")) return "follow";
  return undefined;
}

function RootDocument({ children }: { children: React.ReactNode }) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const isEmbedCard = isEmbedCardPath(pathname);
  const { data: themePreference } = useQuery({
    ...user.getThemePreferenceQueryOptions,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
  const themeMode = themePreference?.mode ?? DEFAULT_THEME_MODE;
  // Read once here and handed down by context: the components that draw the
  // counts live in `reader/primitives`, which the browser extension also
  // imports, so they must not reach for a server fn themselves.
  const engagementCountsVisible = useFeedMetricsVisible();
  // Same reason: image components shared with the extension read the reader's
  // image host from the design system's context, never from a server fn.
  const imageSrcTransform = useImageCdnTransform();
  // Seeded by the same shell bootstrap as the theme mode, so the palette, its
  // scheme, and the dial multipliers are all known during SSR — the custom
  // theme paints on the first frame with no flash of the editorial one.
  const { data: appearanceData } = useQuery({
    ...user.getAppearancePreferenceQueryOptions,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
  const appearance = appearanceData?.preference ?? DEFAULT_APPEARANCE;
  const isCustomTheme = themeMode === "custom";
  const paletteScheme = appearanceScheme(appearance);
  const appearanceVars = appearanceStyleVars(appearance, {
    includePalette: isCustomTheme,
  });
  const customUiFontUrl =
    appearance.font === "custom" && appearance.customFontFamily
      ? googleFontsStylesheetUrl(appearance.customFontFamily)
      : null;
  const fontTheme = interfaceFontTheme(appearance.font);
  // Resolved server-side (DB -> cookie -> Accept-Language) and hydrated with
  // the shell bootstrap, so `lang`/`dir` are correct on the first paint and
  // there is no flash of mis-directed layout.
  const { locale, direction } = useLocale();
  // SSR can't see the OS preference, so "system" defaults to light for the
  // initial paint; RESOLVED_SCHEME_SCRIPT corrects it synchronously before the
  // first paint, and the effect below keeps it in sync afterwards. A custom
  // palette needs no correcting — it carries its own scheme.
  const ssrScheme = isCustomTheme
    ? paletteScheme
    : themeMode === "dark"
      ? "dark"
      : "light";
  const themeColor = isCustomTheme
    ? appearanceThemeColor(appearance)
    : THEME_COLOR_BY_SCHEME[ssrScheme];

  // Keep the title-bar color on the *resolved* scheme as the user toggles theme
  // (or, in "system" mode, as the OS preference flips) without a reload.
  useEffect(() => {
    if (globalThis.window === undefined) return;
    const query = globalThis.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (themeMode === "custom") {
        meta?.setAttribute("content", themeColor);
        // A custom palette's paper is both the title bar and the splash.
        writePwaThemeCookie({
          themeColor,
          backgroundColor: themeColor,
        });
        return;
      }
      const resolved =
        themeMode === "dark"
          ? "dark"
          : themeMode === "light"
            ? "light"
            : query.matches
              ? "dark"
              : "light";
      meta?.setAttribute("content", THEME_COLOR_BY_SCHEME[resolved]);
      // The manifest is fetched out-of-band and can't read the DOM, so the
      // colors it reports for the PWA's system bars ride along on a cookie.
      writePwaThemeCookie({
        themeColor: THEME_COLOR_BY_SCHEME[resolved],
        backgroundColor: PWA_BACKGROUND_COLOR_BY_SCHEME[resolved],
      });
    };
    apply();
    if (themeMode !== "system") return;
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [themeMode, themeColor]);

  return (
    <html
      lang={locale}
      dir={direction}
      data-theme={themeMode}
      data-palette-scheme={isCustomTheme ? paletteScheme : undefined}
      data-theme-color={isCustomTheme ? themeColor : undefined}
      data-embed={embedCardKind(pathname)}
      // The spacing / radius / control-size themes belong HERE, not on <body>.
      // The semantic scales are declared as `--gap-md: var(--spacing-2)` at
      // `:root`, and a custom property's value is resolved on the element that
      // declares it — so overriding `--spacing-*` further down the tree changes
      // padding that reads a spacing token directly, while every `gap`,
      // `horizontalSpace` and `verticalSpace` keeps the value it already
      // computed at the root. Applied on the same element, the override lands
      // before those scales resolve and the whole spacing system moves with it.
      {...stylex.props(isEmbedCard ? undefined : APPEARANCE_SCALE_THEMES)}
      style={isEmbedCard ? undefined : appearanceVars}
      suppressHydrationWarning
    >
      <head>
        {/* Browser/PWA title-bar color. A single meta (no media query) whose
            content tracks the *resolved* scheme — set pre-paint by
            RESOLVED_SCHEME_SCRIPT and kept in sync by useThemeColorMeta — so an
            explicit in-app light/dark override wins over the OS preference. A
            custom palette supplies its own page color instead. */}
        <meta name="theme-color" content={themeColor} />
        {/* Which AT Protocol records this page is built from. Raw tags for the
            same reason theme-color is — the `at:` names repeat and route
            `head.meta` dedupes by name. See `#/lib/at-meta-tags`. */}
        <AtRecordMeta />
        {customUiFontUrl ? (
          <link
            rel="stylesheet"
            href={customUiFontUrl}
            referrerPolicy="no-referrer"
          />
        ) : null}
        <style dangerouslySetInnerHTML={{ __html: TEXT_SCALE_CSS }} />
        <style dangerouslySetInnerHTML={{ __html: COLOR_SCHEME_CSS }} />
        <script dangerouslySetInnerHTML={{ __html: EMBED_CARD_PATH_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: RESOLVED_SCHEME_SCRIPT }} />
        {/* Must stay AFTER the script above. `HeadContent` renders
            `<link rel="manifest">`, and the browser fetches the manifest as it
            parses that tag — the inline script runs synchronously before it and
            is what leaves `PWA_THEME_COOKIE` in the jar for that fetch to send.
            Move the script below this and even a first visit in dark mode
            fetches a light manifest. */}
        <HeadContent />
      </head>
      <body
        {...stylex.props(
          isEmbedCard
            ? rootStyles.embedShellBody
            : [
                // One theme per token group: the palette replaces the editorial
                // colors outright rather than layering over them, and the
                // interface font (when the reader picked one) replaces the
                // editorial stack the same way.
                ...paletteThemes(
                  isCustomTheme ? appearance.palette : "almanac",
                ),
                fontTheme ?? editorialFonts,
                editorialShadow,
                ui.bg,
                ui.text,
                rootStyles.standaloneTitlebarBorder,
              ],
        )}
      >
        <PersistOAuthSavedHandle />
        <RecoverMissingSession />
        <NavTelemetry />
        {isEmbedPath(pathname) ? null : <PlausibleAnalytics />}
        {isEmbedPath(pathname) ? null : <ReloadPrompt />}
        {/* Aria: locale-aware dates/numbers in the React Aria primitives
            (calendar, date picker, number field), which until now silently fell
            back to the browser default. Lingui: message translation. */}
        <AriaI18nProvider locale={intlLocale(locale)}>
          <LinguiProvider i18n={i18nForLocale(locale)}>
            <EngagementCountsVisibleProvider value={engagementCountsVisible}>
              <ImageSrcProvider transform={imageSrcTransform}>
                {children}
              </ImageSrcProvider>
            </EngagementCountsVisibleProvider>
          </LinguiProvider>
        </AriaI18nProvider>

        <Scripts />
      </body>
    </html>
  );
}
