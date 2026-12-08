// An agent's questions arrive as an ACP form: a small JSON Schema of fields. Arcex shows them as a question card and
// turns the user's picks back into the values the schema asks for. Claude pairs each question with a "<id>_custom"
// text field for typing your own answer; that pairing is shown as one question with an "Other" box.
import type * as acp from "@agentclientprotocol/sdk";
import type { Question } from "@arcex/contracts";
import { isRecord } from "./steps.ts";

type Property = { type?: string; title?: unknown; description?: unknown; enum?: unknown[]; oneOf?: unknown[]; anyOf?: unknown[]; items?: Property };
export type Form = { properties: Record<string, Property> };

const MAX_FIELDS = 20;
const MAX_OPTIONS = 30;
const MAX_TEXT = 4000;

const list = (value: unknown) => (Array.isArray(value) ? value : undefined);

function propertyOf(raw: unknown): Property | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    type: typeof raw.type === "string" ? raw.type : undefined,
    title: raw.title,
    description: raw.description,
    enum: list(raw.enum),
    oneOf: list(raw.oneOf),
    anyOf: list(raw.anyOf),
    items: propertyOf(raw.items),
  };
}

/** The form an agent sent, read field by field: fields that aren't objects are left out. */
export function formOf(raw: unknown): Form {
  const properties = isRecord(raw) && isRecord(raw.properties) ? raw.properties : {};
  return {
    properties: Object.fromEntries(Object.entries(properties).slice(0, MAX_FIELDS).flatMap(([id, value]) => {
      const property = propertyOf(value);
      return property ? [[id, property] as const] : [];
    })),
  };
}

const clip = (value: unknown, length: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, length) : undefined);

/** A field's choices, from `oneOf`/`anyOf` ({const, title, description}) or a plain `enum`. */
function optionsOf(property: Property): Question["options"] {
  const titled = property.oneOf ?? property.anyOf;
  if (Array.isArray(titled)) {
    return titled
      .filter(isRecord)
      .flatMap((entry) => {
        if (typeof entry.const !== "string") return [];
        const description = clip(entry.description, 400);
        return [{ value: entry.const, label: clip(entry.title, 200) ?? entry.const, ...(description === undefined ? {} : { description }) }];
      })
      .slice(0, MAX_OPTIONS);
  }
  if (Array.isArray(property.enum)) {
    return property.enum.filter((value): value is string => typeof value === "string").slice(0, MAX_OPTIONS).map((value) => ({ value, label: value }));
  }
  return [];
}

export function questionsOf(form: Form): Question[] {
  const entries = Object.entries(form.properties);
  const questions: Question[] = [];
  for (const [id, property] of entries) {
    if (!/^[\w.-]{1,80}$/.test(id)) continue;
    const base = { id, ...(clip(property.title, 80) ? { header: clip(property.title, 80) } : {}), ...(clip(property.description, 1000) ? { text: clip(property.description, 1000) } : {}) };
    if (property.type === "array") {
      const options = optionsOf(property.items ?? {});
      if (options.length > 0) questions.push({ ...base, kind: "many", options });
    } else if (property.type === "boolean") {
      questions.push({ ...base, kind: "one", options: [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] });
    } else {
      const options = property.type === "string" ? optionsOf(property) : [];
      questions.push(options.length > 0 ? { ...base, kind: "one", options } : { ...base, kind: "text", options: [] });
    }
  }
  // Fold "<id>_custom" text fields into the question they belong to.
  return questions.filter((question) => {
    const owner = question.kind === "text" && question.id.endsWith("_custom") ? questions.find((other) => other.id === question.id.slice(0, -"_custom".length) && other.kind !== "text") : undefined;
    if (owner) owner.otherId = question.id;
    return !owner;
  });
}

/** The user's answers as the form's values, checked against the schema. Unknown fields and options are dropped. */
/** One answer as the field's value, or undefined when it doesn't fit the field. */
function valueOf(property: Property, answer: unknown): acp.ElicitationContentValue | undefined {
  switch (property.type) {
    case "array": {
      const allowed = new Set(optionsOf(property.items ?? {}).map((option) => option.value));
      const picked = (Array.isArray(answer) ? answer : [answer]).filter((value): value is string => typeof value === "string" && allowed.has(value));
      return picked.length > 0 ? picked : undefined;
    }
    case "boolean":
      return answer === "true" || answer === "false" ? answer === "true" : undefined;
    case "number":
    case "integer": {
      const number = Number(answer);
      return Number.isFinite(number) && (property.type === "number" || Number.isInteger(number)) ? number : undefined;
    }
    default: {
      if (typeof answer !== "string") return undefined;
      const options = optionsOf(property);
      if (options.length === 0) return answer.slice(0, MAX_TEXT);
      return options.some((option) => option.value === answer) ? answer : undefined;
    }
  }
}

export function contentOf(form: Form, answers: Record<string, unknown>): Record<string, acp.ElicitationContentValue> {
  const content: Record<string, acp.ElicitationContentValue> = {};
  for (const [id, property] of Object.entries(form.properties)) {
    const answer = answers[id];
    if (answer === undefined || answer === null || answer === "") continue;
    const value = valueOf(property, answer);
    if (value !== undefined) content[id] = value;
  }
  return content;
}

const answered = (value: acp.ElicitationContentValue | undefined): string[] => {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [String(value)];
};

/** A short line for the answered card, such as "Postgres" or "Postgres, Redis · and a note". */
export function summaryOf(questions: Question[], content: Record<string, acp.ElicitationContentValue>): string {
  const parts: string[] = [];
  for (const question of questions) {
    const value = content[question.id];
    const labels = answered(value).map((entry) => question.options.find((option) => option.value === entry)?.label ?? entry);
    const other = question.otherId ? content[question.otherId] : undefined;
    const line = [...labels, ...(typeof other === "string" && other ? [other] : [])].join(", ");
    if (line) parts.push(line);
  }
  return parts.join(" · ").slice(0, 300) || "Answered";
}
