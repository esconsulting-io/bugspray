export function findingMetadataFits(
  availableWidth: number,
  contentWidth: number,
  unconstrainedHeight: number,
  constrainedHeight: number
) {
  return contentWidth <= availableWidth && constrainedHeight <= unconstrainedHeight;
}

export function firstWrappedControlSlot(
  headerTop: number,
  controls: Array<{ left: number; top: number }>
) {
  const wrapped = controls.filter(({ top }) => top > headerTop);
  if (!wrapped.length) return null;
  const top = Math.min(...wrapped.map((control) => control.top));
  return {
    top,
    left: Math.min(...wrapped.filter((control) => control.top === top).map((control) => control.left))
  };
}

export function findingMetadataCollapse(lift: number, metadataBottom: number, headerBottom: number) {
  return Math.min(lift, Math.max(0, metadataBottom - headerBottom));
}
