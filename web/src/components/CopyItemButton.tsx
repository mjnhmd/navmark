import { useCallback, useState } from 'react';
import { copyItemContext, describeError } from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';

export interface CopyItemButtonProps {
  itemId: string;
  onNotice?: (message: string) => void;
  disabled?: boolean;
}

export function CopyItemButton({ itemId, onNotice, disabled }: CopyItemButtonProps) {
  const { pick } = useI18n();
  const [busy, setBusy] = useState(false);

  const copy = useCallback(async () => {
    setBusy(true);
    try {
      const { copy: result } = await copyItemContext(itemId);
      const text = result.text ?? '';
      const copied = text.length > 0 ? await writeBrowserClipboard(text) : result.copiedByServer;
      const gapNote = result.gaps.length
        ? pick(` (Note: ${result.gaps.join('; ')})`, `（注意：${result.gaps.join('；')}）`)
        : '';
      onNotice?.(
        copied
          ? pick(
              `Copied ${itemId} context (${result.chars} chars) to clipboard${gapNote}`,
              `已把 ${itemId} 的上下文复制到剪贴板（${result.chars} 字），切到 AI 会话直接粘贴即可${gapNote}`,
            )
          : pick(
              'Browser blocked clipboard write; retry from localhost or HTTPS',
              '浏览器未允许复制，请在本机 localhost 或 HTTPS 下重试',
            ),
      );
    } catch (err) {
      onNotice?.(
        pick(
          `Copy failed: ${describeError(err).text}`,
          `复制失败：${describeError(err).text}`,
        ),
      );
    } finally {
      setBusy(false);
    }
  }, [itemId, onNotice, pick]);

  return (
    <button
      type="button"
      className="btn btn-quiet"
      onClick={() => void copy()}
      disabled={disabled || busy}
      aria-label={pick(
        'Copy full item handoff context to clipboard for AI agents',
        '把这条事项的上下文复制到剪贴板，可直接粘贴给 AI',
      )}
      title={pick(
        'Includes item fields, linked repos/branches, evidence, and NavMark write-back commands',
        '复制后直接粘到 AI 会话：含事项字段、关联项目与分支、证据与回写命令',
      )}
    >
      {busy ? pick('Copying…', '正在复制…') : pick('Copy Brief', '复制信息')}
    </button>
  );
}
