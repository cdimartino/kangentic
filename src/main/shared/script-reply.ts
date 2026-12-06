import { StringDecoder } from 'node:string_decoder';

// Leave room for the other fields of an SSH command request and for shell launch wrappers.
export const SCRIPT_INLINE_BYTES = 64 * 1024;
// Linux limits a single environment entry to 128 KiB including its name.
export const LOCAL_SCRIPT_REPLY_BYTES = 96 * 1024;
export const SCRIPT_REPLY_VARIABLE = 'KANGENTIC_AGENT_REPLY';

export function scriptReplyPrefix(text: string, maxBytes: number): string {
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
