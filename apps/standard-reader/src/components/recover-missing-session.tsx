"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { telemetryApi } from "#/integrations/tanstack-query/api-telemetry.functions";
import { user } from "#/integrations/tanstack-query/api-user.functions";
import { clearPersonalOfflineData } from "#/pwa/offline-cache";
import { getSavedHandles } from "#/utils/saved-handles";

/**
 * Re-checks the session from the browser when a page arrived signed out.
 *
 * The page's signed-in state comes from the document request: the root loader
 * runs `getShellBootstrap` during SSR with that request's cookies. If the
 * document comes back as a guest while the session cookie is valid, the whole
 * shell renders signed out, but the app's own data requests still carry the
 * cookie and come back signed in. Readers saw their subscriptions load into the
 * sidebar and then the page looked logged out. Two things can cause that:
 *
 * - the service worker answering the navigation with a guest copy of the page
 *   it cached before sign-in (offline, or a fetch that failed);
 * - a browser sending the worker's navigation request without the cookie.
 *
 * So once per page load, if the shell came back signed out on a browser that
 * has signed in before (it has a saved handle, written on every sign-in), ask
 * the server again. If that request is signed in, drop the guest's cached
 * pages and data and re-run the loaders, which re-seed the session.
 *
 * Browsers that have never signed in skip the check entirely, so it costs
 * nothing for most guests.
 */
export function RecoverMissingSession() {
  const router = useRouter();
  const queryClient = useQueryClient();

  useEffect(() => {
    const session = queryClient.getQueryData(
      user.getSessionQueryOptions.queryKey,
    );
    if (session?.user) return;
    if (getSavedHandles(globalThis.document.cookie).length === 0) return;

    let cancelled = false;
    void (async () => {
      const bootstrap = await user.getShellBootstrap();
      if (cancelled || !bootstrap.session?.user) return;

      void telemetryApi
        .recordClientEvent({
          data: {
            name: "auth.session.recovered",
            attrs: {
              pathname: globalThis.location.pathname,
              controlled: Boolean(
                globalThis.navigator.serviceWorker?.controller,
              ),
            },
          },
        })
        .catch(() => {
          // Telemetry must never block the recovery.
        });

      // The cached pages and data are the guest's; leaving them would let the
      // worker serve the signed-out shell again the next time it falls back.
      await clearPersonalOfflineData().catch(() => {
        // A cache that cannot be deleted must not stop the sign-in showing.
      });
      if (cancelled) return;
      await router.invalidate();
    })().catch(() => {
      // Offline or the server is down: the page stays as it rendered.
    });

    return () => {
      cancelled = true;
    };
    // Once per page load: the check is about how the document arrived.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
}
