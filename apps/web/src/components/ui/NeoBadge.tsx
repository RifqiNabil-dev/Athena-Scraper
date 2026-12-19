import type { ReactNode } from 'react';

export type NeoBadgeVariant =
  | 'coral'
  | 'lavender'
  | 'mint'
  | 'yellow'
  | 'pink'
  | 'slate'
  | 'muted';

export interface NeoBadgeProps {
  children: ReactNode;
  variant?: NeoBadgeVariant;
  elevated?: boolean;
  size?: 'xs' | 'sm';
  icon?: ReactNode;
  onClick?: () => void;
  active?: boolean;
  className?: string;
  title?: string;
}

const VARIANT_CLASSES: Record<NeoBadgeVariant, string> = {
  coral: 'bg-[#F07178] text-[#141418]',
  lavender: 'bg-[#B49BF7] text-[#141418]',
  mint: 'bg-[#5ED3C6] text-[#141418]',
  yellow: 'bg-[#F4D35E] text-[#141418]',
  pink: 'bg-[#F2B5C4] text-[#141418]',
  slate: 'bg-[#15151A] text-[#F2EFE9]',
  muted: 'bg-[#15151A] text-[#A6A4B0]',
};

const SIZE_CLASSES: Record<NonNullable<NeoBadgeProps['size']>, string> = {
  xs: 'px-2.5 py-0.5 text-[11px] gap-1',
  sm: 'px-3 py-1 text-xs gap-1.5',
};

export function NeoBadge({
  children,
  variant = 'slate',
  elevated = true,
  size = 'sm',
  icon,
  onClick,
  active,
  className = '',
  title,
}: NeoBadgeProps) {
  const shadowClass = elevated ? 'shadow-[3px_3px_0px_0px_#0B0B0F]' : '';
  const baseClasses = `inline-flex items-center whitespace-nowrap rounded-full border-2 border-[#0B0B0F] font-bold ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${shadowClass}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={active}
        title={title}
        className={`${baseClasses} cursor-pointer transition-all hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E] ${className}`.trim()}
      >
        {icon ? (
          <span className="inline-flex shrink-0 items-center" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <span>{children}</span>
      </button>
    );
  }

  return (
    <span title={title} className={`${baseClasses} ${className}`.trim()}>
      {icon ? (
        <span className="inline-flex shrink-0 items-center" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span>{children}</span>
    </span>
  );
}
