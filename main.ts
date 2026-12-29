import { db } from "./src/db";
import { runAutoMatching } from "./src/matcher";

async function main() {
  const startTime = performance.now();
  await runAutoMatching("900997767");
  const autoMatchingEndTime = performance.now();
  await db.end();
  const dbEndTime = performance.now();
  console.log(`
    Total time: ${dbEndTime - startTime} ms
    Automatching time: ${autoMatchingEndTime - startTime} ms`);
}

main().catch(async (e) => {
  console.error(e);
  await db.end();
  process.exit(1);
});
