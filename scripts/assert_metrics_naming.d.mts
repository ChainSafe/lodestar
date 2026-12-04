export function lintMetricSource(
  filePath: string,
  sourceText: string
): {
  violations: string[];
  seenLegacyUppercase: Set<string>;
  seenLegacyCounters: Set<string>;
};
export function checkMetricNaming(rootDir: string): string[];
