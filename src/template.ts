export interface PlaceholderDef {
  name: string;
  defaultValue?: string;
}

const PLACEHOLDER_REGEX = /\{\{([^\s{}:]+)(?::([^{}]*))?\}\}/g;

/**
 * Extracts unique `{{name}}` and `{{name:default}}` placeholders in order of
 * first appearance using a prototype-safe Map.
 */
export function extractPlaceholders(template: string): PlaceholderDef[] {
  const seen = new Map<string, PlaceholderDef>();
  for (const match of template.matchAll(PLACEHOLDER_REGEX)) {
    const name = match[1];
    const defaultValue = match[2];
    const existing = seen.get(name);
    if (!existing) {
      seen.set(name, { name, defaultValue });
    } else if (existing.defaultValue === undefined && defaultValue !== undefined) {
      existing.defaultValue = defaultValue;
    }
  }
  return Array.from(seen.values());
}

/**
 * Performs single-pass substitution of placeholders from a Map of values.
 * Empty or missing values fall back to the placeholder's inline default or "".
 */
export function substitutePlaceholders(template: string, values: Map<string, string>): string {
  const defaults = new Map<string, string | undefined>();
  for (const def of extractPlaceholders(template)) {
    defaults.set(def.name, def.defaultValue);
  }
  return template.replace(PLACEHOLDER_REGEX, (_match, name: string, inlineDefault?: string) => {
    const provided = values.get(name);
    if (provided !== undefined && provided !== '') {
      return provided;
    }
    return defaults.get(name) ?? inlineDefault ?? '';
  });
}
