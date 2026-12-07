/**
 * フォーク: ファイルプレビューのスクロール位置を覚えて戻す。右パネルはタブを切り替えると表示を
 * 作り直すので、パンくずのパスと表示の種類ごとに位置を localStorage に覚える。
 * 上流のコンポーネントに手を入れると取り込みで衝突しやすいので、DOM を外から見る。
 */

const STORAGE_KEY = "t3code:file-scroll-positions";
const MAX_ENTRIES = 200;
const SCROLLER_SELECTOR =
  ".file-preview-virtualizer,[data-slot=scroll-area-viewport],.overflow-auto";
/** 戻した位置がこの時間ずれなければ、描画が落ち着いたとみなす。 */
const SETTLE_MS = 800;
/** 戻し続けるのを諦めるまでの時間。 */
const GIVE_UP_MS = 5000;

interface PendingRestore {
  readonly top: number;
  readonly start: number;
  settledAt: number;
}

let started = false;

function readSaved(): Map<string, number> {
  try {
    return new Map(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"));
  } catch {
    return new Map();
  }
}

/** スクロール要素が属するファイル表示の根元。ファイル一覧側や内側のスクロール要素なら null。 */
function previewRootOf(element: Element): Element | null {
  for (
    let current: Element | null = element;
    current?.parentElement;
    current = current.parentElement
  ) {
    if (current !== element && current.matches(SCROLLER_SELECTOR)) return null;
    const row = current.parentElement;
    const root = row.parentElement;
    if (
      root &&
      !row.hasAttribute("data-surface-subheader") &&
      root.querySelector(":scope>[data-surface-subheader]")
    ) {
      return row.firstElementChild === current ? root : null;
    }
  }
  return null;
}

function keyOf(root: Element, scroller: Element): string | null {
  const breadcrumbs = root.querySelector(":scope>[data-surface-subheader] [data-file-breadcrumbs]");
  if (!breadcrumbs) return null;
  const crumbs = [...breadcrumbs.querySelectorAll("[data-file-crumb]")].map((crumb) =>
    (crumb.textContent ?? "").trim(),
  );
  const path = crumbs.length > 0 ? crumbs.join("/") : (breadcrumbs.textContent ?? "").trim();
  const view = scroller.classList.contains("file-preview-virtualizer") ? "source" : "view";
  return `${path}|${view}`;
}

export function startFileScrollMemory(): void {
  if (started || typeof window === "undefined") return;
  started = true;

  const saved = readSaved();
  const seen = new WeakMap<Element, string>();
  const pending = new Map<Element, PendingRestore>();
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  let scanQueued = 0;

  const persist = () => {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...saved]));
      } catch {
        // 保存できなくても動作には困らない。
      }
    }, 400);
  };

  // 仮想スクロールは描画が進むと位置がずれるので、落ち着くまで毎フレーム戻し続ける。
  const step = (now: number) => {
    frame = 0;
    for (const [element, restore] of pending) {
      if (!element.isConnected || now - restore.start > GIVE_UP_MS) {
        pending.delete(element);
        continue;
      }
      if (Math.abs(element.scrollTop - restore.top) > 1) {
        element.scrollTop = restore.top;
        restore.settledAt = 0;
      } else if (!restore.settledAt) {
        restore.settledAt = now;
      } else if (now - restore.settledAt > SETTLE_MS) {
        pending.delete(element);
      }
    }
    if (pending.size > 0) loop();
  };
  const loop = () => {
    if (!frame) frame = requestAnimationFrame(step);
  };

  const adopt = (element: Element, key: string) => {
    seen.set(element, key);
    pending.delete(element);
    const top = saved.get(key);
    if (top !== undefined && top > 0) {
      pending.set(element, { top, start: performance.now(), settledAt: 0 });
      loop();
    }
  };

  const scan = () => {
    scanQueued = 0;
    for (const subheader of document.querySelectorAll("[data-surface-subheader]")) {
      const root = subheader.parentElement;
      if (!root) continue;
      for (const element of root.querySelectorAll(SCROLLER_SELECTOR)) {
        if (previewRootOf(element) !== root) continue;
        const key = keyOf(root, element);
        if (key && seen.get(element) !== key) adopt(element, key);
      }
    }
  };

  document.addEventListener(
    "scroll",
    (event) => {
      const element = event.target;
      if (!(element instanceof Element) || !element.matches(SCROLLER_SELECTOR)) return;
      const root = previewRootOf(element);
      if (!root) return;
      const key = keyOf(root, element);
      if (!key) return;
      if (seen.get(element) !== key) {
        adopt(element, key);
        return;
      }
      if (pending.has(element)) return;
      // 新しく使ったものを末尾へ回し、古いものから捨てる。
      saved.delete(key);
      saved.set(key, element.scrollTop);
      if (saved.size > MAX_ENTRIES) {
        const oldest = saved.keys().next().value;
        if (oldest !== undefined) saved.delete(oldest);
      }
      persist();
    },
    true,
  );

  // ユーザーが自分で動かしたら、戻すのをやめる。
  for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) {
    window.addEventListener(
      type,
      (event) => {
        for (const element of pending.keys()) {
          if (event.target instanceof Node && element.contains(event.target))
            pending.delete(element);
        }
      },
      { capture: true, passive: true },
    );
  }

  new MutationObserver(() => {
    if (!scanQueued) scanQueued = requestAnimationFrame(scan);
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  scan();
}
