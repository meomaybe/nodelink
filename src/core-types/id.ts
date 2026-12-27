/**
 * Discord snowflakes are unsigned 64-bit integers. In NodeLink they are represented as
 * canonical decimal strings (same as the JSON wire form in Rustlink), because JS `number`
 * cannot represent values above 2^53-1 exactly.
 */
export type Snowflake = string;
export type SnowflakeInput = string | number | bigint;

const SNOWFLAKE_RE = /^\d+$/;

/** Normalizes any accepted snowflake representation into a canonical decimal string. */
export function toSnowflake(value: SnowflakeInput): Snowflake {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!SNOWFLAKE_RE.test(trimmed)) {
      throw new TypeError(`invalid snowflake '${value}'`);
    }
    return BigInt(trimmed).toString();
  }
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffffffffffn) {
      throw new TypeError(`snowflake out of u64 range: ${value}`);
    }
    return value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
      throw new TypeError(`invalid snowflake number '${value}'`);
    }
    return BigInt(value).toString();
  }
  throw new TypeError('invalid snowflake value');
}

export function isSnowflake(value: unknown): value is Snowflake {
  return typeof value === 'string' && SNOWFLAKE_RE.test(value);
}

/** Deserializes a snowflake from JSON that may hold either a string or an unsigned integer. */
export function snowflakeFromJson(value: unknown): Snowflake {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return toSnowflake(value);
  }
  throw new TypeError('a Discord snowflake as a string or u64');
}

/** Serializes a snowflake to its JSON wire representation (string). */
export function snowflakeToJson(value: SnowflakeInput): Snowflake {
  return toSnowflake(value);
}

export function snowflakeToBigInt(value: SnowflakeInput): bigint {
  return BigInt(toSnowflake(value));
}

export function snowflakesEqual(a: SnowflakeInput, b: SnowflakeInput): boolean {
  return toSnowflake(a) === toSnowflake(b);
}
