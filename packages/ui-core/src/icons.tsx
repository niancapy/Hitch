import type { SVGProps } from "react";

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function svgProps({ size = 16, className, ...props }: IconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    // Keep the SVG presentation attribute compatible for consumers that read it directly.
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: false,
    className: className ? `hitch-icon ${className}` : "hitch-icon",
    ...props,
    style: { strokeWidth: props.strokeWidth ?? 1.35, ...props.style },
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
      <path fill="var(--brand-cobalt, var(--accent, #1E4FD6))" d="M182 302l202-110q13-7 13-21v51q0 14-13 21L182 353Z" />
    </svg>
  );
}

export function IconTicket(props: IconProps) {
  return <svg {...svgProps(props)}>
    <path d="M5 5h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4V7a2 2 0 0 1 2-2Z" />
    <path d="M14 5v2m0 4v2m0 4v2" />
  </svg>;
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

export function IconInbox(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4.5 5h15l1.5 8.5V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4.5L4.5 5Z" />
      <path d="M3 13.5h5.5l1.5 2.5h4l1.5-2.5H21" />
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

export function IconMinus(props: IconProps) {
  return <svg {...svgProps(props)}><path d="M5 12h14" /></svg>;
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


export function IconChevronLeft(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m15 6-6 6 6 6" />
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

export function IconArrowLeft(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M19 12H5m5.5-5.5L5 12l5.5 5.5" />
    </svg>
  );
}

export function IconArrowRight(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5 12h14m-5.5-5.5L19 12l-5.5 5.5" />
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

export function IconChevronUp(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m18 15-6-6-6 6" />
    </svg>
  );
}

export function IconArrowUp(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 19V5" />
      <path d="m6.5 10.5 5.5-5.5 5.5 5.5" />
    </svg>
  );
}

export function IconArrowUpCircle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 16V8.5" />
      <path d="m8.75 11.75 3.25-3.25 3.25 3.25" />
    </svg>
  );
}

export function IconFolderGit(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h4l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11Z" />
      <circle cx="9.5" cy="12" r="1.4" />
      <circle cx="14.5" cy="15" r="1.4" />
      <path d="M10.8 12.7 13.2 14.3" />
    </svg>
  );
}

export function IconGitBranch(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="7" cy="6" r="2" />
      <circle cx="7" cy="18" r="2" />
      <circle cx="17" cy="9" r="2" />
      <path d="M7 8v8" />
      <path d="M17 11a5 5 0 0 1-5 5H9" />
    </svg>
  );
}

export function IconLayers(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m12 4 8.5 4.5L12 13 3.5 8.5 12 4Z" />
      <path d="m3.5 12.5 8.5 4.5 8.5-4.5" />
      <path d="m3.5 16.5 8.5 4.5 8.5-4.5" />
    </svg>
  );
}

export function IconPlay(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M7.5 5.5 18 12l-10.5 6.5V5.5Z" />
    </svg>
  );
}

export function IconRocket(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5 19c1.5-1.5 2-3.5 2-5.5 0-4.2 3.8-8.5 11.5-9.5-1 7.7-5.3 11.5-9.5 11.5-2 0-4 .5-5.5 2" />
      <path d="M9.5 14.5 5 19" />
      <circle cx="14.25" cy="9.75" r="1.4" />
    </svg>
  );
}

export function IconShieldAlert(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 3.5 5 6.5v5.2c0 4.2 2.9 7.8 7 8.8 4.1-1 7-4.6 7-8.8V6.5l-7-3Z" />
      <path d="M12 8.5v4" />
      <path d="M12 15.5h.01" />
    </svg>
  );
}

export function IconShieldCheck(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 3.5 5 6.5v5.2c0 4.2 2.9 7.8 7 8.8 4.1-1 7-4.6 7-8.8V6.5l-7-3Z" />
      <path d="m9 12.2 2 2 4-4.2" />
    </svg>
  );
}

export function IconSave(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5 4h11l3 3v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z" />
      <path d="M8 4v5h7V4" />
      <path d="M8 20v-6h8v6" />
    </svg>
  );
}

export function IconUnlink(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m14.5 9.5 2-2a3.2 3.2 0 1 0-4.5-4.5l-2 2" />
      <path d="m9.5 14.5-2 2a3.2 3.2 0 1 0 4.5 4.5l2-2" />
      <path d="M8 8 5.5 5.5" />
      <path d="M16 16l2.5 2.5" />
    </svg>
  );
}

export function IconUserCheck(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="9.5" cy="8" r="3.5" />
      <path d="M3.5 19.5a6 6 0 0 1 12 0" />
      <path d="m15.5 12.5 1.8 1.8 3.7-3.8" />
    </svg>
  );
}

