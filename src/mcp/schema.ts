/** A minimal JSON Schema subset for tool inputs, with a matching validator. */

export type PropSchema =
  | { type: 'string'; description: string; enum?: readonly string[]; maxLength?: number; minLength?: number }
  | { type: 'integer'; description: string; minimum?: number; maximum?: number }
  | { type: 'boolean'; description: string };

export interface ObjectSchema {
  type: 'object';
  properties: Record<string, PropSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export class InvalidParams extends Error {}

export function validate(schema: ObjectSchema, input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new InvalidParams('Arguments must be an object.');
  const args = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') throw new InvalidParams(`Missing required argument "${key}".`);
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    switch (prop.type) {
      case 'string': {
        if (typeof value !== 'string') throw new InvalidParams(`"${key}" must be a string.`);
        if (prop.enum && !prop.enum.includes(value)) throw new InvalidParams(`"${key}" must be one of: ${prop.enum.join(', ')}.`);
        if (prop.maxLength !== undefined && value.length > prop.maxLength) throw new InvalidParams(`"${key}" is longer than ${prop.maxLength} characters.`);
        if (prop.minLength !== undefined && value.length < prop.minLength) throw new InvalidParams(`"${key}" is too short.`);
        out[key] = value;
        break;
      }
      case 'integer': {
        const n = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
        if (typeof n !== 'number' || !Number.isInteger(n)) throw new InvalidParams(`"${key}" must be a whole number.`);
        if (prop.minimum !== undefined && n < prop.minimum) throw new InvalidParams(`"${key}" must be at least ${prop.minimum}.`);
        if (prop.maximum !== undefined && n > prop.maximum) throw new InvalidParams(`"${key}" must be at most ${prop.maximum}.`);
        out[key] = n;
        break;
      }
      case 'boolean': {
        const b = value === 'true' ? true : value === 'false' ? false : value;
        if (typeof b !== 'boolean') throw new InvalidParams(`"${key}" must be true or false.`);
        out[key] = b;
        break;
      }
    }
  }
  return out;
}
