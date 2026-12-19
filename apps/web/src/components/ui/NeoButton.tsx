import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

export type NeoButtonVariant =
  | 'coral'
  | 'lavender'
  | 'mint'
  | 'yellow'
  | 'pink'
  | 'surface'
  | 'slate';

export type NeoButtonSize = 'sm' | 'md' | 'lg';

export interface NeoButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: NeoButtonVariant;
  size?: NeoButtonSize;
  loading?: boolean;
  leftIcon?: ReactNode;
  rightIcon?: ReactNode;
  fullWidth?: boolean;
}

const VARIANT_CLASSES: Record<NeoButtonVariant, string> = {
  coral: 'bg-[#F07178] text-[#141418]',
  lavender: 'bg-[#B49BF7] text-[#141418]',
  mint: 'bg-[#5ED3C6] text-[#141418]',
  yellow: 'bg-[#F4D35E] text-[#141418]',
  pink: 'bg-[#F2B5C4] text-[#141418]',
  surface: 'bg-[#262630] text-[#F2EFE9] ring-1 ring-inset ring-white/10',
  slate: 'bg-[#15151A] text-[#F2EFE9]',
};

const SIZE_CLASSES: Record<NeoButtonSize, string> = {
  sm: 'px-3 py-1.5 text-xs gap-1.5',
  md: 'px-4 py-2.5 text-sm gap-2',
  lg: 'px-5 py-3 text-base gap-2.5',
};

export function NeoButton({
  children,
  variant = 'coral',
  size = 'md',
  loading = false,
  leftIcon,
  rightIcon,
  fullWidth = false,
  disabled,
  type = 'button',
  className = '',
  ...rest
}: NeoButtonProps) {
  const isDisabled = Boolean(disabled || loading);

  return (
    <button
      type={type}
      disabled={isDisabled}
      className={`inline-flex items-center justify-center rounded-xl border-2 border-[#0B0B0F] font-bold shadow-[3px_3px_0px_0px_#0B0B0F] transition-all enabled:hover:-translate-x-[1px] enabled:hover:-translate-y-[1px] enabled:active:translate-x-[2px] enabled:active:translate-y-[2px] enabled:active:shadow-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E] disabled:cursor-not-allowed disabled:opacity-60 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${
        fullWidth ? 'w-full' : ''
      } ${className}`.trim()}
      {...rest}
    >
      {loading ? (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin" strokeWidth={2.5} aria-hidden="true" />
      ) : leftIcon ? (
        <span className="inline-flex shrink-0 items-center" aria-hidden="true">
          {leftIcon}
        </span>
      ) : null}
      <span>{children}</span>
      {!loading && rightIcon ? (
        <span className="inline-flex shrink-0 items-center" aria-hidden="true">
          {rightIcon}
        </span>
      ) : null}
    </button>
  );
}
