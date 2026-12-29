import { forwardRef, type ReactNode } from 'react';
import { Icon } from './Icon';
import { Input, type InputProps } from './Input';

export interface SearchInputProps extends Omit<InputProps, 'icon' | 'trailing' | 'type'> {
  value: string;
  onValueChange: (value: string) => void;
  shortcutHint?: string;
  extraTrailing?: ReactNode;
  onClear?: () => void;
}

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  {
    value,
    onValueChange,
    shortcutHint,
    extraTrailing,
    onClear,
    placeholder = 'Search…',
    onChange,
    ...rest
  },
  ref,
) {
  const handleClear = () => {
    onValueChange('');
    onClear?.();
  };

  const trailingNode = (
    <>
      {value.length > 0 ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={handleClear}
          className={`pd-press inline-flex items-center justify-center rounded-full text-[var(--pd-ink-3)] hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-ink-1)] cursor-pointer ${
            rest.size === 'lg' ? 'h-8 w-8' : 'h-6 w-6'
          }`}
        >
          <Icon name="close" size={rest.size === 'lg' ? 18 : 16} />
        </button>
      ) : shortcutHint ? (
        <kbd
          style={{
            borderRadius: '6px',
            backgroundColor: 'var(--pd-surface-3)',
            color: 'var(--pd-ink-3)',
          }}
          className="pd-micro pd-tabular px-1.5 py-0.5 leading-none"
        >
          {shortcutHint}
        </kbd>
      ) : null}
      {extraTrailing}
    </>
  );

  const hasTrailing = Boolean(value.length > 0 || shortcutHint || extraTrailing);

  return (
    <Input
      ref={ref}
      type="text"
      icon="search"
      pill
      value={value}
      placeholder={placeholder}
      onChange={(e) => {
        onValueChange(e.target.value);
        onChange?.(e);
      }}
      trailing={hasTrailing ? trailingNode : undefined}
      {...rest}
    />
  );
});
