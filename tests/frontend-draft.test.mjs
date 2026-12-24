import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SOURCE = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");

function extractFunction(src, name) {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `function ${name} not found`);
  const braceStart = src.indexOf("{", start);
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

const functions = ["splitLines", "templateToDraft", "draftToPlan", "validateDraft"]
  .map((name) => extractFunction(SOURCE, name))
  .join("\n");

test("frontend template round-trip preserves context_policy and omitted max_retries", () => {
  const context = vm.createContext({});
  vm.runInContext(functions, context);
  const tpl = {
    id: "custom",
    plan: {
      employees: { analyst: { name: "A", role_file: ".agents/roles/analyst.md" } },
      steps: [
        {
          id: "s1",
          title: "步骤",
          employee: "analyst",
          depends_on: [],
          instructions: "do",
          inputs: ["in.md"],
          outputs: ["out.md"],
          acceptance: ["ok"],
          context_policy: "checkpoint",
          role_file: ".agents/roles/override.md",
          output_policy: "strict",
        },
      ],
    },
  };
  const draft = vm.runInContext("templateToDraft", context)(tpl);
  assert.equal(draft.steps[0].context_policy, "checkpoint");
  assert.equal(draft.steps[0].role_file, ".agents/roles/override.md");
  assert.equal(draft.steps[0].output_policy, "strict");
  assert.equal(draft.steps[0].max_retries, undefined);
  const validationErrors = vm.runInContext("validateDraft", context)(draft);
  assert.equal(validationErrors.length, 0, "blank max_retries should be allowed to inherit task default");
  const plan = vm.runInContext("draftToPlan", context)(draft);
  assert.equal(plan.steps[0].context_policy, "checkpoint");
  assert.equal(plan.steps[0].role_file, ".agents/roles/override.md");
  assert.equal(plan.steps[0].output_policy, "strict");
  assert.equal("max_retries" in plan.steps[0], false, "omitted max_retries must not become 0 or 2");
  assert.deepEqual(Array.from(plan.steps[0].inputs), ["in.md"]);
  assert.deepEqual(Array.from(plan.steps[0].outputs), ["out.md"]);
});

test("frontend keeps explicit max_retries zero and positive values", () => {
  const context = vm.createContext({});
  vm.runInContext(functions, context);
  for (const value of [0, 1, 4]) {
    const tpl = {
      id: "custom",
      plan: {
        employees: { analyst: { name: "A", role_file: ".agents/roles/analyst.md" } },
        steps: [{ id: "s", employee: "analyst", depends_on: [], max_retries: value }],
      },
    };
    const draft = vm.runInContext("templateToDraft", context)(tpl);
    assert.equal(draft.steps[0].max_retries, value);
    const plan = vm.runInContext("draftToPlan", context)(draft);
    assert.equal(plan.steps[0].max_retries, value);
  }
});
