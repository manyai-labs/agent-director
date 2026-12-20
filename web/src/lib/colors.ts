import type { AvatarColor } from '@shared/types';

/**
 * Bot colors. `fill` is the avatar/swatch color, `bubble` the user message bubble, `action` the
 * accent for toggles and the send button, and `hover` its hover state.
 */
export interface BotPalette { fill: string; bubble: string; action: string; hover: string }

export const BOT_COLORS: Record<AvatarColor, BotPalette> = {
  // Black follows the theme (ink on light, light ink on dark), so it uses tokens instead of hex.
  black: { fill: '#000000', bubble: 'var(--color-bubble-user)', action: 'var(--color-primary)', hover: 'var(--color-bg-primary-hover)' },
  brown: { fill: '#A06B39', bubble: '#86592E', action: '#8D5E31', hover: '#754D27' },
  red: { fill: '#FB2B3E', bubble: '#C82532', action: '#D92635', hover: '#B81F2C' },
  orange: { fill: '#FD690F', bubble: '#C24C06', action: '#C94F08', hover: '#A94105' },
  yellow: { fill: '#F59312', bubble: '#9E5A00', action: '#A66000', hover: '#874D00' },
  green: { fill: '#14C16F', bubble: '#0A7A44', action: '#0C8249', hover: '#086739' },
  cyan: { fill: '#13B7A2', bubble: '#0A7A6B', action: '#0B8070', hover: '#086659' },
  blue: { fill: '#1E86FC', bubble: '#126FD4', action: '#126FD4', hover: '#0F5EB8' },
  violet: { fill: '#8F59F9', bubble: '#7442D1', action: '#7A47D9', hover: '#6537BD' },
  magenta: { fill: '#F93498', bubble: '#C82779', action: '#CE257A', hover: '#B01E68' },
  gray: { fill: '#959595', bubble: '#636363', action: '#6B6B6B', hover: '#575757' },
};

/** Swatch order in the Create New Bot picker. */
export const COLOR_ORDER: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

export const palette = (c: AvatarColor | string | undefined): BotPalette => BOT_COLORS[(c as AvatarColor) ?? 'black'] ?? BOT_COLORS.black;

/** CSS custom properties that theme a subtree with a bot's color. */
export function botVars(c: AvatarColor | string | undefined): React.CSSProperties {
  const p = palette(c);
  return {
    ['--bot-fill' as string]: p.fill, ['--bot-bubble' as string]: p.bubble, ['--bot-action' as string]: p.action, ['--bot-action-hover' as string]: p.hover,
    ['--bot-on-action' as string]: p === BOT_COLORS.black ? 'var(--color-on-primary)' : '#FFFFFF',
    ['--bot-action-soft' as string]: `color-mix(in srgb, ${p.action} 13%, transparent)`,
    ['--bot-action-text' as string]: p === BOT_COLORS.black ? 'var(--color-text-secondary)' : p.action,
  };
}