export function IconClock(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v4.8l3.2 1.9" />
    </svg>
  );
}

export function IconCoins(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <ellipse cx="9.5" cy="7.5" rx="5.5" ry="2.5" />
      <path d="M4 7.5v5c0 1.4 2.5 2.5 5.5 2.5s5.5-1.1 5.5-2.5v-5" />
      <path d="M15 11.5c2.8.2 5 1.2 5 2.5v3.5c0 1.4-2.5 2.5-5.5 2.5-2.5 0-4.6-.8-5.3-1.9" />
    </svg>
  );
}

export function IconCpu(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="7" y="7" width="10" height="10" rx="2" />
      <rect x="10" y="10" width="4" height="4" rx="0.6" />
      <path d="M9.5 3.5V7M14.5 3.5V7M9.5 17v3.5M14.5 17v3.5M3.5 9.5H7M3.5 14.5H7M17 9.5h3.5M17 14.5h3.5" />
    </svg>
  );
}

export function IconLink(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M10.5 13.5a3.8 3.8 0 0 0 5.4 0l2.5-2.5a3.8 3.8 0 0 0-5.4-5.4l-1.3 1.3" />
      <path d="M13.5 10.5a3.8 3.8 0 0 0-5.4 0l-2.5 2.5a3.8 3.8 0 0 0 5.4 5.4l1.3-1.3" />
    </svg>
  );
}

export function IconScanSearch(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8" />
      <path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8" />
      <path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16" />
      <path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
      <circle cx="11.5" cy="11.5" r="3.2" />
      <path d="m14 14 2.2 2.2" />
    </svg>
  );
}

export function IconExternalLink(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M14 4.5h5.5V10" />
      <path d="M19.5 4.5 11.5 12.5" />
      <path d="M17.5 13.5v4.5a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V8A1.5 1.5 0 0 1 6 6.5h4.5" />
    </svg>
  );
}

export function IconPencil(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M15.5 5.5 18.5 8.5 8.5 18.5H5.5v-3L15.5 5.5Z" />
      <path d="m13.5 7.5 3 3" />
    </svg>
  );
}

export function IconFileImage(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14 3.5Z" />
      <path d="M14 3.5v5h5" />
      <circle cx="9.5" cy="12" r="1.25" />
      <path d="m6.5 18 3.5-3.5 2.5 2.5 2-2 2.5 3" />
    </svg>
  );
}

export function IconMessagePlus(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5.5 18.5 3 21v-4.5A7.5 7.5 0 0 1 10.5 4h3A7.5 7.5 0 0 1 21 11.5v0A7.5 7.5 0 0 1 13.5 19h-8Z" />
      <path d="M12 8.5v5" />
      <path d="M9.5 11h5" />
    </svg>
  );
}

export function IconCircleDashed(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8" strokeDasharray="3.2 3.2" />
    </svg>
  );
}

export function IconCircle(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8" />
    </svg>
  );
}

export function IconCircleDot(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconEye(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  );
}

export function IconKeyboard(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3" y="6" width="18" height="12" rx="2" />
      <path d="M7 10h.01M10.5 10h.01M14 10h.01M17 10h.01M8 14h8" />
    </svg>
  );
}

export function IconListQueue(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4 6.5h12" />
      <path d="M4 12h10" />
      <path d="M4 17.5h8" />
      <path d="M17.5 14v6" />
      <path d="M14.5 17h6" />
    </svg>
  );
}

export function IconLock(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="5" y="11" width="14" height="9.5" rx="2" />
      <path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3" />
      <path d="M12 15v2" />
    </svg>
  );
}

export function IconWindowMinimize(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5 12h14" />
    </svg>
  );
}

export function IconWindowMaximize(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="5" y="5" width="14" height="14" rx="1.5" />
    </svg>
  );
}

export function IconWindowRestore(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="4.5" y="8.5" width="11" height="11" rx="1.2" />
      <path d="M8.5 8.5V6a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 19.5 6v8a1.5 1.5 0 0 1-1.5 1.5h-2.5" />
    </svg>
  );
}

export function IconHome(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M3.5 10.5 12 3.5l8.5 7" />
      <path d="M5.5 9.5V19a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9.5" />
      <path d="M9.5 20.5v-5.5h5v5.5" />
    </svg>
  );
}

export function IconFolder(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h4l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11Z" />
    </svg>
  );
}

export function IconMoreHorizontal(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="5.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconBell(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M6.5 10a5.5 5.5 0 0 1 11 0c0 4 1.5 5.5 2 6H4.5c.5-.5 2-2 2-6Z" />
      <path d="M9.5 19a2.5 2.5 0 0 0 5 0" />
    </svg>
  );
}

