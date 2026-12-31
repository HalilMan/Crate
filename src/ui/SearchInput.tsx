import { forwardRef, type ReactNode } from 'react';
import { Icon } from './Icon';
import { Input, type InputProps } from './Input';

export interface SearchInputProps extends Omit<InputProps, 'icon' | 'trailing' | 'type'> {
  value: string;
  onValueChange: (value: string) => void;
  shortcutHint?: string;
  extraTrailing?: ReactNode;
  onClear?: () => void;
  /** Optional platform accent tint when the input holds a pasted music URL (Spotify / Apple Music / Deezer). */
  linkAccentColor?: string | null;
}

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  {
    value,
    onValueChange,
    shortcutHint,
    extraTrailing,
    onClear,
    linkAccentColor,
    placeholder = 'Search…',
    onChange,
    wrapperStyle,
    inputStyle,
    className = '',
    ...rest
  },
  ref,
) {
  const handleClear = () => {
    onValueChange('');
    onClear?.();
  };

  const isLinkStyled = Boolean(linkAccentColor && value.trim().length > 0);
  const resolvedWrapperStyle = isLinkStyled
    ? {
        backgroundColor: `color-mix(in srgb, ${linkAccentColor} 10%, var(--pd-surface-2))`,
        boxShadow:
          rest.size === 'lg'
            ? `inset 0 0 0 1px color-mix(in srgb, ${linkAccentColor} 38%, transparent)`
            : undefined,
        border:
          rest.size === 'lg'
            ? 'none'
            : `1px solid color-mix(in srgb, ${linkAccentColor} 38%, transparent)`,
        ...wrapperStyle,
      }
    : wrapperStyle;
  const resolvedInputStyle = isLinkStyled
    ? {
        color: `color-mix(in srgb, ${linkAccentColor} 78%, var(--pd-ink-1))`,
        textDecoration: 'underline',
        textDecorationColor: `color-mix(in srgb, ${linkAccentColor} 45%, transparent)`,
        textUnderlineOffset: '3px',
        ...inputStyle,
      }
    : inputStyle;

  const trailingNode = (
    <>
      {value.length > 0 ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={handleClear}
          className={`pd-press inline-flex items-center justify-center rounded-full text-[var(--pd-ink-3)] hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-ink-1)] cursor-pointer ${
            rest.size === 'lg' ? 'h-11 w-11 -mr-1.5' : 'h-6 w-6'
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
      icon={rest.leading ? undefined : 'search'}
      pill
      value={value}
      placeholder={placeholder}
      wrapperStyle={resolvedWrapperStyle}
      inputStyle={resolvedInputStyle}
      className={isLinkStyled ? `font-medium ${className}` : className}
      onChange={(e) => {
        onValueChange(e.target.value);
        onChange?.(e);
      }}
      trailing={hasTrailing ? trailingNode : undefined}
      {...rest}
    />
  );
});
