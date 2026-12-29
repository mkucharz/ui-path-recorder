/**
 * Keep credentials out of what a run writes and prints.
 *
 * A plan types passwords and reads one-time tokens off pages. Neither belongs in
 * a log, in `review.html` or in failure evidence, which are the files people
 * paste into an issue. The runner registers every value that came from the
 * environment or from `setVar`, and passes outgoing text through `redact`.
 *
 * A `literal` is not registered: it is committed in the plan and meant to be
 * seen. Nor is a plain URL (no credentials, query or fragment), because hiding
 * the address of the app under test hides the most useful line of the evidence.
 */
const PLAIN_URL = /^https?:\/\/[^@?#]*$/i;
/** Below this, a value matches ordinary words and redacting it destroys the text. */
const MIN_SECRET_CHARS = 4;

const htmlEscape = (s, quotes) => {
  const out = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return quotes ? out.replace(/"/g, '&quot;') : out;
};

/** The spellings one value takes in a page's HTML, a URL and a JSON-quoted error. */
function spellings(value) {
  const all = [value, htmlEscape(value, false), htmlEscape(value, true), JSON.stringify(value).slice(1, -1)];
  try {
    all.push(encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2));
    // What a browser makes of the raw value pasted into a query or a path: it
    // encodes fewer characters than either function above.
    all.push(new URL(`http://x/?${value}`).href.slice(10), new URL(`http://x/-${value}`).href.slice(10));
  } catch {
    // A lone surrogate cannot be URL-encoded, so it cannot be in a URL either.
  }
  return all;
}

export function createRedactor() {
  const known = new Map();
  let ordered = [];
  return {
    add(name, value) {
      const text = String(value ?? '');
      if (text.trim().length < MIN_SECRET_CHARS || PLAIN_URL.test(text)) return;
      for (const spelling of spellings(text)) known.set(spelling, `[redacted:${name}]`);
      // Longest first, so a value that contains another is replaced whole.
      ordered = [...known].sort(([a], [b]) => b.length - a.length);
    },
    redact(text) {
      let out = String(text ?? '');
      for (const [value, label] of ordered) out = out.replaceAll(value, () => label);
      return out;
    },
    /** Does this text carry a registered value? */
    holds(text) {
      const s = String(text ?? '');
      return ordered.some(([value]) => s.includes(value));
    },
    get size() {
      return known.size;
    },
  };
}
