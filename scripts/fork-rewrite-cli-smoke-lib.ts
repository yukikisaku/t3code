/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- 週次の独立CLIスクリプトのためNode標準APIを使う */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const CLI_PROVIDERS = ["claude", "codex", "antigravity"] as const;
export type CliProvider = (typeof CLI_PROVIDERS)[number];

export type CliVersionMap = Readonly<Record<CliProvider, string | null>>;

export interface RecordedCliVersionsState {
  readonly versions: Partial<Record<CliProvider, string>>;
  readonly updatedAt: string;
}

export interface SkippedProviderResult {
  readonly provider: CliProvider;
  readonly reason: "unchanged" | "not_installed";
  readonly version: string | null;
}

export interface CheckedProviderResult {
  readonly provider: CliProvider;
  readonly previousVersion: string | null;
  readonly currentVersion: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface SmokeNotificationPayload {
  readonly ok: boolean;
  readonly title: string;
  readonly body: string;
  readonly checked: ReadonlyArray<CheckedProviderResult>;
  readonly skipped: ReadonlyArray<SkippedProviderResult>;
}

export interface RunWeeklyRewriteCliSmokeOptions {
  readonly stateFilePath: string;
  readonly providers?: ReadonlyArray<CliProvider> | undefined;
  readonly force?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly detectVersions: () => Promise<CliVersionMap>;
  readonly runProviderSmoke: (input: {
    readonly provider: CliProvider;
    readonly version: string;
  }) => Promise<{ readonly ok: boolean; readonly detail: string }>;
  readonly notify: (payload: SmokeNotificationPayload) => Promise<void>;
  readonly nowIso?: () => string;
}

export interface RunWeeklyRewriteCliSmokeResult {
  readonly ok: boolean;
  readonly checked: ReadonlyArray<CheckedProviderResult>;
  readonly skipped: ReadonlyArray<SkippedProviderResult>;
  readonly stateUpdated: boolean;
}

const PROVIDER_LABELS: Readonly<Record<CliProvider, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Gemini (Antigravity)",
};

export async function readRecordedCliVersions(
  stateFilePath: string,
): Promise<RecordedCliVersionsState> {
  try {
    const raw = await NodeFSP.readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return { versions: {}, updatedAt: "" };
    }
    const record = parsed as Record<string, unknown>;
    const rawVersions =
      typeof record.versions === "object" && record.versions !== null
        ? (record.versions as Record<string, unknown>)
        : {};
    const versions: Partial<Record<CliProvider, string>> = {};
    for (const provider of CLI_PROVIDERS) {
      const value = rawVersions[provider];
      if (typeof value === "string" && value.trim().length > 0) {
        versions[provider] = value.trim();
      }
    }
    return {
      versions,
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { versions: {}, updatedAt: "" };
    }
    throw error;
  }
}

export async function writeRecordedCliVersions(
  stateFilePath: string,
  state: RecordedCliVersionsState,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(stateFilePath), { recursive: true });
  await NodeFSP.writeFile(stateFilePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function formatSmokeNotification(input: {
  readonly checked: ReadonlyArray<CheckedProviderResult>;
  readonly skipped: ReadonlyArray<SkippedProviderResult>;
}): SmokeNotificationPayload {
  const ok = input.checked.every((entry) => entry.ok);
  const title = ok ? "T3 Code Rewrite CLI 確認: すべて成功" : "T3 Code Rewrite CLI 確認: 失敗あり";
  const lines: Array<string> = [];
  for (const entry of input.checked) {
    const label = PROVIDER_LABELS[entry.provider];
    const transition =
      entry.previousVersion === null
        ? `初回 -> ${entry.currentVersion}`
        : `${entry.previousVersion} -> ${entry.currentVersion}`;
    const status = entry.ok ? "成功" : "失敗";
    lines.push(`- ${label} (${transition}): ${status} (${entry.detail})`);
  }
  return {
    ok,
    title,
    body: lines.join("\n"),
    checked: input.checked,
    skipped: input.skipped,
  };
}

export interface ManagedAntigravityCli {
  readonly version: string;
  readonly executablePath: string;
}

/**
 * T3 Code が Antigravity インスタンスごとに作るプロファイル（GEMINI_HOME）のうち、
 * Google のサインインが保存されているものを返す。
 */
export async function resolveAntigravitySignedInProfile(t3BaseDir: string): Promise<string | null> {
  const root = NodePath.join(t3BaseDir, "userdata", "providers", "antigravity");
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(root);
  } catch {
    return null;
  }
  for (const entry of [...entries].toSorted()) {
    const profile = NodePath.join(root, entry);
    try {
      await NodeFSP.access(NodePath.join(profile, "antigravity-acp", "antigravity-oauth-token"));
      return profile;
    } catch {
      // サインインのないプロファイルは飛ばす
    }
  }
  return null;
}

