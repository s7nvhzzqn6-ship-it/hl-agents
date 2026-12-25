import type { ReactNode, SVGProps } from "react";

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...props }: IconProps & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      {children}
    </svg>
  );
}

const ICONS = {
  PlusIcon: (<path d="M12 5v14M5 12h14" />),
  ScreenshotIcon: (<><path d="M4 9V6.5A2.5 2.5 0 0 1 6.5 4H9M15 4h2.5A2.5 2.5 0 0 1 20 6.5V9M20 15v2.5a2.5 2.5 0 0 1-2.5 2.5H15M9 20H6.5A2.5 2.5 0 0 1 4 17.5V15" /><circle cx="12" cy="12" r="3" /></>),
  MonitorIcon: (<><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>),
  ArrowUpIcon: (<path d="M12 19V5M6 11l6-6 6 6" />),
  ArrowDownIcon: (<path d="M12 5v14M6 13l6 6 6-6" />),
  ArrowUpRightIcon: (<path d="M7 17 17 7M8 7h9v9" />),
  StopIcon: (<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />),
  MicIcon: (<><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6" /></>),
  SearchIcon: (<><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></>),
  MenuIcon: (<path d="M4 7h16M4 12h16M4 17h16" />),
  XIcon: (<path d="m6 6 12 12M18 6 6 18" />),
  ChevronDownIcon: (<path d="m6 9 6 6 6-6" />),
  MoreIcon: (<><circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none" /></>),
  CopyIcon: (<><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" /></>),
  CheckIcon: (<path d="m5 12 5 5L20 7" />),
  SparkleIcon: (<><path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.8L12 18l-1.8-5.4L4.5 10.8 10.2 9 12 3.5Z" /><path d="M19 16.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2Z" /></>),
  TerminalIcon: (<><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="m7 9 3 3-3 3M12.5 15H17" /></>),
  FileTextIcon: (<><path d="M6 3h8l4 4v14H6V3Z" /><path d="M14 3v4h4M9 12h6M9 16h6" /></>),
  ListChecksIcon: (<path d="m3 6 2 2 3.5-3.5M3 13l2 2 3.5-3.5M13 6.5h8M13 13.5h8M13 20h8" />),
  LockIcon: (<><rect x="4.5" y="10" width="15" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></>),
  LogOutIcon: (<path d="M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M15 8l4 4-4 4M19 12H9" />),
  TrashIcon: (<path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v5M14 11v5" />),
  MessageSquareIcon: (<path d="M4 5h16v11H9l-5 4V5Z" />),
  FolderIcon: (<path d="M3 6.5h6l2 2h10V19H3V6.5Z" />),
  SettingsIcon: (<><path d="M4 7h9M18 7h2M4 17h2M10 17h10" /><circle cx="15.5" cy="7" r="2.2" /><circle cx="7.5" cy="17" r="2.2" /></>),
  WrenchIcon: (<path d="M14.5 6.5a4 4 0 0 0-5.6 5L4 16.4V20h3.6l4.9-4.9a4 4 0 0 0 5-5.6l-2.5 2.5-2.4-.6-.6-2.4 2.5-2.5Z" />),
  FileIcon: (<><path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14 3.5Z" /><path d="M14 3.5v5h5" /></>),
  PanelLeftCloseIcon: (<><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9.5 4.5v15M14 10l2 2-2 2" /></>),
  InboxIcon: (<><path d="M4 13V7.5L7 4h10l3 3.5V13" /><path d="M4 13h4l1.5 2.5h5L16 13h4" /><path d="M4 13v5.5h16V13" /></>),
  PanelLeftOpenIcon: (<><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9.5 4.5v15M8 10l-2 2 2 2" /></>),
  KeyIcon: (<><circle cx="8" cy="8" r="3.2" /><path d="m10.4 10.4 8.1 8.1M15.5 15.5l2-2M18 18l2-2" /></>),
  EyeIcon: (<><path d="M2.8 12S6 6.5 12 6.5 21.2 12 21.2 12 18 17.5 12 17.5 2.8 12 2.8 12Z" /><circle cx="12" cy="12" r="2.6" /></>),
  EyeOffIcon: (<><path d="M4 5l16 14" /><path d="M9.9 7.1A9.4 9.4 0 0 1 12 6.5c6 0 9.2 5.5 9.2 5.5a15 15 0 0 1-2.7 3.2" /><path d="M6.4 8.6A15.4 15.4 0 0 0 2.8 12S6 17.5 12 17.5c1 0 1.9-.2 2.7-.5" /><path d="M9.9 10.4a2.6 2.6 0 0 0 3.6 3.6" /></>),
  ClockIcon: (<><circle cx="12" cy="12" r="8.4" /><path d="M12 7.5V12l3.4 2" /></>),
  PlayIcon: (<path d="M8 5.5v13l10-6.5-10-6.5Z" />),
  PencilIcon: (<><path d="m4 16.5-.6 3.1 3.1-.6L18.7 7.8a2 2 0 0 0 0-2.8l-.7-.7a2 2 0 0 0-2.8 0L3 16.1Z" /><path d="m14.6 6.2 3.2 3.2" /></>),
  DownloadIcon: (<><path d="M12 3.5v11m0 0 3.8-3.8M12 14.5 8.2 10.7" /><path d="M4.5 16v2.2A2.3 2.3 0 0 0 6.8 20.5h10.4a2.3 2.3 0 0 0 2.3-2.3V16" /></>),
  PanelRightIcon: (<><rect x="3.5" y="4.5" width="17" height="15" rx="2.2" /><path d="M14.5 4.5v15" /></>),
  FullscreenIcon: (<path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15" />),
  FullscreenExitIcon: (<path d="M9 4.5V9H4.5M19.5 9H15V4.5M15 19.5V15h4.5M4.5 15H9v4.5" />),
  BotIcon: (<><rect x="4.5" y="7.5" width="15" height="11" rx="3" /><path d="M12 4v3.5M9 12.5h.01M15 12.5h.01M9.5 15.5h5" /></>),
  LinkIcon: (<><path d="M10 14a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 0 0-5.66-5.66L11.5 6.84" /><path d="M14 10a4 4 0 0 0-5.66 0l-2.83 2.83a4 4 0 0 0 5.66 5.66l1.33-1.33" /></>),
  QrCodeIcon: (<><rect x="3" y="3" width="7" height="8" rx="1.2" /><rect x="14" y="3" width="7" height="8" rx="1.2" /><rect x="3" y="14" width="7" height="7" rx="1.2" /><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v1" /></>),
  ImageIcon: (<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m21 15-5-5L5 20" /></>),
  LayersIcon: (<><path d="m12 4 8 4-8 4-8-4 8-4Z" /><path d="m4 12 8 4 8-4M4 16l8 4 8-4" /></>),
  BookIcon: (<><path d="M5 5.5A2.5 2.5 0 0 1 7.5 3H19v15.5H7.5A2.5 2.5 0 0 0 5 21V5.5Z" /><path d="M5 18.5A2.5 2.5 0 0 1 7.5 16H19" /></>),
  RepeatIcon: (<><path d="m17 3 3 3-3 3M4 11V9a3 3 0 0 1 3-3h13" /><path d="m7 21-3-3 3-3M20 13v2a3 3 0 0 1-3 3H4" /></>),
  SlidersIcon: (<><path d="M4 7h10M18 7h2M4 17h2M10 17h10M4 12h4M12 12h8" /><circle cx="16" cy="7" r="2" /><circle cx="8" cy="17" r="2" /><circle cx="10" cy="12" r="2" /></>),
} as const;

type IconName = keyof typeof ICONS;

function icon(name: IconName) {
  return function Icon(props: IconProps) {
    return <Svg {...props}>{ICONS[name]}</Svg>;
  };
}

export const PlusIcon = icon("PlusIcon");
export const ScreenshotIcon = icon("ScreenshotIcon");
export const MonitorIcon = icon("MonitorIcon");
export const ArrowUpIcon = icon("ArrowUpIcon");
export const ArrowDownIcon = icon("ArrowDownIcon");
export const ArrowUpRightIcon = icon("ArrowUpRightIcon");
export const StopIcon = icon("StopIcon");
export const MicIcon = icon("MicIcon");
export const SearchIcon = icon("SearchIcon");
export const MenuIcon = icon("MenuIcon");
export const XIcon = icon("XIcon");
export const ChevronDownIcon = icon("ChevronDownIcon");
export const MoreIcon = icon("MoreIcon");
export const CopyIcon = icon("CopyIcon");
export const CheckIcon = icon("CheckIcon");
export const SparkleIcon = icon("SparkleIcon");
export const TerminalIcon = icon("TerminalIcon");
export const FileTextIcon = icon("FileTextIcon");
export const ListChecksIcon = icon("ListChecksIcon");
export const LockIcon = icon("LockIcon");
export const LogOutIcon = icon("LogOutIcon");
export const TrashIcon = icon("TrashIcon");
export const MessageSquareIcon = icon("MessageSquareIcon");
export const FolderIcon = icon("FolderIcon");
export const SettingsIcon = icon("SettingsIcon");
export const WrenchIcon = icon("WrenchIcon");
export const FileIcon = icon("FileIcon");
export const PanelLeftCloseIcon = icon("PanelLeftCloseIcon");
export const InboxIcon = icon("InboxIcon");
export const PanelLeftOpenIcon = icon("PanelLeftOpenIcon");
export const KeyIcon = icon("KeyIcon");
export const EyeIcon = icon("EyeIcon");
export const EyeOffIcon = icon("EyeOffIcon");
export const ClockIcon = icon("ClockIcon");
export const PlayIcon = icon("PlayIcon");
export const PencilIcon = icon("PencilIcon");
export const DownloadIcon = icon("DownloadIcon");
export const PanelRightIcon = icon("PanelRightIcon");
export const FullscreenIcon = icon("FullscreenIcon");
export const FullscreenExitIcon = icon("FullscreenExitIcon");
export const BotIcon = icon("BotIcon");
export const LinkIcon = icon("LinkIcon");
export const QrCodeIcon = icon("QrCodeIcon");
export const ImageIcon = icon("ImageIcon");
export const LayersIcon = icon("LayersIcon");
export const BookIcon = icon("BookIcon");
export const RepeatIcon = icon("RepeatIcon");
export const SlidersIcon = icon("SlidersIcon");
