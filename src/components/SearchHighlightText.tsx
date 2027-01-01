import { highlightMatchParts } from '../lib/searchRanking';

export function SearchHighlightText({
  text,
  query,
  className = '',
}: {
  text: string;
  query: string;
  className?: string;
}) {
  const parts = highlightMatchParts(text, query);
  return (
    <span className={className}>
      {parts.map((part, idx) =>
        part.matched ? (
          <strong key={idx} className="font-semibold text-[var(--pd-ink-1)]">
            {part.text}
          </strong>
        ) : (
          <span key={idx}>{part.text}</span>
        ),
      )}
    </span>
  );
}

/**
 * Subtle 3-bar animated equalizer cue for playable tracks (honors prefers-reduced-motion).
 */
export function MicroEqualizer({
  active = false,
  tone = 'accent',
  className = '',
}: {
  active?: boolean;
  tone?: 'accent' | 'inverse';
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-playing={active ? 'true' : 'false'}
      data-tone={tone}
      className={`pd-eq-bars ${className}`}
    >
      <span className="pd-eq-bar" />
      <span className="pd-eq-bar" />
      <span className="pd-eq-bar" />
    </span>
  );
}
