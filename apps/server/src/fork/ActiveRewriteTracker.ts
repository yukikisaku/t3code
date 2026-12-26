import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class ActiveRewriteTracker extends Context.Service<
  ActiveRewriteTracker,
  {
    readonly isRewriting: (threadId: ThreadId) => boolean;
    readonly tryBegin: (threadId: ThreadId) => boolean;
    readonly end: (threadId: ThreadId) => void;
  }
>()("t3/fork/ActiveRewriteTracker") {}

export const layer = Layer.sync(ActiveRewriteTracker, () => {
  const active = new Set<ThreadId>();
  return ActiveRewriteTracker.of({
    isRewriting: (threadId) => active.has(threadId),
    tryBegin: (threadId) => {
      if (active.has(threadId)) return false;
      active.add(threadId);
      return true;
    },
    end: (threadId) => {
      active.delete(threadId);
    },
  });
});
