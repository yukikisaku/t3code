import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_REWRITE_MAX_INSTRUCTION_LENGTH,
  type ForkRewriteAssistantSelection,
} from "@t3tools/contracts/forkRewrite";
import { T, useGT, Var } from "gt-react";
import { useEffect, useRef, useState } from "react";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { textDirection } from "~/textDirection";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup } from "../../ui/popover";

export type AssistantRewriteRequest =
  | {
      readonly kind: "full";
      readonly messageId: MessageId;
      readonly anchorElement: HTMLElement;
    }
  | {
      readonly kind: "selection";
      readonly messageId: MessageId;
      readonly selection: ForkRewriteAssistantSelection;
      readonly sourceAnchor: AssistantCitationSourceAnchor;
    };

export function AssistantRewritePopover({
  request,
  onClose,
  onSubmit,
}: {
  request: AssistantRewriteRequest | null;
  onClose: () => void;
  onSubmit: (input: {
    readonly messageId: MessageId;
    readonly instruction: string;
    readonly selection?: ForkRewriteAssistantSelection;
  }) => void;
}) {
  const gt = useGT();
  const [instruction, setInstruction] = useState("");
  const [prevRequest, setPrevRequest] = useState<AssistantRewriteRequest | null>(request);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  if (prevRequest !== request) {
    setPrevRequest(request);
    setInstruction("");
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the textarea in the portal after the popover mounts
  useEffect(() => {
    if (request === null) return;
    const timer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [request]);

  if (request === null) return null;

  const popupAnchor =
    request.kind === "selection"
      ? {
          contextElement: request.sourceAnchor.source,
          getBoundingClientRect: () => {
            const rects = request.sourceAnchor.range.getClientRects();
            const rect =
              rects.item(rects.length - 1) ?? request.sourceAnchor.range.getBoundingClientRect();
            const bounds = request.sourceAnchor.source.getBoundingClientRect();
            const left = Math.min(Math.max(rect.left, bounds.left), bounds.right);
            const right = Math.max(Math.min(rect.right, bounds.right), left);
            return new DOMRect(left, rect.top, right - left, rect.height);
          },
        }
      : request.anchorElement;

  const tooLong = instruction.length > FORK_REWRITE_MAX_INSTRUCTION_LENGTH;
  const submit = () => {
    if (tooLong) return;
    onSubmit({
      messageId: request.messageId,
      instruction,
      ...(request.kind === "selection" ? { selection: request.selection } : {}),
    });
    onClose();
  };

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverPopup
        width="md"
        padding="compact"
        side="bottom"
        align="end"
        anchor={popupAnchor}
        initialFocus={textareaRef}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div
          data-rewrite-instruction-editor="true"
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            }
          }}
        >
          <textarea
            ref={textareaRef}
            aria-label={gt`Rewrite instruction`}
            aria-invalid={tooLong || undefined}
            placeholder={gt`Add an optional rewrite instruction...`}
            rows={2}
            dir={textDirection(instruction)}
            className="field-sizing-content block max-h-40 min-h-16 w-full resize-none bg-transparent px-1 py-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
            value={instruction}
            onChange={(event) => setInstruction(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                submit();
              }
            }}
          />
          {tooLong ? (
            <p role="status" className="pt-1 text-xs text-destructive">
              <T>
                Instructions can contain up to{" "}
                <Var>{FORK_REWRITE_MAX_INSTRUCTION_LENGTH.toLocaleString()}</Var> characters.
              </T>
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              onPointerDown={(event) => event.preventDefault()}
              onClick={onClose}
            >
              <T>Cancel</T>
            </Button>
            <Button
              variant="rewrite"
              size="xs"
              disabled={tooLong}
              onPointerDown={(event) => event.preventDefault()}
              onClick={submit}
            >
              <T>Rewrite</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
