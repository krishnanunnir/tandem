#!/usr/bin/env node
// Entry point for `npm link` / `npx`: Node >= 22.19 runs the TypeScript sources directly.
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 19)) {
  console.error(`Tandem requires Node.js >= 22.19.0 (found ${process.versions.node}).`);
  process.exit(1);
}
import("../src/main.ts");
