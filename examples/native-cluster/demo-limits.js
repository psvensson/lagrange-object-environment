// Fixed deployment policy, selected before acquisition. A running cohort never
// renews its deadline. Historical published-package acceptance stays separate.
export const DEMO_STARTUP_MS = 160_000;
export const DEMO_CLEANUP_MS = 15_000;

export const SOURCE_DEVELOPMENT_BOUNDS = Object.freeze({
  startupMs: 600_000,
  acceptanceMs: 900_000,
  cleanupMs: DEMO_CLEANUP_MS,
});

const browse = Object.freeze({name: 'source-browse', bounds: SOURCE_DEVELOPMENT_BOUNDS});
const yaxo = Object.freeze({name: 'fresh-yaxo-first-install', bounds: Object.freeze({
  startupMs: 2_400_000, acceptanceMs: 2_700_000, cleanupMs: DEMO_CLEANUP_MS,
})});

export function sourceWorkload(application) {
  if (application === undefined) return browse;
  if (application === 'yaxo') return yaxo;
  throw new TypeError('Unknown source application');
}
