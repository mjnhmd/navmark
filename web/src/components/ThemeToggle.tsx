import type { JSX } from 'react';
import { useTheme } from '../theme';

export interface ThemeToggleProps {
  compact?: boolean;
  className?: string;
}

export function ThemeToggle({ compact = false, className }: ThemeToggleProps): JSX.Element {
  const { theme, setTheme } = useTheme();

  return (
    <div
      className={`theme-toggle${compact ? ' theme-toggle-compact' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label="全局亮暗主题切换"
    >
      {!compact ? (
        <div className="theme-toggle-head">
          <span className="theme-toggle-title mono">THEME</span>
          <span className="theme-toggle-code mono">{theme === 'dark' ? 'DARK' : 'LIGHT'}</span>
        </div>
      ) : null}
      <div className="theme-toggle-track">
        <button
          type="button"
          className={`theme-toggle-btn${theme === 'light' ? ' theme-toggle-btn-active' : ''}`}
          aria-pressed={theme === 'light'}
          title="切换为亮色模式（冷银白纸 CAD）"
          onClick={() => setTheme('light')}
        >
          <svg
            className="theme-toggle-icon"
            viewBox="0 0 16 16"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="3" />
            <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
          </svg>
          <span className="theme-toggle-label">亮色</span>
        </button>
        <button
          type="button"
          className={`theme-toggle-btn${theme === 'dark' ? ' theme-toggle-btn-active' : ''}`}
          aria-pressed={theme === 'dark'}
          title="切换为暗色模式（哑光石墨 CAD）"
          onClick={() => setTheme('dark')}
        >
          <svg
            className="theme-toggle-icon"
            viewBox="0 0 16 16"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8Z" />
          </svg>
          <span className="theme-toggle-label">暗色</span>
        </button>
      </div>
    </div>
  );
}
