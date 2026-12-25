/**
 * The exact bytes a decision is about. Every request body is written in one form, RFC 8785 canonical JSON, by this
 * package and by the Python one, and both are tested against v3/vectors.json. So the payload that's
 * decided, the payload that's verified and the payload your function receives are the same, in either language.
 *
 * A value JSON can't carry exactly is refused here, before anything is sent. JSON.stringify would change it silently:
 * NaN to null, a Date to text, a Map to {}. AtlaSent would then approve something other than what you meant to run.
 */

/** Deep enough for any real action. It also ends an object that contains itself. */
const MAX_DEPTH = 64;

/** Says where, and never what: a payload's values don't belong in an error message or a log. */
export class PayloadError extends Error {
  override name = "PayloadError";
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function text(value: string, at: string): string {
  if (LONE_SURROGATE.test(value)) throw new PayloadError(`${at} holds text that isn't valid Unicode.`);
  return JSON.stringify(value);
}

export function canonicalJson(value: unknown, at = "payload", depth = 0): string {
  if (depth > MAX_DEPTH) throw new PayloadError(`${at} is nested too deeply, or contains itself.`);
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return text(value, at);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new PayloadError(`${at} must be a finite number.`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new PayloadError(`${at} is a whole number too large for JSON to carry exactly. Send it as text.`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, (item, index) => canonicalJson(item, `${at}[${index}]`, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    // A plain object's prototype is some realm's Object.prototype, which has none of its own. A Date's or a class's has.
    if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new PayloadError(`${at} must be a plain object. Turn a date or a class into text or fields first.`);
    // An optional field left undefined isn't sent, as in JSON.
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${text(key, `a field name in ${at}`)}:${canonicalJson(item, `${at}.${key}`, depth + 1)}`).join(",")}}`;
  }
  throw new PayloadError(`${at} can't be sent as JSON: it's ${typeof value === "undefined" ? "undefined" : `a ${typeof value}`}.`);
}
