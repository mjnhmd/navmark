/**
 * Deep-link launchers for visitor-local AI coding tools (`claude`, `codex`, `cursor`, `windsurf`,
 * plus any custom `LaunchTarget` contributed by an external `NavMarkPlugin`).
 */
import { useCallback, useState } from 'react';
import {
  buildBuiltinDeepLink,
  itemLaunchInstruction,
  LAUNCH_TARGET_HINTS,
  LAUNCH_TARGET_LABELS,
} from '../../../src/shared/launchLinks';
import type { BuiltinLaunchTarget, LaunchTarget } from '../../../src/shared/types';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';

export interface LaunchButtonsProps {
  targets: LaunchTarget[];
  /** Explicit prompt instruction; if omitted when `itemId` is provided, a concise brief prompt is synthesized. */
  instruction?: string | null;
  itemId?: string;
  cwd?: string | null;
  subjectLabel?: string;
  compact?: boolean;
  onNotice?: (message: string) => void;
  disabled?: boolean;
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
  instruction,
  itemId,
  cwd,
  subjectLabel,
  compact = false,
  onNotice,
  disabled = false,
}: LaunchButtonsProps) {
  const { locale, pick, resolveText } = useI18n();
  const [pending, setPending] = useState<LaunchTarget | null>(null);

  const effectiveInstruction =
    instruction ??
    (itemId
      ? itemLaunchInstruction(
          {
            id: itemId,
            title: itemId,
            kind: 'bug',
            projectKey: null,
            branch: null,
          },
          locale,
        )
      : null);

  const available = [...new Set(targets)].filter((t) => Boolean(t && t.trim()));

  const labelOf = (target: LaunchTarget): string =>
    isBuiltinTarget(target) ? LAUNCH_TARGET_LABELS[target] : target;

  const hintOf = (target: LaunchTarget): string =>
    isBuiltinTarget(target)
      ? resolveText(LAUNCH_TARGET_HINTS[target])
      : pick(`Copy handoff prompt for ${target}`, `复制交接提示词到 ${target}`);

  const run = useCallback(
    async (target: LaunchTarget) => {
      if (!effectiveInstruction || pending !== null) return;
      setPending(target);
      const label = labelOf(target);
      try {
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
          const copied = await writeBrowserClipboard(effectiveInstruction);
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
          const copied = await writeBrowserClipboard(effectiveInstruction);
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
    [cwd, effectiveInstruction, onNotice, pending, pick],
  );

  if (!effectiveInstruction || available.length === 0) return null;
  const busy = pending !== null;
  const subject = subjectLabel || pick('this item', '当前内容');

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
