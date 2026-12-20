import stringWidth from 'string-width';

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Makes untrusted text (process output, GitHub titles and names) safe to place in a TUI cell. */
export function cleanLine(line: string): string {
  return line.replace(ANSI, '').replace(/\t/g, '  ').replace(CONTROL, '');
}

const graphemes = new Intl.Segmenter();

/** Shortens `text` to at most `width` terminal columns without splitting a grapheme. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(text) <= width) return text;
  let result = '';
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const columns = stringWidth(segment);
    if (used + columns > width - 1) break;
    result += segment;
    used += columns;
  }
  return `${result}…`;
}

/** Truncates or right-pads `text` to exactly `width` terminal columns. */
export function pad(text: string, width: number): string {
  const fitted = truncate(text, width);
  return fitted + ' '.repeat(Math.max(0, width - stringWidth(fitted)));
}

/** First visible index of a list of `length` items showing `height` rows around `cursor`. */
export function windowStart(cursor: number, length: number, height: number): number {
  if (length <= height) return 0;
  const centered = cursor - Math.floor(height / 2);
  return Math.max(0, Math.min(centered, length - height));
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}
