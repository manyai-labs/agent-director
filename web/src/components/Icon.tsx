import type { CSSProperties } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, AudioLines, Bookmark, Check, ChevronDown, ChevronRight,
  Clock, Copy, Ellipsis, Eye, FileText, Film, Hash, LayoutGrid, Maximize2,
  MessageCircle, Mic, Minimize2, MousePointer2, PanelLeft, Pin, Plus, RotateCw, Search,
  Settings, Square, SquarePen, Star, Upload, Users, X,
  type LucideIcon,
} from 'lucide-react';

export type IconName =
  | 'alert' | 'apps' | 'arrow_down' | 'arrow_up' | 'chat_filled' | 'check' | 'chev_down' | 'chev_right'
  | 'clock' | 'close' | 'composer_plus' | 'copy' | 'edit' | 'expand' | 'eye' | 'file' | 'film'
  | 'mic' | 'more' | 'pin' | 'plus' | 'pointer' | 'refresh' | 'save' | 'search' | 'settings'
  | 'shrink' | 'sidebar' | 'slack' | 'star' | 'stop' | 'upload' | 'users' | 'voice_a';

/** Icon name → Lucide glyph (ISC, see THIRD_PARTY_NOTICES.md). `filled` paints the shape solid. */
const ICONS: Record<IconName, { icon: LucideIcon; filled?: boolean }> = {
  alert: { icon: AlertTriangle },
  apps: { icon: LayoutGrid },
  arrow_down: { icon: ArrowDown },
  arrow_up: { icon: ArrowUp },
  chat_filled: { icon: MessageCircle, filled: true },
  check: { icon: Check },
  chev_down: { icon: ChevronDown },
  chev_right: { icon: ChevronRight },
  clock: { icon: Clock },
  close: { icon: X },
  composer_plus: { icon: Plus },
  copy: { icon: Copy },
  edit: { icon: SquarePen },
  expand: { icon: Maximize2 },
  eye: { icon: Eye },
  file: { icon: FileText },
  film: { icon: Film },
  mic: { icon: Mic },
  more: { icon: Ellipsis },
  pin: { icon: Pin },
  plus: { icon: Plus },
  pointer: { icon: MousePointer2 },
  refresh: { icon: RotateCw },
  save: { icon: Bookmark },
  search: { icon: Search },
  settings: { icon: Settings },
  shrink: { icon: Minimize2 },
  sidebar: { icon: PanelLeft },
  slack: { icon: Hash },
  star: { icon: Star, filled: true },
  stop: { icon: Square, filled: true },
  upload: { icon: Upload },
  users: { icon: Users },
  voice_a: { icon: AudioLines },
};

interface Props { name: IconName; size?: number; opacity?: number; className?: string; style?: CSSProperties; color?: string }

/** Single-color line icon that inherits `currentColor` (or `color`). */
export function Icon({ name, size = 16, opacity, className, style, color }: Props) {
  const { icon: Glyph, filled } = ICONS[name] ?? ICONS.more;
  return (
    <Glyph
      aria-hidden
      className={className}
      size={size}
      strokeWidth={size <= 12 ? 2.25 : 2}
      fill={filled ? 'currentColor' : 'none'}
      style={{ display: 'inline-block', flexShrink: 0, opacity, color, ...style }}
    />
  );
}
