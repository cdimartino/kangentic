const MAX_FRAME_LENGTH = 4096;
const ESC = '\x1b';
const END = ESC + '\\';
const BELL = '\x07';

export interface ProgramOscFrame {
  code: string;
  body: string;
}

/** Reads bounded OSC frames, including prefixes and terminators split across PTY chunks. */
export class ProgramOscScanner {
  private carry = '';
  private readonly prefixes: string[];

  constructor(codes: readonly string[]) {
    this.prefixes = codes.map((code) => `${ESC}]${code};`);
  }

  push(data: string): ProgramOscFrame[] {
    if (!this.carry && !data.includes(ESC)) return [];
    const text = this.carry + data;
    this.carry = '';
    const frames: ProgramOscFrame[] = [];
    let start = text.indexOf(ESC);
    while (start >= 0) {
      const prefix = this.prefixes.find((candidate) => text.startsWith(candidate, start));
      if (!prefix) {
        const fragment = text.slice(start);
        if (this.prefixes.some((candidate) => candidate.startsWith(fragment))) this.carry = fragment;
        start = text.indexOf(ESC, start + 1);
        continue;
      }
      const bodyStart = start + prefix.length;
      const nextEscape = text.indexOf(ESC, bodyStart);
      const bell = text.indexOf(BELL, bodyStart);
      if (bell >= 0 && (nextEscape < 0 || bell < nextEscape)) {
        if (bell - start <= MAX_FRAME_LENGTH) frames.push({ code: prefix.slice(2, -1), body: text.slice(bodyStart, bell) });
        start = text.indexOf(ESC, bell + 1);
      } else if (nextEscape >= 0 && text.startsWith(END, nextEscape)) {
        if (nextEscape - start <= MAX_FRAME_LENGTH) frames.push({ code: prefix.slice(2, -1), body: text.slice(bodyStart, nextEscape) });
        start = text.indexOf(ESC, nextEscape + END.length);
      } else if (nextEscape < 0 || nextEscape === text.length - 1) {
        if (text.length - start <= MAX_FRAME_LENGTH) this.carry = text.slice(start);
        break;
      } else {
        start = nextEscape;
      }
    }
    return frames;
  }
}

export function programOscFields(body: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const field of body.split(':')) {
    const separator = field.indexOf('=');
    if (separator > 0) fields.set(field.slice(0, separator), field.slice(separator + 1));
  }
  return fields;
}
