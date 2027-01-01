---
name: no-ai-slop-ui
description: Always use when building, fixing or reviewing Plyfold UI (screen prototypes, React components, CSS, copy, animation). Prevents the mass-produced look AI tends to generate (gradient washes, emoji icons, pointless cards, fake numbers, everything centered, excessive rounding and shadows) and keeps the work aligned with the shadcn/ui tokens and Plyfold's motion rules. Before showing any UI code or visuals, self-check against the checklist at the end.
---

# UI rules against AI slop

Plyfold is a tool for watching coding agents over long stretches. It puts "see the state at a glance" and "doesn't tire you out" ahead of looking impressive.
Do not ship anything that breaks the rules below unless you can explain why.

## 1. Color

- Use only the shadcn/ui tokens as the base. Never hard-code raw hex values, `white` or `black` (in prototypes, add the token name in a comment): the app has light and dark themes (`apps/desktop/src/themes.css`), and a fixed color breaks in some of them. The values below are the default Dark theme's

  | Token | Value | Use |
  |---|---|---|
  | background | `#0a0a0a` | Window background |
  | card / sidebar / popover | `#171717` | Surfaces |
  | muted / accent / secondary | `#262626` | Emphasized surfaces, hover |
  | border | `rgba(255,255,255,.10)` | Borders |
  | input | `rgba(255,255,255,.15)` | Input outlines |
  | foreground | `#fafafa` | Body text |
  | muted-foreground | `#a1a1a1` | Secondary text |
  | primary | `#e5e5e5` (text `#171717`) | Primary button |

- **Color must carry meaning**. Color is allowed only for "state" and "diff"
  - Working = emerald `#34d399`, waiting for permission = amber `#fbbf24`, stalled = orange `#fb923c`, error = red `#f87171`, idle / stopped = neutral
  - Added = emerald tones, removed = red tones
  - One exception, in messages: a slash command recognised in the composer is blue (`text-command`, `--command: #60a5fa`), so a line that runs a command reads differently from a message. What a message names with `@` is a tinted block with an icon, in the color of its kind (`MENTION` in `chip.ts`): violet for sessions and profiles, cyan for computers, pink for skills, the same blue for files. Nothing else uses these
- Never convey state by color alone. Always add a **per-state icon** and text
  - Working = the twelve-bar spinner (`Spinner` in `components/icons.tsx`: short bars around a circle that fade in turn), waiting for permission = shield, stalled = hourglass, error = circle with ×, idle = circle, stopped = square
- Don't invent new brand colors. At most one accent color

## 2. Banned (typical AI slop)

- Purple-to-blue gradients, gradient background washes, glowing outlines (glow), neon
- Emoji icons (✨🚀💡 etc.). Icons are lucide line icons only, 16px, stroke width 2
- Decorative cards with no purpose, cards with only a colored left edge, cards inside cards
- Making everything glass (frosted glass). Glass is only for "floating layers" (popovers, dialogs, permission requests)
- Fake numbers, invented track records, lorem ipsum. Write `—` or "Not available" for unknown values
- Centering everything. App screens are left-aligned by default
- Pill shapes from `rounded-full` everywhere. Corner radii follow the tokens (buttons 8px, cards 10px, inputs up to 12px)
- Stacked large shadows. Shadows only on dialogs and popovers
- Overuse of headings or bold, exclamation marks, hype copy like "Let's get started!"
- Overly generic copy ("Welcome to your dashboard", "Get started"). Say concretely what the user can do

## 3. Type and layout

- Fonts: Geist (body), Geist Mono (numbers, paths, commands, token counts). Leave CJK text to the system CJK font (`--font-cjk`: Hiragino for Japanese, PingFang SC for Chinese)
- Only four type sizes: 12 / 13 / 14 / 16 px. Body 13px, secondary 12px
- Numbers are tabular (`font-variant-numeric: tabular-nums` or Geist Mono). Digits must not jitter
- Spacing in multiples of 4 (4, 8, 12, 16, 24)
- **Keep information density low**. Always show only what the current decision needs; move the rest to hover, expansion or another screen (progressive disclosure).
  If you are tempted to put four or more pieces of information in one row or bar, first decide what can be hidden (users have flagged the UI as too dense)
- At most one primary button per screen

## 4. Motion

Motion is minimal. Surfaces (panes, menus, popovers, search, settings, profiles) appear and disappear without spring, morph or liquid effects.

