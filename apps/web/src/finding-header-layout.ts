export function findingMetadataFits(
  availableWidth: number,
  contentWidth: number,
  unconstrainedHeight: number,
  constrainedHeight: number
) {
  return contentWidth <= availableWidth && constrainedHeight <= unconstrainedHeight;
}
