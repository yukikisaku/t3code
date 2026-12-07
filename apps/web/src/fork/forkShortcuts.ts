/**
 * フォーク独自のキーボード操作。Ctrl+Tab で右パネルのタブ切り替え、Ctrl/Cmd+S でサイドチャットを
 * 開く、Ctrl/Cmd+Shift+W で表示中のサイドチャットを確認なしで削除する。上流のキーバインドに足すと
 * 変更が散らばって取り込みで衝突しやすいので、ここで window の keydown をまとめて捕まえる。
 */

type SideChatOpener = { readonly open: () => void; readonly enabled: boolean };

let sideChatOpener: SideChatOpener | null = null;
let skipSideChatDeleteConfirm = false;

/** 本体の ChatView が、サイドチャットを開く処理と使えるかどうかを登録する。 */
export function setForkSideChatOpener(opener: SideChatOpener | null): void {
  sideChatOpener = opener;
}

/** Ctrl+Shift+W から削除ボタンを押している間だけ true。確認ダイアログを飛ばすのに使う。 */
export function shouldSkipSideChatDeleteConfirm(): boolean {
  return skipSideChatDeleteConfirm;
}

const isVisible = (element: Element) => element.getClientRects().length > 0;

const focusIsInTerminal = () => {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.closest("[data-terminal-owner]") !== null;
};

function cycleRightPanelTabs(event: KeyboardEvent): void {
  const list = [...document.querySelectorAll("[data-right-panel-tab-list]")].find(isVisible);
  if (!list) return;
  const tabs = [...list.querySelectorAll<HTMLElement>("[data-active-tab]")];
  if (tabs.length < 2) return;
  const current = tabs.findIndex((tab) => tab.dataset.activeTab === "true");
  const step = event.shiftKey ? -1 : 1;
  const next = tabs[((current < 0 ? 0 : current) + step + tabs.length) % tabs.length];
  const button = next?.querySelector<HTMLElement>("[data-fork-tab-activate]");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  // クリックと同じ onActivate を通るので、ピントの移動も上流の処理に任せられる。
  button.click();
}

function openSideChat(event: KeyboardEvent): void {
  if (focusIsInTerminal()) return;
  const opener = sideChatOpener;
  if (!opener?.enabled) return;
  // 本体の入力欄が画面にあるときだけ（設定画面などでは保存などに譲る）。
  const mainComposerVisible = [
    ...document.querySelectorAll('[data-testid="composer-editor"]'),
  ].some((editor) => !editor.closest("[data-side-chat-pane]") && isVisible(editor));
  if (!mainComposerVisible) return;
  event.preventDefault();
  event.stopPropagation();
  opener.open();
}

function deleteSideChat(event: KeyboardEvent): void {
  if (focusIsInTerminal()) return;
  const pane = [...document.querySelectorAll("[data-side-chat-pane]")].find(isVisible);
  const button = pane?.querySelector<HTMLButtonElement>("[data-fork-delete-side-chat]");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  if (button.disabled) return;
  // 削除処理は最初の await より前で印を読むので、click() の直後に戻してよい。
  skipSideChatDeleteConfirm = true;
  try {
    button.click();
  } finally {
    skipSideChatDeleteConfirm = false;
  }
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.isComposing || event.defaultPrevented || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === "tab" && event.ctrlKey && !event.metaKey) {
    cycleRightPanelTabs(event);
    return;
  }
  if (event.repeat || !(event.ctrlKey || event.metaKey)) return;
  if (key === "s" && !event.shiftKey) openSideChat(event);
  else if (key === "w" && event.shiftKey) deleteSideChat(event);
}

/** アプリの起動時に1回呼ぶ。戻り値で外す。 */
export function startForkShortcuts(): () => void {
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
