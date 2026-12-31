import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Keep raw Shadow DOM styles intact instead of Vitest's default CSS stub.
    css: { include: [/\.css\?raw$/] },
    passWithNoTests: false
  }
});
