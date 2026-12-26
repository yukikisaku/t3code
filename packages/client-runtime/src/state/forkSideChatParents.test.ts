import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  latestSideChatOf,
  markSideChatParents,
  workingSideChatParents,
} from "./forkSideChatParents.ts";
import { presentThreadShell } from "./models.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("env");
const parentId = ThreadId.make("parent");
const at = (iso: string) => DateTime.makeUnsafe(iso);

const parent: OrchestrationV2ThreadShell = {
  ...v2ThreadShell,
  id: parentId,
  lineage: { rootThreadId: parentId, parentThreadId: null, relationshipToParent: null },
};

const sideChat = (
  id: string,
  requestedAt: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  lineage: {
    rootThreadId: parentId,
    parentThreadId: parentId,
    relationshipToParent: null,
    sideChat: true,
  },
  latestRunId: RunId.make(`${id}-run`),
  latestRunRequestedAt: at(requestedAt),
  updatedAt: at(requestedAt),
  ...overrides,
});

describe("markSideChatParents", () => {
  it("サイドチャットが無ければ同じ配列を返す", () => {
    const threads = [parent];
    expect(markSideChatParents(threads)).toBe(threads);
  });

  it("親に最新のサイドチャットを持たせ、updatedAt を進める", () => {
    const older = sideChat("older", "2026-06-20T01:00:00.000Z");
    const newer = sideChat("newer", "2026-06-20T02:00:00.000Z");
    const [marked] = markSideChatParents([parent, older, newer]);
    expect(latestSideChatOf(marked!)).toBe(newer);
    expect(DateTime.toEpochMillis(marked!.updatedAt)).toBeGreaterThan(
      DateTime.toEpochMillis(v2Now),
    );
    // 変わらなければ同じ複製を返す。
    expect(markSideChatParents([parent, older, newer])[0]).toBe(marked);
  });

  it("アーカイブ済みや未実行のサイドチャットは数えない", () => {
    const archived = sideChat("archived", "2026-06-20T01:00:00.000Z", { archivedAt: v2Now });
    const unrun = sideChat("unrun", "2026-06-20T01:00:00.000Z", { latestRunId: null });
    const [marked] = markSideChatParents([parent, archived, unrun]);
    expect(marked).toBe(parent);
  });

  it("親のシェルがサイドチャットの完了を Done として見る", () => {
    const done = sideChat("done", "2026-06-20T01:00:00.000Z", {
      status: "completed",
      latestRunCompletedAt: at("2026-06-20T01:05:00.000Z"),
    });
    const [marked] = markSideChatParents([parent, done]);
    const shell = presentThreadShell(environmentId, marked!);
    expect(shell.latestRun).toBeNull();
    expect(shell.sideChatRun?.completedAt).toBe("2026-06-20T01:05:00.000Z");
    expect(hasUnseenCompletion({ ...shell, lastVisitedAt: "2026-06-20T01:00:00.000Z" })).toBe(true);
    expect(hasUnseenCompletion({ ...shell, lastVisitedAt: "2026-06-20T01:10:00.000Z" })).toBe(
      false,
    );
  });
});

describe("workingSideChatParents", () => {
  it("作業中のサイドチャットの親を返す", () => {
    const running = sideChat("running", "2026-06-20T01:00:00.000Z");
    expect(workingSideChatParents(environmentId, [parent, running], () => true)).toEqual([
      { environmentId, threadId: parentId },
    ]);
    expect(workingSideChatParents(environmentId, [parent, running], () => false)).toEqual([]);
  });
});
