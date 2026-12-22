import { describe, expect, it } from 'vitest';
import { createTerminalSanitizer } from '../src/util/exec.js';

const ESC = '\u001b';

describe('createTerminalSanitizer', () => {
  it('removes complete control sequences and keeps carriage returns for the line splitter', () => {
    expect(createTerminalSanitizer().push(`${ESC}[31mred${ESC}[0m\r\n`)).toBe('red\r\n');
  });

  it('holds a sequence split across chunks until the next chunk completes it', () => {
    const sanitizer = createTerminalSanitizer();
    expect(sanitizer.push(`a${ESC}[`)).toBe('a');
    expect(sanitizer.push('31mred')).toBe('red');
  });

  it('removes OSC sequences terminated by ST as well as by BEL', () => {
    expect(createTerminalSanitizer().push(`x${ESC}]0;title${ESC}\\y`)).toBe('xy');
  });

  it('does not hold back an escape byte that cannot start a sequence', () => {
    expect(createTerminalSanitizer().push(`${ESC}hi`)).toBe(`${ESC}hi`);
  });
});
