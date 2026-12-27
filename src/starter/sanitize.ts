/**
 * Model output is untrusted text. Before the validator sees it, every value becomes one line of plain text:
 * no HTML, Markdown, links, template syntax or control characters. The renderer also escapes and clips it.
 */

const URL_RE = /\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"')\]]*/gi;
const SCHEME_RE = /\b(?:mailto|tel|javascript|data|vbscript|file|sms|whatsapp):\S*/gi;
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/g;

export function stripMarkup(input: unknown): string {
  if (typeof input !== 'string') return '';
  let s = input.normalize('NFC');
  s = s.replace(CONTROL_RE, ' ');
  // HTML comments and tags (including ones cut off at the end), then entities.
  s = s.replace(/<!--[\s\S]*?(-->|$)/g, ' ').replace(/<\/?[a-z!][^>]*(>|$)/gi, ' ').replace(/[<>]/g, ' ');
  s = s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, ' ');
  // Markdown links and images keep their visible text only.
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(URL_RE, ' ').replace(SCHEME_RE, ' ');
  // Template syntax of the renderer and stray Markdown marks.
  s = s.replace(/[{}`|\\]/g, ' ').replace(/\*{1,3}|_{2,}|~~/g, '').replace(/(^|\s)#{1,6}\s/g, ' ').replace(/(^|\s)[-*•]\s+/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}
