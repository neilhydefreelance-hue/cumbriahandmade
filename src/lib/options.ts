/** Variations and custom options on listings. */

export type ListingOption = { label: string; kind: "choice" | "text"; choices: string[]; required: boolean };

export const MAX_VARIATIONS = 10;
export const MAX_OPTIONS = 4;
export const MAX_OPTION_TEXT = 200;

export function parseOptions(json: string | null | undefined): ListingOption[] {
  if (!json) return [];
  try {
    const a = JSON.parse(json);
    if (!Array.isArray(a)) return [];
    return a
      .filter((o) => o && typeof o.label === "string" && o.label)
      .map((o) => ({ label: o.label, kind: o.kind === "text" ? "text" : "choice", choices: Array.isArray(o.choices) ? o.choices.map(String) : [], required: !!o.required }));
  } catch {
    return [];
  }
}

/** The buyer's custom-option answers stored on a basket line: [label, value] pairs. */
export function parseChoices(json: string | null | undefined): [string, string][] {
  if (!json) return [];
  try {
    const a = JSON.parse(json);
    return Array.isArray(a) ? a.filter((p) => Array.isArray(p) && p.length === 2).map((p) => [String(p[0]), String(p[1])]) : [];
  } catch {
    return [];
  }
}

export const optionsText = (pairs: [string, string][]) => pairs.map(([k, v]) => `${k}: ${v}`).join("\n");
