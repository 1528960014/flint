/** Own only decorative playback; applications own the state that enables it. */
export function startBrandPlayback(element: Element, createAnimations: () => Animation[]): () => void {
  const document = element.ownerDocument;
  const window = document.defaultView;
  if (!window?.matchMedia || typeof element.animate !== "function") return () => {};
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let animations: Animation[] = [];
  let visible = true;
  let windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
  const disposeAnimations = () => {
    animations.forEach(animation => {
      animation.cancel();
      // Cancellation stops playback, but the effect still owns its target and
      // keyframes. Release that graph when this playback lifetime ends.
      animation.effect = null;
    });
    animations = [];
  };

  const isHiddenByStyle = (): boolean => {
    if (element.isConnected === false) return true;
    if (typeof window.getComputedStyle !== "function") return false;
    try {
      const style = window.getComputedStyle(element);
      return style.visibility === "hidden" || style.display === "none";
    } catch {
      return false;
    }
  };

  const synchronize = () => {
    if (reducedMotion.matches) {
      disposeAnimations();
    } else if (document.hidden || !windowFocused || !visible || isHiddenByStyle()) {
      animations.forEach(animation => animation.pause());
    } else if (animations.length === 0) {
      animations = createAnimations();
    } else {
      animations.forEach(animation => animation.play());
    }
  };
  const onWindowBlur = () => {
    windowFocused = false;
    synchronize();
  };
  const onWindowFocus = () => {
    windowFocused = true;
    synchronize();
  };
  const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false;
    synchronize();
  });
  observer?.observe(element);

  // IntersectionObserver does not fire when an ancestor hides via `visibility: hidden`
  // (e.g. KeepAlive session slots or offscreen SceneViewport panes). Observe only the
  // nearest slot/scene hosts so hidden decorative WAAPI animations pause immediately.
  let ancestorObserver: MutationObserver | undefined;
  if (typeof MutationObserver !== "undefined") {
    const hosts = [
      element.closest?.("[data-session-slot-active]"),
      element.closest?.("[data-openbitfun-scene-id]"),
    ].filter((node): node is Element => Boolean(node));
    if (hosts.length > 0) {
      ancestorObserver = new MutationObserver(() => synchronize());
      for (const host of hosts) {
        ancestorObserver.observe(host, {
          attributes: true,
          attributeFilter: ["class", "style", "aria-hidden", "data-session-slot-active"],
        });
      }
    }
  }

  synchronize();
  reducedMotion.addEventListener("change", synchronize);
  document.addEventListener("visibilitychange", synchronize);
  window.addEventListener?.("blur", onWindowBlur);
  window.addEventListener?.("focus", onWindowFocus);
  return () => {
    disposeAnimations();
    observer?.disconnect();
    ancestorObserver?.disconnect();
    reducedMotion.removeEventListener("change", synchronize);
    document.removeEventListener("visibilitychange", synchronize);
    window.removeEventListener?.("blur", onWindowBlur);
    window.removeEventListener?.("focus", onWindowFocus);
  };
}
