import type { HTMLAttributes, KeyboardEvent, ReactNode } from 'react';

export type NeoAccent = 'coral' | 'lavender' | 'mint' | 'yellow' | 'pink' | 'none';

export interface NeoCardProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode;
  variant?: 'surface' | 'deep';
  accentTop?: NeoAccent;
  interactive?: boolean;
  as?: 'div' | 'section' | 'article';
  padding?: 'none' | 'sm' | 'md' | 'lg';
}

const ACCENT_TOP_CLASSES: Record<NeoAccent, string> = {
  none: '',
  coral: 'bg-[#F07178]',
  lavender: 'bg-[#B49BF7]',
  mint: 'bg-[#5ED3C6]',
  yellow: 'bg-[#F4D35E]',
  pink: 'bg-[#F2B5C4]',
};

const PADDING_CLASSES: Record<NonNullable<NeoCardProps['padding']>, string> = {
  none: '',
  sm: 'p-4',
  md: 'p-5',
  lg: 'p-6',
};

export function NeoCard({
  children,
  variant = 'surface',
  accentTop = 'none',
  interactive = false,
  as = 'div',
  padding = 'md',
  className = '',
  onClick,
  onKeyDown,
  ...rest
}: NeoCardProps) {
  const isClickable = interactive || Boolean(onClick);
  const surfaceClasses =
    variant === 'deep'
      ? 'bg-[#15151A] shadow-[3px_3px_0px_0px_#0B0B0F]'
      : 'bg-[#262630] ring-1 ring-inset ring-white/10 shadow-[4px_4px_0px_0px_#0B0B0F]';

  const interactiveClasses = isClickable
    ? 'cursor-pointer hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E]'
    : '';

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || !isClickable || !onClick) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onClick(event as unknown as Parameters<NonNullable<typeof onClick>>[0]);
    }
  };

  const Component = as;
  const content =
    accentTop !== 'none' ? (
      <>
        <div
          aria-hidden="true"
          className={`h-2 w-full border-b-2 border-[#0B0B0F] ${ACCENT_TOP_CLASSES[accentTop]}`}
        />
        <div className={PADDING_CLASSES[padding]}>{children}</div>
      </>
    ) : (
      children
    );

  return (
    <Component
      onClick={onClick}
      onKeyDown={isClickable ? handleKeyDown : onKeyDown}
      role={isClickable ? rest.role ?? 'button' : rest.role}
      tabIndex={isClickable ? rest.tabIndex ?? 0 : rest.tabIndex}
      className={`overflow-hidden rounded-xl border-2 border-[#0B0B0F] ${surfaceClasses} ${
        accentTop === 'none' ? PADDING_CLASSES[padding] : ''
      } ${interactiveClasses} ${className}`.trim()}
      {...rest}
    >
      {content}
    </Component>
  );
}
