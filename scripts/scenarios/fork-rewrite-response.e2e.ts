/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Rewrite replaces the latest assistant response in-place for full, range, default instruction, and side chat",
  WEB,
  async ({ t3, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Rewrite test", messages: ["Start"] });

    await t3.open(thread);
    await screen.getByText("first fixture turn complete", { exact: false }).waitFor({
      timeout: 60_000,
    });

    // 1. Rewrite icon appears ONLY on the latest turn's assistant message
    const rewriteButtons = screen.getByRole("button", "Rewrite this response");
    await expect(rewriteButtons).toHaveCount(1, { timeout: 30_000 });

    // 2. Cancel closes the popover without modifying the response
    await rewriteButtons.first().tap();
    await screen.getByLabel("Rewrite instruction", { exact: true }).waitFor();
    await screen.getByRole("button", "Cancel").tap();
    await expect(screen.getByLabel("Rewrite instruction", { exact: true })).toHaveCount(0);

    // 3. Full-response Rewrite with empty instruction uses default instruction and replaces in-place
    const countBeforeFull = await browser.evaluate(
      () => document.querySelectorAll("[data-assistant-citation-source]").length,
    );
    await rewriteButtons.first().tap();
    await screen.getByLabel("Rewrite instruction", { exact: true }).waitFor();
    await screen.getByRole("button", "Rewrite").tap();

    await screen
      .getByText("[Rewritten: この回答の説明を少し増やして、分かりやすくしてください。]", {
        exact: false,
      })
      .waitFor({ timeout: 30_000 });

    const countAfterFull = await browser.evaluate(
      () => document.querySelectorAll("[data-assistant-citation-source]").length,
    );
    expect(countAfterFull, "Full rewrite must not add a new assistant message").toBe(
      countBeforeFull,
    );

    // 4. Selection (range) Rewrite shows Rewrite next to Cite and keeps text outside selection unchanged
    const selectedOk = await browser.evaluate(() => {
      const source = document.querySelector("[data-assistant-citation-source]");
      if (!source) return false;
      const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        const idx = text.indexOf("fixture turn");
        if (idx !== -1) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + "fixture turn".length);
          const rect = range.getBoundingClientRect();
          const target = node.parentElement ?? source;
          target.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              clientX: rect.left + 2,
              clientY: rect.top + rect.height / 2,
              pointerId: 1,
              pointerType: "mouse",
              isPrimary: true,
              button: 0,
            }),
          );
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          document.dispatchEvent(new Event("selectionchange"));
          window.dispatchEvent(
            new PointerEvent("pointerup", {
              bubbles: true,
              clientX: rect.right - 2,
              clientY: rect.top + rect.height / 2,
              pointerId: 1,
              pointerType: "mouse",
              isPrimary: true,
              button: 0,
            }),
          );
          window.dispatchEvent(
            new MouseEvent("mouseup", {
              bubbles: true,
              clientX: rect.right - 2,
              clientY: rect.top + rect.height / 2,
              button: 0,
            }),
          );
          return true;
        }
      }
      return false;
    });
    expect(selectedOk).toBe(true);

    const selectionRewriteBtn = screen.getByRole("button", "Rewrite selected text");
    await selectionRewriteBtn.waitFor({ timeout: 15_000 });
    await selectionRewriteBtn.tap();

    const instructionBox = screen.getByLabel("Rewrite instruction", { exact: true });
    await instructionBox.waitFor();
    await instructionBox.fill("詳しく");
    await screen.getByRole("button", "Rewrite").tap();

    await screen.getByText("[Rewritten: 詳しく] fixture turn", { exact: false }).waitFor({
      timeout: 30_000,
    });

    const countAfterRange = await browser.evaluate(
      () => document.querySelectorAll("[data-assistant-citation-source]").length,
    );
    expect(countAfterRange, "Range rewrite must not add a new assistant message").toBe(
      countBeforeFull,
    );

    // 5. Sending a second turn moves Rewrite to the new latest turn only (still count === 1)
    const composer = screen.getByRole("textbox", "Message Rewrite test");
    await composer.fill("Second turn");
    await composer.press("Enter");
    await expect(screen.getByRole("button", "Rewrite this response")).toHaveCount(1, {
      timeout: 60_000,
    });

    // 6. Side chat also supports Rewrite
    await composer.fill("/side Quick side question");
    await composer.press("Enter");

    const sideChatRewriteBtn = browser
      .locator('[data-side-chat-pane] button[aria-label="Rewrite this response"]')
      .first();
    await sideChatRewriteBtn.waitFor({ timeout: 60_000 });
    await sideChatRewriteBtn.tap();

    const sideInstruction = screen.getByLabel("Rewrite instruction", { exact: true });
    await sideInstruction.waitFor();
    await sideInstruction.fill("サイド要約");
    await screen.getByRole("button", "Rewrite").tap();

    await browser
      .locator("[data-side-chat-pane]")
      .getByText("[Rewritten: サイド要約]", { exact: false })
      .waitFor({ timeout: 30_000 });
  },
);
