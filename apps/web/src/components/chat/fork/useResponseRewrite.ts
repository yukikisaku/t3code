import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ForkRewriteAssistantSelection } from "@t3tools/contracts/forkRewrite";
import { useGT, useMessages } from "gt-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../../ui/toast";
import { useForkRewriteStore } from "./rewriteStore";

export function useResponseRewrite(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly routeThreadKey: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const rewriteCommand = useAtomCommand(threadEnvironment.forkRewriteAssistantResponse, {
    reportFailure: false,
  });
  const rewritingMessageId = useForkRewriteStore(
    (state) => state.rewritingByThread.get(input.routeThreadKey) ?? null,
  );

  const submitRewrite = (request: {
    readonly messageId: MessageId;
    readonly instruction: string;
    readonly selection?: ForkRewriteAssistantSelection;
  }) => {
    const store = useForkRewriteStore.getState();
    store.setRewritingMessage(input.routeThreadKey, request.messageId);
    const trimmed = request.instruction.trim();
    void rewriteCommand({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        messageId: request.messageId,
        ...(trimmed.length > 0 ? { instruction: trimmed } : {}),
        ...(request.selection ? { selection: request.selection } : {}),
      },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          const description =
            errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not rewrite this response.`;
          toastManager.add({
            type: "error",
            title: gt`Rewrite failed`,
            description,
          });
          return;
        }
        if (result.value.mode === "fallback") {
          toastManager.add({
            type: "warning",
            title: gt`Rewrote using fallback mode`,
            description:
              result.value.fallbackReason ??
              gt`Provider-specific history replacement was unavailable, so the next turn will start a fresh session with the updated history.`,
          });
        }
      })
      .finally(() => {
        useForkRewriteStore.getState().clearRewritingMessage(input.routeThreadKey);
      });
  };

  return {
    rewritingMessageId,
    isRewriting: rewritingMessageId !== null,
    submitRewrite,
  };
}
