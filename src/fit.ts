import type {Asset, FitProfile} from './contracts.js';

/**
 * Compares a registered device against a recorded assessment profile.
 * Returns the stable issue codes used by planning, reservation and the
 * label-correction re-check.
 */
export function mismatch(asset: Asset, expected: FitProfile): string[] {
  const result: string[] = [];
  if (asset.kind !== expected.kind) {
    result.push('kind');
  }
  if (asset.widthMm < expected.minWidthMm || asset.widthMm > expected.maxWidthMm) {
    result.push('width');
  }
  if (asset.loadKg < expected.loadKg) {
    result.push('rated-load');
  }
  for (const feature of expected.requiredFeatures) {
    if (!asset.features.includes(feature)) {
      result.push('missing-feature:' + feature);
    }
  }
  return result;
}