export async function resolveManagedAntigravityCli(input: {
  readonly t3BaseDir: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}): Promise<ManagedAntigravityCli | null> {
  const { platform, arch } = input;
  const managedDir = NodePath.join(
    input.t3BaseDir,
    "tools",
    "antigravity-acp",
    `${platform}-${arch}`,
  );
  try {
    const activeRaw = await NodeFSP.readFile(NodePath.join(managedDir, "active.json"), "utf8");
    const active = JSON.parse(activeRaw) as { releaseId?: unknown };
    if (typeof active.releaseId !== "string" || active.releaseId.trim().length === 0) {
      return null;
    }
    const versionDir = NodePath.join(managedDir, "versions", active.releaseId.trim());
    const recordRaw = await NodeFSP.readFile(
      NodePath.join(versionDir, ".install-complete.json"),
      "utf8",
    );
    const record = JSON.parse(recordRaw) as {
      version?: unknown;
      executable?: { name?: unknown };
    };
    const version = typeof record.version === "string" ? record.version.trim() : "";
    const execName =
      typeof record.executable?.name === "string" && record.executable.name.trim().length > 0
        ? record.executable.name.trim()
        : platform === "win32"
          ? "agy.exe"
          : "antigravity";
    if (version.length === 0) {
      return null;
    }
    const executablePath = NodePath.join(versionDir, execName);
    await NodeFSP.access(executablePath);
    return { version, executablePath };
  } catch {
    return null;
  }
}

export function verifyRepeatedResponse(input: {
  readonly repeatedText: string;
  readonly originalMarker: string;
  readonly rewrittenMarker: string;
}): { readonly ok: boolean; readonly detail: string } {
  // 回答として繰り返した最初の行だけを見る。依頼文には元の合言葉が入っているので、
  // モデルが後ろに「依頼と違う」と補足しても、書き直しは効いている。
  const answerLine =
    input.repeatedText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const hasRewritten = answerLine.includes(input.rewrittenMarker);
  const hasOriginal = answerLine.includes(input.originalMarker);
  if (hasRewritten && !hasOriginal) {
    return { ok: true, detail: "書き直し後の文が返却された" };
  }
  if (!hasRewritten && hasOriginal) {
    return {
      ok: false,
      detail: `書き直し前の文がそのまま返却された（応答: ${input.repeatedText.slice(0, 120)}）`,
    };
  }
  if (hasRewritten && hasOriginal) {
    return {
      ok: false,
      detail: `書き直し前の文が残っていた（応答: ${input.repeatedText.slice(0, 120)}）`,
    };
  }
  return {
    ok: false,
    detail: `書き直し後の文が含まれなかった（応答: ${input.repeatedText.slice(0, 120)}）`,
  };
}

function formatLocalTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export async function appendForkOssLog(
  logFilePath: string,
  message: string,
  timestamp?: string,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(logFilePath), { recursive: true });
  const stamp = timestamp ?? formatLocalTimestamp(new Date());
  await NodeFSP.appendFile(logFilePath, `${stamp} ${message}\n`, "utf8");
}

