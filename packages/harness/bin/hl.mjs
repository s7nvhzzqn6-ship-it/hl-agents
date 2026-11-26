#!/usr/bin/env node
import { main } from "../src/surfaces/cli/index.ts";

main().catch((error) => {
  console.error(`hl: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
