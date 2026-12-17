import { useEffect, useRef } from 'react';
import { useTheme } from '../theme';

export function Starfield() {
  const ref = useRef<HTMLCanvasElement>(null);
  const { theme } = useTheme();
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    const isDark = theme === 'dark';
    let lastPw = 0;
    let lastPh = 0;
    const draw = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.round(width * ratio);
      const ph = Math.round(height * ratio);
      if (pw === lastPw && ph === lastPh) return;
      lastPw = pw;
      lastPh = ph;
      canvas.width = pw;
      canvas.height = ph;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      let seed = 48271;
      const random = () => ((seed = Math.imul(seed, 16807) >>> 0) % 100000) / 100000;
      for (let i = 0; i < (width * height) / 1400; i++) {
        const x = random() * width;
        const y = random() * height;
        const radius = random() > 0.97 ? 1.4 : random() * 0.65 + 0.2;
        const tint = random();
        const alphaRoll = random();
        if (isDark) {
          context.fillStyle = `rgba(${tint > 0.7 ? '150,190,235' : '230,234,241'},${0.15 + alphaRoll * 0.62})`;
        } else {
          context.fillStyle =
            tint > 0.7
              ? `rgba(29,91,255,${0.12 + alphaRoll * 0.16})`
              : `rgba(71,85,105,${0.14 + alphaRoll * 0.18})`;
        }
        context.beginPath();
        context.arc(x, y, radius, 0, Math.PI * 2);
        context.fill();
        if (radius > 1.2) {
          context.fillStyle = isDark ? 'rgba(172,205,238,.08)' : 'rgba(29,91,255,.06)';
          context.beginPath();
          context.arc(x, y, 4, 0, Math.PI * 2);
          context.fill();
        }
      }
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
    return () => observer.disconnect();
  }, [theme]);
  return <canvas ref={ref} className="starfield" aria-hidden="true" />;
}
