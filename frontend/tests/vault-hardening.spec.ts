import { expect, test, type Page } from "@playwright/test";

const quick = (page: Page) => page.getByRole("textbox", { name: "Название новой задачи", exact: true });

test("long cyrillic/emoji title survives quick-add and reload", async ({ page }) => {
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  const title = "Очень длинное название задачи 🚀 с эмодзи и пробелами, которое не помещается в заголовок строки целиком";
  await quick(page).fill(title);
  await quick(page).press("Enter");
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
});

test("markdown preview never executes externally edited HTML/JS", async ({ page }) => {
  let alertFired = false;
  page.on("dialog", async (dialog) => {
    alertFired = true;
    await dialog.dismiss().catch(() => undefined);
  });
  await page.goto("/");
  await expect(quick(page)).toBeEnabled();
  await quick(page).fill("XSS проверка");
  await quick(page).press("Enter");
  await page.getByRole("button", { name: "XSS проверка", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const description = page.getByLabel("Описание Markdown", { exact: true });
  await description.fill("# Заголовок\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>\n\n- [ ] пункт чек-листа\n");
  // Preview renders below the editor while typing.
  await expect(page.getByText("<script>alert(1)</script>", { exact: true })).toBeVisible();
  await expect(page.getByText(/пункт чек-листа/).first()).toBeVisible();
  expect(alertFired).toBe(false);
  const scriptElements = await page.locator("script").evaluateAll((nodes) =>
    nodes.filter((node) => node.textContent?.includes("alert(1)")).length,
  );
  expect(scriptElements).toBe(0);
  await page.getByRole("button", { name: "Сохранить задачу", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(alertFired).toBe(false);
});
