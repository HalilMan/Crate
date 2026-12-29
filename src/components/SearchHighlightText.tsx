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
  className = '',
}: {
  active?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-3.5 items-end gap-[2px] ${className}`}
    >
      <span
        className={`block w-[2.5px] rounded-full bg-[var(--pd-accent)] ${
          active ? 'pd-eq-bar pd-eq-1' : 'h-[45%] opacity-75'
        }`}
      />
      <span
        className={`block w-[2.5px] rounded-full bg-[var(--pd-accent)] ${
          active ? 'pd-eq-bar pd-eq-2' : 'h-[90%] opacity-90'
        }`}
      />
      <span
        className={`block w-[2.5px] rounded-full bg-[var(--pd-accent)] ${
          active ? 'pd-eq-bar pd-eq-3' : 'h-[60%] opacity-75'
        }`}
      />
    </span>
  );
}
