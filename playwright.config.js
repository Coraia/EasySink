import fs from "node:fs";
import { defineConfig, chromium } from "@playwright/test";
const evidence = process.env.WR_E2E_EVIDENCE;
const jsonReports = [
  evidence && evidence + "/results.json",
  process.env.WR_E2E_REGRESSION_REPORT,
].filter(Boolean);
const appPort = process.env.WR_E2E_PORT || "18767";
const channel =
  process.env.WR_E2E_CHANNEL ||
  (fs.existsSync(chromium.executablePath()) ? undefined : "chrome");
export default defineConfig({
  outputDir: evidence ? evidence + "/results" : "test-results",
  testDir: "./tests/browser",
  fullyParallel: false,
  workers: 1,
  timeout: 30000,
  expect: { timeout: 8000 },
  reporter: [
    ["list"],
    [
      "html",
      {
        open: "never",
        ...(evidence && { outputFolder: evidence + "/report" }),
      },
    ],
    ...jsonReports.map((outputFile) => ["json", { outputFile }]),
  ],
  use: {
    baseURL: `http://127.0.0.1:${appPort}`,
    browserName: "chromium",
    ...(channel ? { channel } : {}),
    viewport: { width: 1440, height: 1000 },
    trace: evidence ? "on" : "retain-on-failure",
    screenshot: evidence ? "on" : "only-on-failure",
  },
  webServer: {
    command: ".venv/bin/python scripts/test_server.py",
    stdout: "pipe",
    url: `http://127.0.0.1:${appPort}/health`,
    reuseExistingServer: false,
    timeout: 20000,
  },
});
