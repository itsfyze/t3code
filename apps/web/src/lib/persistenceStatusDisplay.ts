/**
 * Display-only stripping for internal persistent-mode markers.
 *
 * The orchestration engine parses raw message content server-side; this module only
 * prevents internal markers from flashing in the user-facing conversation.
 */

const FENCE_RE = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g;
const COMPLETE_TAG_RE =
  /<persistence_status>\s*(CONTINUE|DONE|BLOCKED)\s*<\/persistence_status>[ \t]*(?::?[ \t]*[^\n\r]*)?/gi;
const LEGACY_STATUS_RE = /\[PERSISTENT_STATUS:\s*(?:COMPLETE|BLOCKED|CONTINUE)\][ \t]*[^\n\r]*/gi;

function splitByFences(text: string): Array<{ text: string; fenced: boolean }> {
  const parts: Array<{ text: string; fenced: boolean }> = [];
  let last = 0;
  for (const match of text.matchAll(FENCE_RE)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: text.slice(last, start), fenced: false });
    parts.push({ text: match[0], fenced: true });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), fenced: false });
  return parts.length > 0 ? parts : [{ text, fenced: false }];
}

function splitInlineCode(text: string): Array<{ text: string; fenced: boolean }> {
  const parts: Array<{ text: string; fenced: boolean }> = [];
  const ticks = /(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)/g;
  let last = 0;
  for (const match of text.matchAll(ticks)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: text.slice(last, start), fenced: false });
    parts.push({ text: match[0], fenced: true });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), fenced: false });
  return parts.length > 0 ? parts : [{ text, fenced: false }];
}

function stripCompleteMarkersOutsideFences(text: string): string {
  return splitByFences(text)
    .map((part) => {
      if (part.fenced) return part.text;
      return splitInlineCode(part.text)
        .map((inlinePart) =>
          inlinePart.fenced
            ? inlinePart.text
            : inlinePart.text.replace(COMPLETE_TAG_RE, "").replace(LEGACY_STATUS_RE, ""),
        )
        .join("");
    })
    .join("");
}

function trailingPartialMarkerLength(text: string): number {
  const tailWindow = text.slice(-96);
  const lower = tailWindow.toLowerCase();
  // Only consider tails that start like our known markers.
  const candidates = ["<persistence_status", "</persistence_status", "[persistent_status:"];
  for (let i = lower.length - 1; i >= 0; i--) {
    const ch = lower[i];
    if (ch !== "<" && ch !== "[") continue;
    const suffix = lower.slice(i);
    // Require at least "<p" / "</p" / "[p" to avoid trimming lone "<" or "[".
    if (suffix.length < 2) continue;
    const isMarkerPrefix = candidates.some((prefix) => {
      if (prefix.startsWith(suffix)) return true; // suffix is a partial prefix of marker
      if (suffix.startsWith(prefix)) return true; // suffix started the marker but is incomplete/dirty
      return false;
    });
    if (!isMarkerPrefix) continue;
    // Don't trim if it already forms a complete marker (complete stripper handles it).
    if (suffix.includes("</persistence_status>")) continue;
    if (suffix.startsWith("[persistent_status:") && suffix.includes("]")) continue;
    const absoluteIndex = text.length - tailWindow.length + i;
    const before = text.slice(0, absoluteIndex);
    if (isInsideCode(before)) return 0;
    return text.length - absoluteIndex;
  }
  return 0;
}

function isInsideCode(textBefore: string): boolean {
  let open: "```" | "~~~" | null = null;
  const lines = textBefore.split("\n");
  for (const line of lines) {
    const m = line.match(/^(```|~~~)/);
    if (!m) continue;
    const kind = m[1] as "```" | "~~~";
    if (open === null) open = kind;
    else if (open === kind) open = null;
  }
  if (open !== null) return true;
  const currentLine = lines.at(-1) ?? "";
  const delimiters = currentLine.match(/(?<!`)`+(?!`)/g) ?? [];
  return delimiters.length % 2 === 1;
}

export function stripPersistenceStatusMarkersForDisplay(text: string): string {
  if (!text) return text;
  let out = stripCompleteMarkersOutsideFences(text);
  // Remove dangling partial marker(s) at the end (streaming split-chunk safety).
  // Loop because a partial close-tag can follow a partial/complete open-tag fragment.
  for (let i = 0; i < 4; i++) {
    const partialLen = trailingPartialMarkerLength(out);
    if (partialLen <= 0) break;
    out = out.slice(0, out.length - partialLen);
    out = stripCompleteMarkersOutsideFences(out);
  }
  // Clean up leftover blank lines produced by marker removal.
  out = out.replace(/\n{3,}/g, "\n\n").trimEnd();
  return out;
}
