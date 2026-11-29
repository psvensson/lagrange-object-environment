// Fixed deployment policy, selected before acquisition. A running cohort never
// renews its deadline. Historical published-package acceptance stays separate.
export const DEMO_STARTUP_MS = 160_000;
export const DEMO_CLEANUP_MS = 15_000;

export const SOURCE_DEVELOPMENT_BOUNDS = Object.freeze({
  startupMs: 600_000,
  acceptanceMs: 900_000,
  cleanupMs: DEMO_CLEANUP_MS,
});
