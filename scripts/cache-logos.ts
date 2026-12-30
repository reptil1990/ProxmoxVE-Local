/**
 * Build-time script: fetch all logos listed in the catalog and cache them to public/logos/.
 * Called as part of `npm run build` so the app starts with logos pre-cached.
 */

import { getScriptCards } from '../src/server/services/pbScripts';
import { cacheLogos } from '../src/server/services/logoCacheService';

async function main() {
  console.log('[cache-logos] Fetching script list from the catalog...');
  const cards = await getScriptCards();

  const entries = cards
    .filter((card) => card.logo)
    .map((card) => ({ slug: card.slug, url: card.logo! }));

  console.log(`[cache-logos] Caching ${entries.length} logos...`);
   
  const result = await cacheLogos(entries, { verbose: true });
  console.log(
    `[cache-logos] Done: ${result.downloaded} downloaded, ${result.skipped} already cached, ${result.errors} errors`,
  );
}

main().catch((err) => {
  console.error('[cache-logos] Failed:', err);
  // Non-fatal — build should continue even if logo caching fails
  process.exit(0);
});
