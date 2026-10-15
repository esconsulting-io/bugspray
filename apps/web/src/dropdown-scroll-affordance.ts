const scrollSelector = ".afui-design-select__content-scroll, .menu-select-popover > .afui-scroll-area";
/**
 * Apply Bug Spray’s partial-row and shadow affordance to its existing dropdowns.
 * @returns Cleanup that stops measuring and listening for page updates.
 */
export function initializeDropdownScrolling() {
  const initialized = new WeakSet<HTMLElement>();
  const sizeList = (scroll: HTMLElement) => {
    const scrollTop = scroll.scrollTop;
    scroll.style.removeProperty("max-height");
    const availableHeight = scroll.clientHeight;
    if (!availableHeight) return;
    const firstLayout = !initialized.has(scroll);
    initialized.add(scroll);
    if (scroll.scrollHeight <= availableHeight) return;
    const viewportTop = scroll.getBoundingClientRect().top;
    const rows = scroll.querySelectorAll<HTMLElement>(".afui-design-select__item, :scope > button");
    let viewportHeight = 0;
    rows.forEach((row) => {
      const rect = row.getBoundingClientRect();
      const rowBoundary = rect.top - viewportTop + scroll.scrollTop + rect.height / 2;
      if (rowBoundary <= availableHeight) viewportHeight = rowBoundary;
    });
    if (viewportHeight > 0) scroll.style.maxHeight = `${viewportHeight}px`;
    // Measuring without the cap can clamp scrollTop; preserve the user’s position.
    scroll.scrollTop = scrollTop;
    // Reveal the selection after finalizing the smaller viewport, once per opening.
    const selected = firstLayout ? scroll.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') : null;
    if (selected) {
      const selectedRect = selected.getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      if (selectedRect.top < viewport.top || selectedRect.bottom > viewport.bottom) {
        scroll.scrollTop += selectedRect.top - viewport.top - parseFloat(getComputedStyle(scroll).paddingTop);
      }
    }
  };
  const updateShadowState = (scroll: HTMLElement) => {
    scroll.parentElement?.toggleAttribute("data-scroll-above", scroll.scrollTop > 0);
    scroll.parentElement?.toggleAttribute("data-scroll-below", scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1);
  };
  const onScroll = (event: Event) => {
    const scroll = event.target;
    if (scroll instanceof HTMLElement && scroll.matches(scrollSelector)) updateShadowState(scroll);
    else refresh();
  };
  let stopped = false;
  let frame = 0;
  const refresh = () => {
    if (stopped) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => document.querySelectorAll<HTMLElement>(scrollSelector).forEach((scroll) => {
      scroll.classList.remove("afui-scroll-area--visible");
      scroll.classList.add("afui-scroll-area--hidden", "bugspray-dropdown-scroll");
      sizeList(scroll);
      const parent = scroll.parentElement;
      if (!parent) return;
      parent.classList.add("bugspray-dropdown-scroll-parent");
      parent.style.setProperty("--bugspray-dropdown-scroll-top", `${scroll.offsetTop}px`);
      parent.style.setProperty("--bugspray-dropdown-scroll-left", `${scroll.offsetLeft}px`);
      parent.style.setProperty("--bugspray-dropdown-scroll-width", `${scroll.clientWidth}px`);
      parent.style.setProperty("--bugspray-dropdown-scroll-height", `${scroll.clientHeight}px`);
      updateShadowState(scroll);
    }));
  };
  const observer = new MutationObserver(refresh);
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("toggle", refresh, true);
  document.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", refresh);
  void document.fonts.ready.then(refresh);
  refresh();

  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    document.removeEventListener("toggle", refresh, true);
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", refresh);
  };
}
