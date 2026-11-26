#!/usr/bin/env node
import { main } from "../src/main.ts";

main().catch((error) => {
  console.error(`hl-web: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
