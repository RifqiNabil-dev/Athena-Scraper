export interface NeoProgressProps {
  value: number;
  max?: number;
  label?: string;
  showValue?: boolean;
  variant?: 'auto' | 'coral' | 'yellow' | 'mint' | 'lavender' | 'pink';
  size?: 'sm' | 'md';
  className?: string;
}

function resolveFillClass(
  variant: NonNullable<NeoProgressProps['variant']>,
  value: number,
  max: number
): string {
  if (variant === 'coral') return 'bg-[#F07178]';
  if (variant === 'yellow') return 'bg-[#F4D35E]';
  if (variant === 'mint') return 'bg-[#5ED3C6]';
  if (variant === 'lavender') return 'bg-[#B49BF7]';
  if (variant === 'pink') return 'bg-[#F2B5C4]';

  const ratio = max > 0 ? value / max : 0;
  if (ratio >= 0.8) return 'bg-[#F07178]';
  if (ratio >= 0.5) return 'bg-[#F4D35E]';
  return 'bg-[#5ED3C6]';
}

export function NeoProgress({
  value,
  max = 5,
  label = 'Urgensi',
  showValue = true,
  variant = 'auto',
  size = 'md',
  className = '',
}: NeoProgressProps) {
  const safeMax = max > 0 ? max : 5;
  const clamped = Math.max(0, Math.min(safeMax, Number.isFinite(value) ? value : 0));
  const pct = (clamped / safeMax) * 100;
  const fillClass = resolveFillClass(variant, clamped, safeMax);
  const heightClass = size === 'sm' ? 'h-2.5' : 'h-3.5';

  return (
    <div className={`w-full ${className}`.trim()}>
      {(label || showValue) && (
        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
          {label ? <span className="font-semibold text-[#A6A4B0]">{label}</span> : <span />}
          {showValue ? (
            <span className="font-mono font-bold text-[#F2EFE9]">
              {clamped.toFixed(1)} / {safeMax.toFixed(1)}
            </span>
          ) : null}
        </div>
      )}
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={Number(clamped.toFixed(2))}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        className={`w-full overflow-hidden rounded-full border-2 border-[#0B0B0F] bg-[#15151A] ${heightClass}`}
      >
        <div
          className={`h-full transition-all duration-300 ${fillClass} ${
            pct > 0 && pct < 100 ? 'border-r-2 border-[#0B0B0F]' : ''
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
