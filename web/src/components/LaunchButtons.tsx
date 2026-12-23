/**
 * Deep-link and desktop launchers for visitor-local AI coding tools (`claude`, `codex`, `cursor`,
 * `windsurf`, plus any custom `LaunchTarget` contributed by an external `NavMarkPlugin`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildBuiltinDeepLink,
  itemLaunchInstruction,
  LAUNCH_TARGET_HINTS,
  LAUNCH_TARGET_LABELS,
  projectLaunchInstruction,
} from '../../../src/shared/launchLinks';
import type { BuiltinLaunchTarget, LaunchTarget } from '../../../src/shared/types';
import {
  getRegisteredPluginLaunchTarget,
  launchDesktopTargetApi,
  type PluginLaunchTargetOption,
} from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';

export interface LaunchButtonsProps {
  targets: LaunchTarget[];
  pluginTargets?: PluginLaunchTargetOption[];
  /** Explicit prompt instruction; if omitted when `itemId` or `projectKey` is provided, a concise brief prompt is synthesized. */
  instruction?: string | null;
  itemId?: string;
  projectKey?: string | null;
  cwd?: string | null;
  subjectLabel?: string;
  compact?: boolean;
  /** Render flat buttons (default) or collapse all external launchers into a single dropdown menu. */
  mode?: 'buttons' | 'menu';
  onNotice?: (message: string) => void;
  disabled?: boolean;
}

const KNOWN_TARGET_LABELS: Record<string, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  'claude-cli': 'Claude',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  vscode: 'VS Code',
  zed: 'Zed',
};

export function formatLaunchTargetLabel(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) return rawId;
  const known = KNOWN_TARGET_LABELS[trimmed.toLowerCase()];
  if (known) return known;
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (KNOWN_TARGET_LABELS[lower]) return KNOWN_TARGET_LABELS[lower]!;
      if (lower === 'cli' || lower === 'ide' || lower === 'ai') return lower.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function isBuiltinTarget(target: LaunchTarget): target is BuiltinLaunchTarget {
  return (
    target === 'claude' ||
    target === 'codex' ||
    target === 'cursor' ||
    target === 'windsurf'
  );
}

