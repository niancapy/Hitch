import type { SVGProps } from "react";

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function svgProps({ size = 16, className, ...props }: IconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: false,
    className: className ? `hitch-icon ${className}` : "hitch-icon",
    ...props,
  };
}

/** Official Hitch geometric H mark using currentColor + brand cobalt accent. */
export function HitchLogo({ size = 28, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="-32 -32 576 576"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={className ? `hitch-logo ${className}` : "hitch-logo"}
      {...props}
    >
      <path
        fill="currentColor"
        d="M115 266V78a8 8 0 0 1 12-7l35 19q10 5 10 17v126l-48 26q-5 3-9 7ZM115 434V290q0-14 13-21l202-110v51l-158 86v109q0 12-10 17l-35 19a8 8 0 0 1-12-7ZM340 107q0-12 10-17l35-19a8 8 0 0 1 12 7v356a8 8 0 0 1-12 7l-35-19q-10-5-10-17Z"
      />
      <path fill="var(--accent, #1E4FD6)" d="M182 302l202-110q13-7 13-21v51q0 14-13 21L182 353Z" />
    </svg>
  );
}

export function IconChat(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5.5 18.5 3 21v-4.5A7.5 7.5 0 0 1 10.5 4h3A7.5 7.5 0 0 1 21 11.5v0A7.5 7.5 0 0 1 13.5 19h-8Z" />
    </svg>
  );
}

export function IconMessages(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M14 9a2 2 0 0 1-2 2H6l-3 3V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v4Z" />
      <path d="M18 9h1a2 2 0 0 1 2 2v9l-3-3h-6a2 2 0 0 1-2-2v-1" />
    </svg>
  );
}

export function IconTerminal(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="m7.5 9.5 3 2.5-3 2.5" />
      <path d="M12.5 14.5h4" />
    </svg>
  );
}

export function IconBoard(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="3.5" width="18" height="17" rx="2.5" />
      <path d="M8.5 7.5v9" />
      <path d="M12 7.5v5.5" />
      <path d="M15.5 7.5v7.5" />
    </svg>
  );
}

export function IconBots(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 4V2.5" />
      <rect x="4" y="6.5" width="16" height="12.5" rx="3" />
      <path d="M2 12.5h2" />
      <path d="M20 12.5h2" />
      <path d="M9.25 12v1.25" />
      <path d="M14.75 12v1.25" />
      <path d="M9.5 16h5" />
    </svg>
  );
}

export function IconArena(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M12 4v16" />
    </svg>
  );
}

export function IconInbox(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4.5 5h15l1.5 8.5V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4.5L4.5 5Z" />
      <path d="M3 13.5h5.5l1.5 2.5h4l1.5-2.5H21" />
    </svg>
  );
}

export function IconObservability(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M3 12h3.5l2.2-6 4.6 12 2.2-6H21" />
    </svg>
  );
}

export function IconSettings(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4 7h10" />
      <path d="M18 7h2" />
      <circle cx="16" cy="7" r="2" />
      <path d="M4 17h4" />
      <path d="M12 17h8" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

export function IconDiff(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14 3.5Z" />
      <path d="M14 3.5v5h5" />
      <path d="M9.5 12h5" />
      <path d="M12 9.5v5" />
      <path d="M9.5 17h5" />
    </svg>
  );
}

export function IconServer(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="6.5" rx="2" />
      <rect x="3" y="13.5" width="18" height="6.5" rx="2" />
      <path d="M7 7.25h.01" />
      <path d="M7 16.75h.01" />
      <path d="M11 7.25h6" />
      <path d="M11 16.75h6" />
    </svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </svg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

export function IconSidebarToggle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </svg>
  );
}

export function IconInspectorToggle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M15 4v16" />
    </svg>
  );
}

export function IconSun(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2" />
      <path d="M12 19.5v2" />
      <path d="m5.28 5.28 1.42 1.42" />
      <path d="m17.3 17.3 1.42 1.42" />
      <path d="M2.5 12h2" />
      <path d="M19.5 12h2" />
      <path d="m5.28 18.72 1.42-1.42" />
      <path d="m17.3 6.7 1.42-1.42" />
    </svg>
  );
}

