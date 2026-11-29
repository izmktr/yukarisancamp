export function countBoardOperations(article: Record<string, unknown>): {
  operationCount: number;
  redOperationCount: number;
} | null {
  const rows = Array.isArray(article.ubTimeline)
    ? article.ubTimeline
    : Array.isArray(article.ubRows)
      ? article.ubRows
      : Array.isArray(article.ubTimes)
        ? article.ubTimes
        : null;
  if (!rows) return null;

  let operationCount = 0;
  let redOperationCount = 0;
  for (const value of rows) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const time = typeof row.time === 'string' ? row.time : '';
    const character = typeof row.character === 'string' ? row.character.trim() : '';
    if (!time && !character) continue;

    const active = (Array.isArray(row.activeIcons)
      && row.activeIcons.some((index: unknown) => Number.isInteger(index) && typeof index === 'number' && index >= 0 && index <= 4))
      || row.autoActive === true;
    const red = row.timing === true || (row.isAddedRow === true && active);
    if (active || red) operationCount += 1;
    if (red) redOperationCount += 1;
  }
  return { operationCount, redOperationCount };
}
