import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface NeoTabItem<T extends string = string> {
  id: T;
  label: string;
  icon?: ReactNode;
  badge?: number | string;
}

export interface NeoTabsProps<T extends string = string> {
  tabs: ReadonlyArray<NeoTabItem<T>>;
  activeTab: T;
  onChange: (id: T) => void;
  ariaLabel?: string;
  className?: string;
}

export function NeoTabs<T extends string = string>({
  tabs,
  activeTab,
  onChange,
  ariaLabel = 'Navigasi Tab',
  className = '',
}: NeoTabsProps<T>) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = index;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    } else {
      return;
    }

    event.preventDefault();
    const targetTab = tabs[nextIndex];
    if (targetTab) {
      onChange(targetTab.id);
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex items-center gap-1.5 overflow-x-auto rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-1.5 shadow-[4px_4px_0px_0px_#0B0B0F] ${className}`.trim()}
    >
      {tabs.map((tab, index) => {
        const isActive = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            id={`neo-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={`inline-flex shrink-0 items-center gap-2 rounded-lg border-2 px-3.5 py-2 text-sm font-bold transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E] ${
              isActive
                ? 'border-[#0B0B0F] bg-[#F4D35E] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F] hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none'
                : 'border-transparent bg-transparent text-[#A6A4B0] hover:bg-[#262630] hover:text-[#F2EFE9]'
            }`}
          >
            {tab.icon ? (
              <span className="inline-flex shrink-0 items-center" aria-hidden="true">
                {tab.icon}
              </span>
            ) : null}
            <span>{tab.label}</span>
            {tab.badge !== undefined ? (
              <span
                className={`rounded-full border border-[#0B0B0F] px-2 py-0.5 font-mono text-[11px] font-bold ${
                  isActive
                    ? 'bg-[#141418] text-[#F4D35E]'
                    : 'bg-[#262630] text-[#F2EFE9]'
                }`}
              >
                {tab.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