- Don't add springs, separation or morph animations, goo filters or WebGL layers. The old liquid system (`components/liquid/`, `motion.ts`, `SplitFlap`, the Motion lab) was removed
- Hover and press feedback may use short CSS transitions on color and opacity only
- Animate only meaningful changes. Decorative looping animations are banned (except the spinner for "working")
- Respect the system "Reduce motion" setting. Use a fade of about 150ms or disable the animation
- Animate only transform and opacity. Don't animate width / height / top / left directly
- One exception to the two rules on morphing and height: the phone's message box changes between a one-line pill and the full box, and its buttons between circles and rounded squares (`useShape` in `src/remote/Composer.tsx`). Only the empty frame behind it changes its height; the text and the conversation are laid out once


## 5. Choosing components

1. If shadcn/ui (Tailwind v4, Radix flavor) has it, use that
2. For agent-specific components shadcn lacks, use **only the free (MIT) components** from AffectUI (Tool Call Card, Code Block, etc.). Pro components can't go into an OSS project, so don't use them. Build permission requests, the input box and usage displays ourselves
3. Anything still missing, build ourselves and match the shadcn tokens
4. Components from showcase collections (Pin UI, Ruixen, etc.) only when the license is clear and they can be rebuilt to fit the tokens

## 6. UI copy

The app ships Japanese, English, Simplified Chinese, Spanish, Portuguese, French, Korean and Russian UIs.

- **Never write UI strings directly in components**. Add them to the Japanese dictionary (`src/i18n/ja/<namespace>.ts`) and every other language's dictionary. Look them up with `t()`. See `docs/i18n.md` for the style guides and the argument order for `plyfold_i18n::tr!`.

All languages:

- Errors say "what happened" and "what you can do next"
- **Don't join words with separator dots** such as "·" ("claude · work" becomes the logo + "work"). When listing items, keep them as separate elements separated by spacing
- Number rows (tok/s, input and output tokens, cost, time) get an icon each, with tight spacing
- No self-evident explanations (e.g. don't write "Diffs are generated from git" on the diff screen)
- Action buttons get an icon (lucide, 14 to 16px). Show providers by logo, not text (Simple Icons, CC0; when none exists, use a generic icon rather than drawing a fake)
- **If an icon can express it, use an icon**. For key combinations use `Keys` (`components/Keys.tsx`, which draws ⌘ ⇧ ⌥ ⇥ ⏎ and arrows as icons in key-shaped frames); never write text like "⌘K" directly

English:

- Short and concrete. Sentence case everywhere, including headings and buttons ("New session", not "New Session")
- Buttons are short imperative verbs without a period ("Stop", "Merge", "Discard"). No exclamation marks, no "Please …"

Japanese (the `ja` dictionary):

- Short and concrete; the polite 「です・ます」 form only in explanatory text, never on buttons. Buttons end with a verb or a short verbal noun (「許可」「停止」「取り込む」)
- Avoid mixing in too much English and katakana. But model / effort / mode, ACP terms and commands stay as they are
- **Don't join words with 「・」 or 「 · 」**
- Prefer short, established terms over descriptive phrasing: use 「初期プロンプト」「ベース URL」「置換」「テスト」「停止」「カスタムプロバイダー」「通知」, not 「最初の指示」「接続先 URL」「置き換える」「確かめる」「止める」「独自の接続先」「知らせ」

Chinese (the `zh` dictionary):

- Simplified Chinese for mainland China (zh-CN). Short, plain terms common in software UIs; buttons are mostly 2 to 4 character verbs (「停止」「合并」「放弃」)
- Put a half-width space between Chinese and Latin letters or digits (「打开 worktree」「3 个文件」)

## 7. Accessibility

- Body text contrast at least 4.5:1 (`#a1a1a1` on `#171717` is about 6.9:1, which is fine. Never use `#737373` for text)
- Anything clickable is a `<button>` or `<a>`. Icon-only buttons get an `aria-label`
- Everything must be operable by keyboard. Never remove the focus ring

## Checklist before shipping

- [ ] Is color used only for state and diff? No gradients, glow or emoji?
- [ ] Are tokens used instead of raw color and size values?
- [ ] No fake numbers, lorem ipsum or generic hype copy?
- [ ] One primary button at most? No overuse of centering or pill shapes?
- [ ] Is the always-visible information kept minimal, with details moved to hover, expansion or another screen?
- [ ] Are numbers tabular?
- [ ] Is motion limited to short color/opacity transitions, with no springs, morphs or liquid effects? Does it respect Reduce motion?
- [ ] No Pro components?
- [ ] Are contrast and keyboard operation OK?