export function LaunchButtons({
  targets,
  pluginTargets,
  instruction,
  itemId,
  projectKey,
  cwd,
  subjectLabel,
  compact = false,
  mode = 'buttons',
  onNotice,
  disabled = false,
}: LaunchButtonsProps) {
  const { locale, pick, resolveText } = useI18n();
  const [pending, setPending] = useState<LaunchTarget | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (menuRef.current && ev.target instanceof Node && !menuRef.current.contains(ev.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const cleanItemId = itemId?.trim() || undefined;
  const cleanProjectKey = projectKey?.trim() || undefined;

  const effectiveInstruction =
    instruction ??
    (cleanItemId
      ? itemLaunchInstruction(
          {
            id: cleanItemId,
            title: cleanItemId,
            kind: 'bug',
            projectKey: cleanProjectKey ?? null,
            branch: null,
          },
          locale,
        )
      : cleanProjectKey
        ? projectLaunchInstruction(
            {
              projectKey: cleanProjectKey,
              label: subjectLabel || cleanProjectKey,
              cwd: cwd ?? null,
            },
            locale,
          )
        : null);

  const available = [...new Set(targets)].filter((t) => Boolean(t && t.trim()));

  const findPluginMeta = useCallback(
    (target: LaunchTarget): PluginLaunchTargetOption | undefined =>
      pluginTargets?.find((t) => t.id === target) ?? getRegisteredPluginLaunchTarget(target),
    [pluginTargets],
  );

  const labelOf = useCallback(
    (target: LaunchTarget): string => {
      const meta = findPluginMeta(target);
      if (meta?.label) {
        const resolved = resolveText(meta.label).trim();
        if (resolved) {
          return resolved === target ? formatLaunchTargetLabel(target) : resolved;
        }
      }
      if (isBuiltinTarget(target)) return LAUNCH_TARGET_LABELS[target];
      return formatLaunchTargetLabel(target);
    },
    [findPluginMeta, resolveText],
  );

  const hintOf = useCallback(
    (target: LaunchTarget): string => {
      const meta = findPluginMeta(target);
      if (meta?.hint) {
        const resolved = resolveText(meta.hint).trim();
        if (resolved && resolved !== target) return resolved;
      }
      if (isBuiltinTarget(target)) return resolveText(LAUNCH_TARGET_HINTS[target]);
      const label = labelOf(target);
      return cleanItemId || cleanProjectKey
        ? pick(
            `Open in ${label} and copy handoff prompt`,
            `调起 ${label} 并复制交接提示词`,
          )
        : pick(`Copy handoff prompt for ${label}`, `复制交接提示词到 ${label}`);
    },
    [cleanItemId, cleanProjectKey, findPluginMeta, labelOf, pick, resolveText],
  );

  const runBrowserFallback = useCallback(
    async (target: LaunchTarget, label: string, alreadyCopied?: boolean) => {
      if (!effectiveInstruction) return;
      if (target === 'claude' || target === 'codex') {
        const url = buildBuiltinDeepLink(target, {
          cwd: cwd ?? null,
          prompt: effectiveInstruction,
        });
        if (url) window.location.href = url;
        onNotice?.(
          pick(
            `Requested ${label} with prefilled prompt (review before sending).`,
            `已请求打开 ${label}；预填的指令不会自动发送，确认后再发送。`,
          ),
        );
      } else if (target === 'cursor' || target === 'windsurf') {
        const copied = alreadyCopied || (await writeBrowserClipboard(effectiveInstruction));
        const url = buildBuiltinDeepLink(target, { cwd: cwd ?? null });
        if (url) window.location.href = url;
        onNotice?.(
          copied
            ? pick(
                `Opened ${label} and copied handoff prompt to clipboard (Cmd/Ctrl+V to paste).`,
                `已打开 ${label}，交接指令已复制到剪贴板，切过去 Cmd/Ctrl+V 即可。`,
              )
            : pick(
                `Opened ${label}; copy prompt manually if clipboard access was blocked.`,
                `已打开 ${label}；浏览器未允许复制，请手动复制提示词。`,
              ),
        );
      } else {
        const copied = alreadyCopied || (await writeBrowserClipboard(effectiveInstruction));
        onNotice?.(
          copied
            ? pick(
                `Copied handoff prompt for ${label} to clipboard.`,
                `已将 ${label} 交接指令复制到剪贴板。`,
              )
            : pick(
                `Clipboard blocked when preparing prompt for ${label}.`,
                `浏览器未允许复制 ${label} 指令。`,
              ),
        );
      }
    },
    [cwd, effectiveInstruction, onNotice, pick],
  );

  const run = useCallback(
    async (target: LaunchTarget) => {
      if (!effectiveInstruction || pending !== null) return;
      setPending(target);
      const label = labelOf(target);
      try {
        if (cleanItemId || cleanProjectKey) {
          // Copy within the synchronous user gesture first so clipboard fallback always works even in Safari/WebKit.
          const browserCopied = await writeBrowserClipboard(effectiveInstruction);
          try {
            const res = await launchDesktopTargetApi(
              cleanItemId
                ? {
                    target,
                    subject: 'item',
                    itemId: cleanItemId,
                    prompt: effectiveInstruction,
                  }
                : {
                    target,
                    subject: 'project',
                    projectKey: cleanProjectKey!,
                    prompt: effectiveInstruction,
                  },
            );
            const serverMsg =
              (typeof res.message === 'string' && res.message.trim()) ||
              (typeof res.result?.message === 'string' && res.result.message.trim()) ||
              '';
            if (res.launched === false) {
              const copied =
                browserCopied ||
                res.clipboardCopied === true ||
                res.result?.clipboardCopied === true ||
                (await writeBrowserClipboard(effectiveInstruction));
              if (typeof res.deepLink === 'string' && res.deepLink) {
                window.location.href = res.deepLink;
              } else if (isBuiltinTarget(target)) {
                await runBrowserFallback(target, label, copied);
                return;
              }
              onNotice?.(
                serverMsg ||
                  (copied
                    ? pick(
                        `Copied handoff prompt for ${label} to clipboard.`,
                        `已将 ${label} 交接指令复制到剪贴板。`,
                      )
                    : pick(
                        `Clipboard blocked when preparing prompt for ${label}.`,
                        `浏览器未允许复制 ${label} 指令。`,
                      )),
              );
            } else {
              onNotice?.(
                serverMsg ||
                  (browserCopied
                    ? pick(
                        `Launched ${label} and copied handoff prompt to clipboard.`,
                        `已调起 ${label}，交接指令已复制到剪贴板。`,
                      )
                    : pick(`Launched ${label}.`, `已调起 ${label}。`)),
              );
            }
          } catch (err) {
            if (isBuiltinTarget(target)) {
              await runBrowserFallback(target, label, browserCopied);
              return;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            onNotice?.(
              browserCopied
                ? pick(
                    `Could not launch ${label} (${errMsg}); copied handoff prompt to clipboard.`,
                    `未能直接调起 ${label}（${errMsg}），已将交接指令复制到剪贴板。`,
                  )
                : pick(`Failed to launch ${label}: ${errMsg}`, `调起 ${label} 失败：${errMsg}`),
            );
          }
          return;
        }

        await runBrowserFallback(target, label);
      } catch (err) {
        onNotice?.(
          pick(
            `Failed to launch ${label}: ${err instanceof Error ? err.message : String(err)}`,
            `调起 ${label} 失败：${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      } finally {
        setPending(null);
      }
    },
    [
      cleanItemId,
      cleanProjectKey,
      effectiveInstruction,
      labelOf,
      onNotice,
      pending,
      pick,
      runBrowserFallback,
    ],
  );

  if (!effectiveInstruction || available.length === 0) return null;
  const busy = pending !== null;
  const subject = subjectLabel || pick('this item', '当前内容');

  if (mode === 'menu') {
    const activeLabel = pending ? labelOf(pending) : null;
    return (
      <div
        ref={menuRef}
        className="launch-menu"
        data-open={menuOpen ? 'true' : 'false'}
        data-pending={busy ? 'true' : 'false'}
        aria-busy={busy ? 'true' : 'false'}
      >
        <button
          type="button"
          className={`btn btn-quiet launch-menu-trigger${compact ? ' btn-compact' : ''}`}
          disabled={disabled || busy}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={pick(
            `Open ${subject} in an external desktop tool and copy handoff prompt`,
            `调起外部桌面工具打开${subject}并复制交接提示词`,
          )}
          onClick={() => setMenuOpen((prev) => !prev)}
        >
          {activeLabel
            ? pick(`Launching ${activeLabel}…`, `正在调起 ${activeLabel}…`)
            : pick('Open in ▾', '外部打开 ▾')}
        </button>
        {menuOpen ? (
          <div
            className="launch-menu-popover"
            role="menu"
            aria-label={pick('External launch targets', '外部打开工具')}
          >
            <div className="launch-menu-caption">
              {pick(
                'Copies handoff prompt and opens desktop app',
                '复制交接提示词并调起桌面应用',
              )}
            </div>
            {available.map((target) => {
              const label = labelOf(target);
              const hint = hintOf(target);
              return (
                <button
                  key={target}
                  type="button"
                  role="menuitem"
                  className="launch-menu-item"
                  disabled={disabled || busy}
                  title={hint}
                  onClick={() => {
                    setMenuOpen(false);
                    void run(target);
                  }}
                >
                  <span className="launch-menu-item-label">{label}</span>
                  <span className="launch-menu-item-hint">{hint}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="launch-buttons"
      data-pending={busy ? 'true' : 'false'}
      aria-busy={busy ? 'true' : 'false'}
    >
      {available.map((target) => {
        const label = labelOf(target);
        return (
          <button
            key={target}
            type="button"
            className={`btn btn-quiet launch-button${compact ? ' btn-compact' : ''}`}
            disabled={disabled || busy}
            aria-label={
              pending === target
                ? pick(`Launching ${label}…`, `正在调起 ${label}…`)
                : pick(`Open ${subject} in ${label}`, `用 ${label} 打开${subject}`)
            }
            title={hintOf(target)}
            onClick={() => void run(target)}
          >
            {pending === target
              ? pick('Launching…', '正在调起…')
              : pick(`Open in ${label}`, `调起 ${label}`)}
          </button>
        );
      })}
    </div>
  );
}
