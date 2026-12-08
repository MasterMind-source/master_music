/**
 * Visual branding and responsive startup header for `master_music`.
 *
 * Emblem: Candidate A — a blindfolded girl in a pure white dress with midnight-indigo
 * hair and flowing white silk ribbon.
 * Rendered natively with 24-bit TrueColor Unicode half-blocks (`▀▄█`) on transparent
 * terminal background so it blends seamlessly into any dark terminal theme without
 * cell-aspect misalignment.
 */
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";

export const APP_NAME = "master_music";
export const APP_UPPER_NAME = "MASTER_MUSIC";
export const APP_SPACED_TITLE = "M A S T E R _ M U S I C";
export const APP_TAGLINE = "blindfolded to sight, attuned to sound";

/** 3-row crisp geometric block typography for `MASTER_MUSIC` (61 columns wide). */
export const APP_BANNER_LINES: readonly string[] = Object.freeze([
  "█▄ ▄█ ▄▀▀▄ ▄▀▀▀ ▀▀█▀▀ █▀▀▀ █▀▀▄      █▄ ▄█ █  █ ▄▀▀▀ ▀█▀ ▄▀▀▀",
  "█ █ █ █▀▀█ ▀▀▀▄   █   █▀▀  █▀▀▄      █ █ █ █  █ ▀▀▀▄  █  █   ",
  "▀   ▀ ▀  ▀ ▀▀▀    ▀   ▀▀▀▀ ▀  ▀ ▄▄▄▄ ▀   ▀ ▀▀▀▀ ▀▀▀  ▀▀▀ ▀▀▀▀",
]);

type Rgb = readonly [number, number, number];

const LOGO_PALETTE: Readonly<Record<string, Rgb | null>> = Object.freeze({
  ".": null,
  H: [30, 41, 59],      // midnight indigo hair base
  h: [51, 65, 85],      // mid indigo hair
  i: [71, 85, 105],     // hair highlight
  P: [248, 226, 212],   // warm porcelain skin
  K: [224, 194, 178],   // skin shadow
  W: [255, 255, 255],   // pure white dress & silk blindfold
  L: [241, 245, 249],   // bright snow white
  S: [203, 213, 225],   // silver fold shadow
  M: [148, 163, 184],   // deeper fold shadow
  R: [224, 242, 254],   // silk blindfold ice-white sheen
  G: [253, 230, 138],   // subtle champagne starlight
});

/** 20x20 crisp pixel grid -> exactly 10 terminal rows x 20 columns via half-blocks. */
export const LOGO_PIXEL_GRID: readonly string[] = Object.freeze([
  ".........hhhh.......",
  ".......hhiiiihh.....",
  "......hiHHHHHHih....",
  "......hHHHHHHHHh....",
  ".....hHHhPPhPPhHh...",
  "....hWWWRRRRRRWhh...",
  "..WWWRWWWWWWWWWhh...",
  ".W..RHhKPPPPPKhHh...",
  "....R.hHKPPPKHhHh...",
  "......hHHhKhHHHhh..G",
  ".....hHHLLWWLLHHh...",
  ".....hHPLWWWWLPHh...",
  "....hHP.SLWWLS.Ph...",
  "....hh..SLWWLS..h...",
  ".......SLWWWWLS....G",
  "......SLWWLLWWLS....",
  ".....SLWWLLLWWWLS...",
  ".....SWWLLLLLWWWS...",
  "....SMMLLMWWMLMMMS..",
  ".......KK....KK.....",
]);

export const LOGO_COLUMNS = LOGO_PIXEL_GRID[0]!.length;
export const LOGO_ROWS = LOGO_PIXEL_GRID.length / 2;

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const ITALIC = "\x1b[3m";

const fg = (rgb: Rgb): string => `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
const bg = (rgb: Rgb): string => `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;

const COLOR_TITLE_TOP: Rgb = [255, 255, 255];
const COLOR_TITLE_MID: Rgb = [226, 232, 240];
const COLOR_TITLE_BOT: Rgb = [147, 197, 253];
const COLOR_ACCENT: Rgb = [147, 197, 253];
const COLOR_TEXT: Rgb = [203, 213, 225];
const COLOR_MUTED: Rgb = [100, 116, 139];
const COLOR_RULE: Rgb = [51, 65, 85];
const COLOR_GOLD: Rgb = [253, 230, 138];