export function IconMoon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M19.5 14.2A7.8 7.8 0 0 1 9.8 4.5a7.8 7.8 0 1 0 9.7 9.7Z" />
    </svg>
  );
}

export function IconSend(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 19V5" />
      <path d="m6.5 10.5 5.5-5.5 5.5 5.5" />
    </svg>
  );
}

export function IconStop(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconCopy(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
    </svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

export function IconRollback(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M8.5 7H4.5v4" />
      <path d="M4.5 7 9 11.5" opacity="0" />
      <path d="M5 10.5A7 7 0 1 1 7.2 17" />
    </svg>
  );
}

export function IconHandoff(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m16 4 4 4-4 4" />
      <path d="M4 8h16" />
      <path d="m8 20-4-4 4-4" />
      <path d="M20 16H4" />
    </svg>
  );
}

export function IconTrace(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4 6h8" />
      <path d="M8 12h10" />
      <path d="M12 18h8" />
      <circle cx="4" cy="12" r="1.25" />
      <circle cx="8" cy="18" r="1.25" />
    </svg>
  );
}

export function IconChevronRight(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export function IconChevronDown(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function IconArrowDown(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 5v14" />
      <path d="m6.5 13.5 5.5 5.5 5.5-5.5" />
    </svg>
  );
}

export function IconFileCode(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14 3.5Z" />
      <path d="M14 3.5v5h5" />
      <path d="m10 13-1.8 1.8L10 16.6" />
      <path d="m14 13 1.8 1.8L14 16.6" />
    </svg>
  );
}

export function IconPin(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 17v5" />
      <path d="M8.5 4.5h7l-1 5.5 2.5 2.5v1.5h-10v-1.5L9.5 10l-1-5.5Z" />
    </svg>
  );
}

export function IconTrash(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4.5 7h15" />
      <path d="M9.5 7V4.5h5V7" />
      <path d="M7 7l.8 12a1.5 1.5 0 0 0 1.5 1.5h5.4a1.5 1.5 0 0 0 1.5-1.5L17 7" />
      <path d="M10.5 11v5.5" />
      <path d="M13.5 11v5.5" />
    </svg>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L20 9.2" />
      <path d="M20 4.5v4.7h-4.7" />
    </svg>
  );
}

export function IconClose(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m6 6 12 12" />
      <path d="m18 6-12 12" />
    </svg>
  );
}

export function IconAlertTriangle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M10.3 4.4 2.8 17.5A1.8 1.8 0 0 0 4.4 20h15.2a1.8 1.8 0 0 0 1.6-2.5L13.7 4.4a1.9 1.9 0 0 0-3.4 0Z" />
      <path d="M12 9.5v4.5" />
      <path d="M12 17h.01" />
    </svg>
  );
}

export function IconCheckCircle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.75 12.25 2.25 2.25 4.5-4.75" />
    </svg>
  );
}

export function IconSparkles(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 3.5 13.8 8.8 19 10.5l-5.2 1.7L12 17.5l-1.8-5.3L5 10.5l5.2-1.7L12 3.5Z" />
      <path d="M18.5 15.5 19.3 18 21.5 18.8l-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.5Z" />
    </svg>
  );
}

export function IconCommand(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M8.5 8.5V6.5a2 2 0 1 0-2 2h2Zm0 7V17.5a2 2 0 1 1-2-2h2Zm7-7V6.5a2 2 0 1 1 2 2h-2Zm0 7V17.5a2 2 0 1 0 2-2h-2Z" />
      <rect x="8.5" y="8.5" width="7" height="7" />
    </svg>
  );
}

export function IconLayoutSingle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
    </svg>
  );
}

export function IconLayoutSplitRight(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M12 4v16" />
    </svg>
  );
}

export function IconLayoutSplitDown(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 12h18" />
    </svg>
  );
}
