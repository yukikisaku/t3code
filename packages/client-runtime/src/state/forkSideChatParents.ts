/**
 * フォーク: サイドチャットの状態を親スレッドに反映する。親を複製して最新のサイドチャットを持たせ、
 * presentThreadShell が sideChatRun として出す。作業中は上流の remoteWorking に乗せる。
 * 親の latestRun と runtime は変えないので、入力欄や停止ボタンの動きは変わらない。
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

interface ForkSideChatParent extends OrchestrationV2ThreadShell {
  /** 最新のサイドチャット（実行の依頼が最も新しいもの）。 */
  readonly forkLatestSideChat?: OrchestrationV2ThreadShell | undefined;
}

const millis = (value: DateTime.Utc | null | undefined) =>
  value == null ? 0 : DateTime.toEpochMillis(value);

const requestedAtMillis = (thread: OrchestrationV2ThreadShell) =>
  millis(thread.latestRunRequestedAt ?? thread.updatedAt);

const isCountedSideChat = (thread: OrchestrationV2ThreadShell) =>
  thread.lineage.sideChat === true &&
  thread.lineage.parentThreadId !== null &&
  thread.archivedAt === null &&
  thread.latestRunId !== null;

const cache = new WeakMap<
  OrchestrationV2ThreadShell,
  { readonly sideChat: OrchestrationV2ThreadShell; readonly copy: ForkSideChatParent }
>();

/**
 * サイドチャットを持つ親を、最新のサイドチャット付きの複製に差し替える。
 * 複製は元の親とサイドチャットの組ごとに覚え、変わらない親は同じオブジェクトを返す。
 */
export function markSideChatParents(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  let latestByParent: Map<ThreadId, OrchestrationV2ThreadShell> | undefined;
  for (const thread of threads) {
    if (!isCountedSideChat(thread)) continue;
    const parentId = thread.lineage.parentThreadId!;
    latestByParent ??= new Map();
    const current = latestByParent.get(parentId);
    if (current === undefined || requestedAtMillis(thread) > requestedAtMillis(current)) {
      latestByParent.set(parentId, thread);
    }
  }
  if (latestByParent === undefined) return threads;
  return threads.map((thread) => {
    const sideChat = latestByParent.get(thread.id);
    if (sideChat === undefined) return thread;
    const cached = cache.get(thread);
    if (cached !== undefined && cached.sideChat === sideChat) return cached.copy;
    const copy: ForkSideChatParent = {
      ...thread,
      forkLatestSideChat: sideChat,
      // 開いている親の既読（threadVisits.ts は updatedAt を既読時刻として送る）がサイドチャットの
      // 完了まで進むよう、サイドチャットのほうが新しければそれにする。
      ...(millis(sideChat.updatedAt) > millis(thread.updatedAt)
        ? { updatedAt: sideChat.updatedAt }
        : {}),
    };
    cache.set(thread, { sideChat, copy });
    return copy;
  });
}

export function latestSideChatOf(
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell | undefined {
  return (thread as ForkSideChatParent).forkLatestSideChat;
}

/** 作業中のサイドチャットの親のキーを、上流の remoteWork の集合に足すための一覧。 */
export function workingSideChatParents(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  isWorking: (thread: OrchestrationV2ThreadShell) => boolean,
): Array<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }> {
  const parents: Array<{ environmentId: EnvironmentId; threadId: ThreadId }> = [];
  for (const thread of threads) {
    if (isCountedSideChat(thread) && isWorking(thread)) {
      parents.push({ environmentId, threadId: thread.lineage.parentThreadId! });
    }
  }
  return parents;
}
