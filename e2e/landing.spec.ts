import { expect, test } from "@playwright/test";

test.describe("landing page", () => {
  test("renders hero, illustrative case file and sections", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", { level: 1, name: /Every codebase has a story/ }),
    ).toBeVisible();
    await expect(page.getByText("Illustrative report · not real repository data")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "What an archaeologist would find" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Evidence first. Narrative second." }),
    ).toBeVisible();
  });

  test("validates repository input", async ({ page }) => {
    await page.goto("/");
    const input = page.getByLabel("GitHub repository URL");
    const submit = page.getByRole("button", { name: "Investigate" });

    await input.fill("https://gitlab.com/a/b");
    await submit.click();
    await expect(
      page.getByText("Only public repositories on github.com are supported."),
    ).toBeVisible();

    await input.fill("https://github.com/vercel/ms");
    await submit.click();
    await expect(page.getByText(/Case opened for/)).toContainText("vercel/ms");
  });

  test("has no horizontal overflow", async ({ page }) => {
    await page.goto("/");
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
