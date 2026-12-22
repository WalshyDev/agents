/**
 * Tool call payloads as span attributes: JSON cut to a byte cap, built only
 * as far as the cap, so a 10 MB result costs about as much as the cap does.
 */
import { jsonSize, utf8Length } from "./semconv";

/** Stops serializing once the cap is passed. */
const FULL = Symbol("full");

/**
 * `value` as JSON of at most `maxBytes` UTF-8 bytes. A longer one is cut
 * and ends with `…[truncated: N bytes]`, N being its full size. `undefined`
 * for nothing to record, or a value JSON can't hold.
 */
export function cappedJson(
  value: unknown,
  maxBytes: number
): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  let prefix: string;
  try {
    prefix = jsonPrefix(value, maxBytes);
  } catch {
    return undefined;
  }

  if (utf8Length(prefix) <= maxBytes) {
    return prefix;
  }

  const total = jsonSize(value) ?? utf8Length(prefix);
  const marker = `…[truncated: ${total} bytes]`;
  const room = Math.max(0, maxBytes - utf8Length(marker));
  // encodeInto never splits a character, so the prefix stays valid text.
  const { read } = new TextEncoder().encodeInto(prefix, new Uint8Array(room));
  return `${prefix.slice(0, read)}${marker}`;
}

/**
 * `JSON.stringify(value)`, or, once it passes `maxBytes`, a prefix of it a
 * little longer than `maxBytes`. Throws for a value JSON can't hold.
 */
function jsonPrefix(value: unknown, maxBytes: number): string {
  const parts: string[] = [];
  // UTF-8 takes at least a byte per UTF-16 unit: past this many units the
  // JSON is certainly past `maxBytes`.
  const limit = maxBytes + 1;
  let length = 0;
  const seen = new Set<object>();

  const push = (text: string) => {
    parts.push(text);
    length += text.length;
    if (length > limit) {
      throw FULL;
    }
  };

  /** Writes `item`; false when JSON leaves it out (undefined, a function). */
  const write = (item: unknown): boolean => {
    if (item === null) {
      push("null");
      return true;
    }

    switch (typeof item) {
      case "string":
        push(JSON.stringify(item.length > limit ? item.slice(0, limit) : item));
        return true;
      case "number":
        push(Number.isFinite(item) ? String(item) : "null");
        return true;
      case "boolean":
        push(item ? "true" : "false");
        return true;
      case "bigint":
        throw new TypeError("BigInt");
      case "object":
        break;
      default:
        // undefined, functions and symbols: JSON leaves them out.
        return false;
    }

    const object = item as { toJSON?: unknown };
    if (typeof object.toJSON === "function") {
      return write((object.toJSON as () => unknown)());
    }

    if (seen.has(object)) {
      throw new TypeError("cycle");
    }
    seen.add(object);

    if (Array.isArray(object)) {
      push("[");
      object.forEach((element, index) => {
        if (index > 0) {
          push(",");
        }

        if (!write(element)) {
          push("null");
        }
      });
      push("]");
    } else {
      push("{");
      let first = true;
      for (const [key, element] of Object.entries(object)) {
        if (
          element === undefined ||
          typeof element === "function" ||
          typeof element === "symbol"
        ) {
          continue;
        }

        push(`${first ? "" : ","}${JSON.stringify(key)}:`);
        write(element);
        first = false;
      }
      push("}");
    }

    seen.delete(object);
    return true;
  };

  try {
    if (!write(value)) {
      throw new TypeError("nothing to serialize");
    }
  } catch (error) {
    if (error !== FULL) {
      throw error;
    }
  }

  return parts.join("");
}

/**
 * A copy of `value` for `redact` to change freely. Made only when a
 * `redact` is set; `undefined` when the value can't be copied.
 */
export function copyOf(value: unknown): unknown {
  if (value === undefined || value === null || typeof value !== "object") {
    return value;
  }

  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
}
