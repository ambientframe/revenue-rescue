import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

test("canonical operator console is legible", async ({ page }, info) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Revenue Rescue" })).toBeVisible();
  await page.getByRole("button", { name: "Load canonical night" }).click();
  await expect(page.getByRole("button", { name: /Maria Chen/ })).toBeVisible();
  await page.getByRole("button", { name: /Maria Chen/ }).click();
  await expect(page.getByText("What happened")).toBeVisible();
  await expect(page.getByText("Needs a human")).toBeVisible();
  await expect(page.getByText("routed · after_hours_dispatcher")).toBeVisible();

  const dir = path.join(process.cwd(), "proof", "screenshots");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${info.project.name}-canonical.png`);
  await page.screenshot({ path: file, fullPage: true });
});

test("narrow viewport does not hide the inspector", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Load canonical night" }).click();
  await expect(page.getByRole("heading", { name: "Revenue Rescue" })).toBeVisible();
  await expect(page.getByText("What happened")).toBeVisible();
});