const ANSI_PATTERN = /\x1b\[[0-9;]*m/gu;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function visibleWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

function truncatePlain(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (visibleWidth(text) <= maxCols) return text;
  if (maxCols === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = charDisplayWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > maxCols - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function padPlain(text: string, cols: number): string {
  const clean = truncatePlain(text, cols);
  const diff = cols - visibleWidth(clean);
  return diff > 0 ? `${clean}${" ".repeat(diff)}` : clean;
}

function style(text: string, color: Rgb, useColor: boolean, extra = ""): string {
  if (!useColor) return text;
  return `${extra}${fg(color)}${text}${RESET}`;
}

/** Render the 20x20 pixel emblem into 10 lines of transparent 24-bit half-blocks (or monochrome fallback). */
export function renderLogoLines(useColor = true): string[] {
  const lines: string[] = [];
  for (let y = 0; y < LOGO_PIXEL_GRID.length; y += 2) {
    const topRow = LOGO_PIXEL_GRID[y]!;
    const botRow = LOGO_PIXEL_GRID[y + 1]!;
    let line = "";
    for (let x = 0; x < LOGO_COLUMNS; x++) {
      const top = LOGO_PALETTE[topRow[x]!] ?? null;
      const bot = LOGO_PALETTE[botRow[x]!] ?? null;
      if (!useColor) {
        if (top && bot) line += "█";
        else if (top) line += "▀";
        else if (bot) line += "▄";
        else line += " ";
        continue;
      }
      if (!top && !bot) {
        line += " ";
      } else if (top && !bot) {
        line += `${fg(top)}▀${RESET}`;
      } else if (!top && bot) {
        line += `${fg(bot)}▄${RESET}`;
      } else if (top![0] === bot![0] && top![1] === bot![1] && top![2] === bot![2]) {
        line += `${fg(top!)}█${RESET}`;
      } else {
        line += `${fg(top!)}${bg(bot!)}▀${RESET}`;
      }
    }
    lines.push(line);
  }
  return lines;
}

export interface MasterMusicHeaderInfo {
  readonly taskId: string;
  readonly engineKind: "lite" | "ardour";
  readonly mode: "offline" | "mcp";
  readonly toolProfile: "v2" | "compat";
  readonly audioBackend: string;
  readonly packSummary?: string;
  readonly modelLabel?: string;
  readonly versionLabel?: string;
}

function sanitizeField(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const clean = String(redactSecretsAndHostPaths(value)).replace(/[\r\n\t]+/gu, " ").trim();
  return clean || fallback;
}

/**
 * Render the responsive `MASTER_MUSIC` TUI header:
 * - Wide (>= 76 cols): 10-row blindfolded-girl pixel emblem on the left + large uppercase
 *   3-row block `MASTER_MUSIC` banner (when right panel >= 61 cols) or bold uppercase title on the right
 * - Medium (54..75 cols): Compact 5-row uppercase studio card
 * - Narrow (< 54 cols): Crisp 2-row header that never wraps or overflows
 */
export function renderMasterMusicHeader(
  info: MasterMusicHeaderInfo,
  width: number,
  options?: { readonly color?: boolean },
): string[] {
  const safeWidth = Math.max(24, Math.floor(width));
  const useColor = options?.color ?? true;
  const task = sanitizeField(info.taskId, "music-tui");
  const engine = info.engineKind === "lite" ? "music-engine (lite)" : "ardour";
  const audio = sanitizeField(info.audioBackend, "dummy");
  const pack = sanitizeField(info.packSummary, "none");
  const model = sanitizeField(info.modelLabel, "offline-preview");
  const version = sanitizeField(info.versionLabel, `v3.4 · ${info.engineKind}`);

  if (safeWidth < 54) {
    const line1 = `${style("♪", COLOR_ACCENT, useColor, BOLD)}  ${style(APP_UPPER_NAME, COLOR_TITLE_TOP, useColor, BOLD)} ${style(truncatePlain(version, Math.max(4, safeWidth - 18)), COLOR_MUTED, useColor)}`;
    const line2 = style(truncatePlain(`${task} | ${info.mode}/${info.engineKind} | /play /pack /tracks`, safeWidth), COLOR_TEXT, useColor);
    return [line1, line2];
  }

  if (safeWidth < 76) {
    const rule = style("─".repeat(Math.min(safeWidth - 2, 68)), COLOR_RULE, useColor);
    return [
      ` ${style("♪", COLOR_ACCENT, useColor, BOLD)}  ${style(APP_SPACED_TITLE, COLOR_TITLE_TOP, useColor, BOLD)}   ${style(version, COLOR_ACCENT, useColor)}`,
      ` ${style(truncatePlain(APP_TAGLINE, safeWidth - 2), COLOR_MUTED, useColor, ITALIC)}`,
      ` ${rule}`,
      ` ${style(truncatePlain(`task ${task} · ${engine} · audio ${audio} · pack ${pack}`, safeWidth - 2), COLOR_TEXT, useColor)}`,
      ` ${style(truncatePlain("/play 试听 · /pack 音源 · /tracks 分轨 · /music-help", safeWidth - 2), COLOR_MUTED, useColor)}`,
    ];
  }

  // Wide layout: 2-col left margin + 20-col emblem + 4-col gutter + right panel
  const leftMargin = "  ";
  const gutter = "    ";
  const rightWidth = Math.max(46, safeWidth - leftMargin.length - LOGO_COLUMNS - gutter.length - 1);
  const bannerWidth = visibleWidth(APP_BANNER_LINES[0]!);
  const useBigBanner = rightWidth >= bannerWidth;
  const panelWidth = Math.min(rightWidth, useBigBanner ? Math.max(bannerWidth, 64) : 56);
  const rule = style("─".repeat(panelWidth), COLOR_RULE, useColor);

  const halfCol = Math.max(18, Math.floor((panelWidth - 2) / 2));
  const fieldPair = (k1: string, v1: string, k2: string, v2: string, highlightSecond = false): string => {
    const label1 = style(padPlain(k1, 6), COLOR_MUTED, useColor);
    const val1 = style(padPlain(v1, Math.max(8, halfCol - 7)), COLOR_TEXT, useColor);
    const label2 = style(padPlain(k2, 6), COLOR_MUTED, useColor);
    const val2 = style(truncatePlain(v2, Math.max(8, rightWidth - halfCol - 9)), highlightSecond ? COLOR_ACCENT : COLOR_TEXT, useColor);
    return `${label1} ${val1}  ${label2} ${val2}`;
  };

  const hintCmd = (cmd: string, desc: string): string =>
    `${style(cmd, COLOR_ACCENT, useColor)} ${style(desc, COLOR_MUTED, useColor)}`;
  const fullHint = `${hintCmd("/play", "试听")} ${style("·", COLOR_RULE, useColor)} ${hintCmd("/pack", "音源")} ${style("·", COLOR_RULE, useColor)} ${hintCmd("/tracks", "分轨")} ${style("·", COLOR_RULE, useColor)} ${hintCmd("/music-help", "帮助")}`;
  const compactHint = `${hintCmd("/play", "试听")} ${style("·", COLOR_RULE, useColor)} ${hintCmd("/pack", "音源")} ${style("·", COLOR_RULE, useColor)} ${hintCmd("/music-help", "帮助")}`;
  const hintLine = visibleWidth(fullHint) <= rightWidth ? fullHint : visibleWidth(compactHint) <= rightWidth ? compactHint : style(truncatePlain("/play /pack /tracks /music-help", rightWidth), COLOR_ACCENT, useColor);

  let rightLines: string[];
  if (useBigBanner) {
    const tagGap = Math.max(2, panelWidth - visibleWidth(`♪  ${APP_TAGLINE}`) - visibleWidth(version));
    const taglineRow =
      `${style("♪", COLOR_GOLD, useColor)}  ${style(truncatePlain(APP_TAGLINE, Math.max(12, panelWidth - visibleWidth(version) - 5)), COLOR_MUTED, useColor, ITALIC)}` +
      `${" ".repeat(tagGap)}` +
      `${style(version, COLOR_ACCENT, useColor)}`;
    rightLines = [
      style(APP_BANNER_LINES[0]!, COLOR_TITLE_TOP, useColor, BOLD),
      style(APP_BANNER_LINES[1]!, COLOR_TITLE_MID, useColor, BOLD),
      style(APP_BANNER_LINES[2]!, COLOR_TITLE_BOT, useColor, BOLD),
      taglineRow,
      rule,
      fieldPair("task", task, "engine", engine, true),
      fieldPair("audio", audio, "pack", pack),
      fieldPair("mode", `${info.mode} / ${info.toolProfile}`, "model", model),
      rule,
      hintLine,
    ];
  } else {
    const titleGap = Math.max(2, panelWidth - visibleWidth(APP_SPACED_TITLE) - visibleWidth(version));
    const titleLine =
      `${style(APP_SPACED_TITLE, COLOR_TITLE_TOP, useColor, BOLD)}` +
      `${" ".repeat(titleGap)}` +
      `${style(version, COLOR_ACCENT, useColor)}`;
    rightLines = [
      "",
      titleLine,
      `${style("♪", COLOR_GOLD, useColor)}  ${style(truncatePlain(APP_TAGLINE, rightWidth - 3), COLOR_MUTED, useColor, ITALIC)}`,
      rule,
      fieldPair("task", task, "engine", engine, true),
      fieldPair("audio", audio, "pack", pack),
      fieldPair("mode", `${info.mode} / ${info.toolProfile}`, "model", model),
      rule,
      hintLine,
      "",
    ];
  }

  const logoLines = renderLogoLines(useColor);
  return logoLines.map((logoLine, idx) => `${leftMargin}${logoLine}${gutter}${rightLines[idx] ?? ""}`);
}