export function rewriteClaudeSmokeJsonl(input: {
  readonly jsonlContent: string;
  readonly originalText: string;
  readonly rewrittenText: string;
}):
  | { readonly ok: true; readonly jsonlContent: string }
  | { readonly ok: false; readonly reason: string } {
  const hasTrailingNewline = input.jsonlContent.endsWith("\n");
  const lines = input.jsonlContent.split("\n");
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const target = input.originalText.trim();
  let matchedIndex = -1;
  let matchCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as { type?: unknown; message?: { content?: unknown } };
      if (
        parsed.type !== "assistant" ||
        typeof parsed.message !== "object" ||
        parsed.message === null
      ) {
        continue;
      }
      const content = parsed.message.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter(
                  (b): b is { type: "text"; text: string } =>
                    typeof b === "object" &&
                    b !== null &&
                    (b as { type?: unknown }).type === "text" &&
                    typeof (b as { text?: unknown }).text === "string",
                )
                .map((b) => b.text)
                .join("")
            : null;
      if (text !== null && text.trim() === target) {
        matchedIndex = i;
        matchCount += 1;
      }
    } catch {
      // JSON でない行はそのまま残す
    }
  }

  if (matchCount !== 1 || matchedIndex < 0) {
    return {
      ok: false,
      reason: `Claude JSONL 内で元の回答の一致数が1件ではありませんでした（一致数: ${matchCount}）`,
    };
  }

  const record = JSON.parse(lines[matchedIndex]!) as {
    message: { content: string | Array<Record<string, unknown>> };
  };
  if (typeof record.message.content === "string") {
    record.message.content = input.rewrittenText;
  } else if (Array.isArray(record.message.content)) {
    let replaced = false;
    record.message.content = record.message.content.flatMap((block) => {
      if (block.type === "text" && typeof block.text === "string") {
        if (!replaced) {
          replaced = true;
          return [{ ...block, text: input.rewrittenText }];
        }
        return [];
      }
      return [block];
    });
  }
  lines[matchedIndex] = JSON.stringify(record);
  return {
    ok: true,
    jsonlContent: `${lines.join("\n")}${hasTrailingNewline ? "\n" : ""}`,
  };
}

export async function runWeeklyRewriteCliSmoke(
  options: RunWeeklyRewriteCliSmokeOptions,
): Promise<RunWeeklyRewriteCliSmokeResult> {
  const targetProviders = options.providers ?? CLI_PROVIDERS;
  const recorded = await readRecordedCliVersions(options.stateFilePath);
  const currentVersions = await options.detectVersions();

  const skipped: Array<SkippedProviderResult> = [];
  const toCheck: Array<{
    readonly provider: CliProvider;
    readonly previousVersion: string | null;
    readonly currentVersion: string;
  }> = [];

  for (const provider of targetProviders) {
    const current = currentVersions[provider]?.trim() || null;
    if (current === null) {
      skipped.push({ provider, reason: "not_installed", version: null });
      continue;
    }
    const previous = recorded.versions[provider] ?? null;
    if (!options.force && previous === current) {
      skipped.push({ provider, reason: "unchanged", version: current });
      continue;
    }
    toCheck.push({ provider, previousVersion: previous, currentVersion: current });
  }

  if (toCheck.length === 0) {
    return {
      ok: true,
      checked: [],
      skipped,
      stateUpdated: false,
    };
  }

  const nextVersions: Partial<Record<CliProvider, string>> = { ...recorded.versions };
  const checked: Array<CheckedProviderResult> = [];
  let stateUpdated = false;

  for (const item of toCheck) {
    if (options.dryRun) {
      checked.push({
        provider: item.provider,
        previousVersion: item.previousVersion,
        currentVersion: item.currentVersion,
        ok: true,
        detail: "dry-run（実行を省略）",
      });
      continue;
    }
    const outcome = await options.runProviderSmoke({
      provider: item.provider,
      version: item.currentVersion,
    });
    checked.push({
      provider: item.provider,
      previousVersion: item.previousVersion,
      currentVersion: item.currentVersion,
      ok: outcome.ok,
      detail: outcome.detail,
    });
    if (outcome.ok) {
      nextVersions[item.provider] = item.currentVersion;
      stateUpdated = true;
    }
  }

  if (stateUpdated && !options.dryRun) {
    const nowIso = options.nowIso ? options.nowIso() : new Date().toISOString();
    await writeRecordedCliVersions(options.stateFilePath, {
      versions: nextVersions,
      updatedAt: nowIso,
    });
  }

  const notification = formatSmokeNotification({ checked, skipped });
  await options.notify(notification);

  return {
    ok: notification.ok,
    checked,
    skipped,
    stateUpdated,
  };
}
