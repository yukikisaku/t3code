import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

interface ForkRewriteStoreState {
  readonly rewritingByThread: ReadonlyMap<string, MessageId>;
  readonly setRewritingMessage: (routeThreadKey: string, messageId: MessageId) => void;
  readonly clearRewritingMessage: (routeThreadKey: string) => void;
}

export const useForkRewriteStore = create<ForkRewriteStoreState>((set) => ({
  rewritingByThread: new Map(),
  setRewritingMessage: (routeThreadKey, messageId) =>
    set((state) => {
      const next = new Map(state.rewritingByThread);
      next.set(routeThreadKey, messageId);
      return { rewritingByThread: next };
    }),
  clearRewritingMessage: (routeThreadKey) =>
    set((state) => {
      if (!state.rewritingByThread.has(routeThreadKey)) return state;
      const next = new Map(state.rewritingByThread);
      next.delete(routeThreadKey);
      return { rewritingByThread: next };
    }),
}));
