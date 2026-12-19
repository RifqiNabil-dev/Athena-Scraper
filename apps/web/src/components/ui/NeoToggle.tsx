import { useId } from 'react';

export interface NeoToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  description?: string;
  accent?: 'mint' | 'lavender' | 'yellow' | 'coral';
  disabled?: boolean;
  id?: string;
  className?: string;
}

const ACCENT_TRACK_CLASSES: Record<NonNullable<NeoToggleProps['accent']>, string> = {
  mint: 'bg-[#5ED3C6]',
  lavender: 'bg-[#B49BF7]',
  yellow: 'bg-[#F4D35E]',
  coral: 'bg-[#F07178]',
};

export function NeoToggle({
  checked,
  onChange,
  label,
  description,
  accent = 'mint',
  disabled = false,
  id,
  className = '',
}: NeoToggleProps) {
  const autoId = useId();
  const inputId = id ?? autoId;

  return (
    <label
      htmlFor={inputId}
      className={`inline-flex items-center gap-2.5 select-none ${
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      } ${className}`.trim()}
    >
      <span className="relative inline-flex items-center">
        <input
          id={inputId}
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          className={`flex h-7 w-12 items-center rounded-full border-2 border-[#0B0B0F] p-0.5 shadow-[3px_3px_0px_0px_#0B0B0F] transition-all peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[#F4D35E] ${
            !disabled
              ? 'hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none'
              : ''
          } ${checked ? ACCENT_TRACK_CLASSES[accent] : 'bg-[#15151A]'}`}
        >
          <span
            className={`h-5 w-5 rounded-full border-2 border-[#0B0B0F] transition-transform ${
              checked
                ? 'translate-x-5 bg-[#141418]'
                : 'translate-x-0 bg-[#F2EFE9]'
            }`}
          />
        </span>
      </span>

      {(label || description) && (
        <span className="flex flex-col leading-tight">
          {label ? <span className="text-xs font-bold text-[#F2EFE9]">{label}</span> : null}
          {description ? (
            <span className="text-[11px] text-[#A6A4B0]">{description}</span>
          ) : null}
        </span>
      )}
    </label>
  );
}
