import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { PencilLineIcon } from "lucide-react";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

export function AssistantRewriteButton({
  messageId,
  onOpenRewrite,
}: {
  messageId: MessageId;
  onOpenRewrite: (input: {
    readonly messageId: MessageId;
    readonly anchorElement: HTMLElement;
  }) => void;
}) {
  const gt = useGT();

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={gt`Rewrite this response`}
          onClick={(event) => {
            onOpenRewrite({ messageId, anchorElement: event.currentTarget });
          }}
        />
      }
      label={<T>Rewrite this response</T>}
    >
      <PencilLineIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}
