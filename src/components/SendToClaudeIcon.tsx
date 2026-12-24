/** Seta apontando para um robô: "mandar para o Claude Code". */
export function SendToClaudeIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={(size * 28) / 24}
      height={size}
      viewBox="0 0 28 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.5 14h6M5 10.5 8.5 14 5 17.5" />
      <rect x="12" y="8" width="14.5" height="12" rx="3" />
      <path d="M19.25 8V4M16.7 13v2M21.8 13v2" />
      <circle cx="19.25" cy="3" r="1" fill="currentColor" />
    </svg>
  );
}
