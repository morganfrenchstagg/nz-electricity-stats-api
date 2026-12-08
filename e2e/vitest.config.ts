import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// the end-to-end tests, which run the worker in workerd and request it over HTTP (see harness.ts). npm test runs the
// unit tests in src, and npm run test:e2e these
export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  test: {
    include: ["e2e/**/*.test.ts"],
    // each file bundles the worker and starts workerd before its first test
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