export function IconBellOff(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M8.5 5.5a5.5 5.5 0 0 1 9 4.5c0 2 .4 3.4.9 4.4" />
      <path d="M6.5 10c0 4-1.5 5.5-2 6h10.5" />
      <path d="M9.5 19a2.5 2.5 0 0 0 4.5 1.1" />
      <path d="m3.5 3.5 17 17" />
    </svg>
  );
}

export function IconEyeOff(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M9.8 5.2A9.7 9.7 0 0 1 12 5c6 0 9.5 7 9.5 7a16.8 16.8 0 0 1-3.1 4.1" />
      <path d="M6.3 7.3C3.9 9 2.5 12 2.5 12S6 19 12 19c1.3 0 2.6-.3 3.7-.8" />
      <path d="m3.5 3.5 17 17" />
    </svg>
  );
}

export function IconClipboard(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="8" y="3.5" width="8" height="3.5" rx="1" />
      <path d="M8 5.5H6a1.5 1.5 0 0 0-1.5 1.5v12A1.5 1.5 0 0 0 6 20.5h12a1.5 1.5 0 0 0 1.5-1.5V7A1.5 1.5 0 0 0 18 5.5h-2" />
    </svg>
  );
}

export function IconEraser(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="m14.5 5.5 5 5-8.5 8.5H6l-2.5-2.5 11-11Z" />
      <path d="M11 19h9.5" />
    </svg>
  );
}

export function IconShield(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 3.5 5 6.5v5.2c0 4.2 2.9 7.8 7 8.8 4.1-1 7-4.6 7-8.8V6.5l-7-3Z" />
    </svg>
  );
}

export function IconFolderOpen(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M3.5 7A2 2 0 0 1 5.5 5h3.8l1.8 2H18a2 2 0 0 1 2 2v1.5H6.6a1.8 1.8 0 0 0-1.7 1.2L3.5 17V7Z" />
      <path d="M5.1 19h13.1a1.8 1.8 0 0 0 1.7-1.3l1.4-5.2a1.2 1.2 0 0 0-1.15-1.5H6.6a1.8 1.8 0 0 0-1.7 1.2L3.5 17.4A1.4 1.4 0 0 0 5.1 19Z" />
    </svg>
  );
}

export function IconFolderPlus(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h4l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11Z" />
      <path d="M12 10.5v5" />
      <path d="M9.5 13h5" />
    </svg>
  );
}

export function IconUsers(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="9.25" cy="8.5" r="3" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11.5 0" />
      <circle cx="16.25" cy="9.5" r="2.25" />
      <path d="M16.5 14.2a4.4 4.4 0 0 1 4 4.8" />
    </svg>
  );
}

export function IconAdapterMark({ slot, size = 14, ...props }: IconProps & { slot: string }) {
  if (slot === "antigravity") {
    return (
      <svg {...svgProps({ size, ...props })}>
        <path d="M5.5 19 10.6 5.8a1.5 1.5 0 0 1 2.8 0L18.5 19" />
        <path d="M8.2 14.5c2.2-1.4 5.4-1.4 7.6 0" />
      </svg>
    );
  }
  if (slot === "codex") {
    return (
      <svg {...svgProps({ size, ...props })}>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 4.2a4.1 4.1 0 0 1 3.7 2.3l2.1 3.6a4.1 4.1 0 0 1-1.5 5.6l-3.6 2.1a4.1 4.1 0 0 1-5.6-1.5L5 12.7a4.1 4.1 0 0 1 1.5-5.6l3.6-2.1A4 4 0 0 1 12 4.2Z" />
        <path d="M12 4.5v4.5M18.5 8.2l-3.9 2.3M18.5 15.8l-3.9-2.3M12 19.5V15M5.5 15.8l3.9-2.3M5.5 8.2l3.9 2.3" />
      </svg>
    );
  }
  if (slot === "claude") {
    return (
      <svg {...svgProps({ size, ...props })}>
        <path d="M12 4v16" />
        <path d="M4 12h16" />
        <path d="m6.4 6.4 11.2 11.2" />
        <path d="m17.6 6.4-11.2 11.2" />
      </svg>
    );
  }
  if (slot === "builtin_pi") {
    return <HitchLogo size={size} />;
  }
  if (slot === "omp") {
    return (
      <svg {...svgProps({ size, ...props })}>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M8 9.25h8" />
        <path d="M10.25 9.25v6.25" />
        <path d="M13.75 9.25v4.85a1.4 1.4 0 0 0 1.4 1.4" />
      </svg>
    );
  }
  return (
    <svg {...svgProps({ size, ...props })}>
      <path d="M5.5 6.5h13" />
      <path d="M9 6.5V18" />
      <path d="M15 6.5v8.8a2.2 2.2 0 0 0 2.2 2.2" />
    </svg>
  );
}
