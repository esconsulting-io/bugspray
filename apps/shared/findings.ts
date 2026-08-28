export function findingPath(publicNumber: number) {
  if (!Number.isSafeInteger(publicNumber) || publicNumber < 1) {
    throw new Error("Finding public numbers must be positive integers.");
  }
  return `/findings/${publicNumber}`;
}

export function parseFindingPublicNumber(identifier: string) {
  if (!/^[1-9]\d*$/.test(identifier)) return null;
  const publicNumber = Number(identifier);
  return Number.isSafeInteger(publicNumber) ? publicNumber : null;
}

export function canonicalFindingPath(pathname: string, publicNumber: number) {
  const canonicalPath = findingPath(publicNumber);
  return pathname === canonicalPath ? null : canonicalPath;
}
