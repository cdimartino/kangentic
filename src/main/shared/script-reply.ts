import { StringDecoder } from 'node:string_decoder';

// Linux's minimum MAX_ARG_STRLEN, including the terminating NUL.
export const POSIX_SCRIPT_ARGUMENT_BYTES = 128 * 1024;
// Linux limits a single environment entry to 128 KiB including its name.
export const LOCAL_SCRIPT_REPLY_BYTES = 96 * 1024;
export const SCRIPT_REPLY_VARIABLE = 'KANGENTIC_AGENT_REPLY';

function scriptReplyPrefix(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const leadingBytes = Buffer.from(text.slice(0, maxBytes + 1)).subarray(0, maxBytes);
  return new StringDecoder('utf8').write(leadingBytes);
}

export function clipScriptReply(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const markerBytes = Buffer.byteLength(`\n[truncated ${text.length} chars]`);
  const prefix = scriptReplyPrefix(text, maxBytes - markerBytes);
  return `${prefix}\n[truncated ${text.length - prefix.length} chars]`;
}

export function fitInlineReply(reply: string, render: (reply: string) => string, fits: (script: string) => boolean): string {
  const whole = render(reply);
  if (fits(whole)) return whole;

  // Search by code point so even a clipped substitution keeps valid UTF-8 and UTF-16.
  const characters = Array.from(reply);
  let low = 0;
  let high = characters.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(render(characters.slice(0, middle).join('')))) low = middle;
    else high = middle - 1;
  }
  return render(characters.slice(0, low).join(''));
}
