/** Line icons for the Performance screen (the remote loads no icon font). */

import type { ReactNode } from "react";

type IconProps = { size?: number };

const svg = (size: number, children: ReactNode, filled = false) => (
  <svg
    viewBox="0 0 24 24"
    width={size}
    height={size}
    aria-hidden="true"
    focusable="false"
    fill={filled ? "currentColor" : "none"}
    stroke={filled ? "none" : "currentColor"}
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

export const PrevIcon = ({ size = 22 }: IconProps) =>
  svg(size, <><rect x="5" y="5" width="2.2" height="14" rx="0.6" /><path d="M19 5.5v13L8.8 12z" /></>, true);
export const NextIcon = ({ size = 22 }: IconProps) =>
  svg(size, <><rect x="16.8" y="5" width="2.2" height="14" rx="0.6" /><path d="M5 5.5v13L15.2 12z" /></>, true);
export const PlayIcon = ({ size = 26 }: IconProps) => svg(size, <path d="M7 4.5v15l12.5-7.5z" />, true);
export const PauseIcon = ({ size = 26 }: IconProps) =>
  svg(size, <><rect x="6" y="4.5" width="4.2" height="15" rx="1" /><rect x="13.8" y="4.5" width="4.2" height="15" rx="1" /></>, true);
export const StopIcon = ({ size = 24 }: IconProps) => svg(size, <rect x="5.5" y="5.5" width="13" height="13" rx="1" />, true);
/** Vamp: a square loop with its arrow, as in the sample. */
export const LoopIcon = ({ size = 24 }: IconProps) =>
  svg(size, <><path d="M13 19H7.5A3.5 3.5 0 0 1 4 15.5v-8A3.5 3.5 0 0 1 7.5 4h9A3.5 3.5 0 0 1 20 7.5v6" /><path d="M17 20.5l3-3-3-3" /><path d="M20 17.5h-5.5" /></>);
/** Fade out: a falling ramp. */
export const FadeIcon = ({ size = 24 }: IconProps) => svg(size, <path d="M4.5 5v14.5h15z" />);
export const PencilIcon = ({ size = 22 }: IconProps) =>
  svg(size, <><path d="M4 20l1-4.2L16.3 4.5a2 2 0 0 1 2.8 0l.4.4a2 2 0 0 1 0 2.8L8.2 19z" /><path d="M14.5 6.3l3.2 3.2" /></>);
export const GearIcon = ({ size = 24 }: IconProps) =>
  svg(size, <><circle cx="12" cy="12" r="3.1" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>);
export const EyeIcon = ({ size = 26 }: IconProps) =>
  svg(size, <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>);
export const ZoomInIcon = ({ size = 26 }: IconProps) =>
  svg(size, <><circle cx="10.5" cy="10.5" r="7" /><path d="M21 21l-5.5-5.5M10.5 7.5v6M7.5 10.5h6" /></>);
export const ZoomOutIcon = ({ size = 26 }: IconProps) =>
  svg(size, <><circle cx="10.5" cy="10.5" r="7" /><path d="M21 21l-5.5-5.5M7.5 10.5h6" /></>);
/** «Guía»: the sparkle of the sample's first rail button. */
export const SparkleIcon = ({ size = 28 }: IconProps) =>
  svg(size, <><path d="M10 6.5l1.6 4.4 4.4 1.6-4.4 1.6L10 18.5l-1.6-4.4L4 12.5l4.4-1.6z" /><path d="M17.5 3.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor" /></>);
export const SetlistIcon = ({ size = 28 }: IconProps) =>
  svg(size, <><path d="M4 6.5h15M4 11.5h15M4 16.5h9" /><path d="M16 15v4.5l3.5-2.2z" fill="currentColor" /></>);
export const PadsIcon = ({ size = 28 }: IconProps) =>
  svg(size, <>{[4, 10, 16].flatMap((x) => [6, 13].map((y) => <rect key={`${x}-${y}`} x={x} y={y} width="4.6" height="4.6" rx="1" />))}</>);
export const CloseIcon = ({ size = 20 }: IconProps) => svg(size, <path d="M6 6l12 12M18 6L6 18" />);
