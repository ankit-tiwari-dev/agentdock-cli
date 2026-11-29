/**
 * The JSON Schema subset the Supervisor's answers use. `claude -p --json-schema` validates too; this check runs
 * again here because a verdict that steers or blocks the agent must never rest on another program's word alone.
 */
export type JsonSchema =
  | { type: "string"; enum?: readonly string[]; maxLength?: number }
  | { type: "boolean" }
  | { type: "integer" | "number"; minimum?: number; maximum?: number }
  | { type: "array"; items: JsonSchema; maxItems?: number }
  | {
      type: "object";
      properties: Readonly<Record<string, JsonSchema>>;
      required: readonly string[];
      additionalProperties: false;
    };

/** The first problem found, as a path and a message, or null when `value` matches. */
export function validate(schema: JsonSchema, value: unknown, path = "$"): string | null {
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `${path} must be a string`;
      if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(", ")}`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength)
        return `${path} is longer than ${schema.maxLength}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `${path} must be true or false`;
    case "integer":
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number`;
      if (schema.type === "integer" && !Number.isInteger(value)) return `${path} must be a whole number`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} is below ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} is above ${schema.maximum}`;
      return null;
    case "array": {
      if (!Array.isArray(value)) return `${path} must be a list`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems)
        return `${path} has more than ${schema.maxItems} items`;
      for (const [i, item] of value.entries()) {
        const problem = validate(schema.items, item, `${path}[${i}]`);
        if (problem) return problem;
      }
      return null;
    }
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} must be an object`;
      const record = value as Record<string, unknown>;
      for (const key of schema.required) if (!Object.hasOwn(record, key)) return `${path}.${key} is missing`;
      for (const [key, item] of Object.entries(record)) {
        const child = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
        if (!child) return `${path}.${key} is not allowed`;
        const problem = validate(child, item, `${path}.${key}`);
        if (problem) return problem;
      }
      return null;
    }
  }
}
