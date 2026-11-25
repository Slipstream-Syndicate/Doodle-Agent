import fs from "node:fs";
import path from "node:path";
import { appRoot } from "../paths";

/**
 * Loads the instruction templates from disk.
 *
 * Keeping them as files rather than string literals means a deployment can adjust wording,
 * tone, or translate the whole thing without touching TypeScript or rebuilding the image.
 * Point PROMPTS_DIR at a directory of your own to override the shipped defaults.
 *
 * Overriding is safe by construction: templates only influence what the model is *asked*
 * for. The hard constraints are enforced against its output in validation.ts, so a weakened
 * template cannot let a refund promise or a competitor mention reach a published reply.
 */

export type TemplateName = "system" | "user" | "retry";

const cache = new Map<TemplateName, string>();

export function promptsDir(): string {
  return process.env.PROMPTS_DIR ? path.resolve(process.env.PROMPTS_DIR) : path.join(appRoot(), "prompts");
}

export function loadTemplate(name: TemplateName): string {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;

  const file = path.join(promptsDir(), `${name}.md`);
  let contents: string;
  try {
    contents = fs.readFileSync(file, "utf-8");
  } catch {
    throw new Error(
      `Could not read the "${name}" instruction template at ${file}. ` +
        `Ensure the prompts directory ships with the deployment, or set PROMPTS_DIR.`
    );
  }

  cache.set(name, contents);
  return contents;
}

/** Test/reload helper: drop cached templates so an edited file is picked up. */
export function clearTemplateCache(): void {
  cache.clear();
}

/**
 * Substitute {{placeholders}}. Unknown placeholders are left untouched rather than blanked,
 * so a typo in a custom template is visible in the output instead of silently deleting a rule.
 */
export function render(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
  );
}

export function renderTemplate(name: TemplateName, values: Record<string, string>): string {
  return render(loadTemplate(name), values).trim();
}
