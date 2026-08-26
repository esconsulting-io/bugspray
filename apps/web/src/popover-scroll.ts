type ScrollTarget = {
  addEventListener(type: "scroll", listener: EventListener, options: true): void;
  removeEventListener(type: "scroll", listener: EventListener, options: true): void;
};

type OpenPopover = Pick<HTMLElement, "contains" | "hidePopover">;

export function dismissPopoversOnScroll(
  scrollTarget: ScrollTarget,
  openPopovers: () => ArrayLike<OpenPopover>
) {
  const dismiss = (event: Event) => {
    const popovers = openPopovers();
    for (let index = 0; index < popovers.length; index += 1) {
      if (popovers[index].contains(event.target as Node | null)) continue;
      popovers[index].hidePopover();
    }
  };

  scrollTarget.addEventListener("scroll", dismiss, true);
  return () => scrollTarget.removeEventListener("scroll", dismiss, true);
}
