import type { ItemVerificationCheck } from './types.js';

export const VERIFICATION_APPLICABILITY_NOTICE =
  'current/stale/unknown indicates acceptance-text alignment; attested tiers (host_attested / hook_attested) further bind codeFingerprint against workspace edits.';

function priority(check: ItemVerificationCheck): number {
  if (check.result === 'failed') return 0;
  if (check.result === 'stale' || check.applicability === 'stale') return 1;
  if (check.result === 'not_tested') return 2;
  if (check.applicability !== 'current') return 3;
  return 4;
}

export function selectVerificationHandoff(
  checks: ItemVerificationCheck[],
  itemId: string,
  limit: number,
) {
  const selected = [...checks]
    .sort((left, right) => priority(left) - priority(right))
    .slice(0, limit);
  return {
    checks: selected,
    coverage: {
      total: checks.length,
      shown: selected.length,
      omitted: checks.length - selected.length,
      counts: {
        failed: checks.filter((check) => check.result === 'failed').length,
        notTested: checks.filter((check) => check.result === 'not_tested').length,
        passed: checks.filter((check) => check.result === 'passed').length,
        stale: checks.filter(
          (check) => check.result === 'stale' || check.applicability === 'stale',
        ).length,
        unknown: checks.filter(
          (check) => check.applicability !== 'current' && check.applicability !== 'stale',
        ).length,
      },
      readCommand: `navmark item show ${itemId} --json`,
    },
  };
}
