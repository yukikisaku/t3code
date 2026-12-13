import { describe, expect, it, vi } from "vite-plus/test";

import { isLocalActionLink, requestLocalActionLink } from "./localActionLinks.ts";

describe("isLocalActionLink", () => {
  it("確認リンクのポートの localhost だけを対象にする", () => {
    expect(isLocalActionLink("http://localhost:47231/staging")).toBe(true);
    expect(isLocalActionLink("http://127.0.0.1:47232/ai/cant-breathe")).toBe(true);
    expect(isLocalActionLink("http://localhost:3000/")).toBe(false);
    expect(isLocalActionLink("https://localhost:47231/staging")).toBe(false);
    expect(isLocalActionLink("http://example.com:47231/")).toBe(false);
    expect(isLocalActionLink("not a url")).toBe(false);
  });
});

describe("requestLocalActionLink", () => {
  it("受け口が応答すれば true", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok"));
    await expect(
      requestLocalActionLink("http://localhost:47232/x", fetchImpl as typeof fetch),
    ).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("受け口が動いていなければ false", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      requestLocalActionLink("http://localhost:47232/x", fetchImpl as typeof fetch),
    ).resolves.toBe(false);
  });
});
