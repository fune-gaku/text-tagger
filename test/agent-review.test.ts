import { describe, expect, it } from "vitest";
import { CODEX_EFFORT, CODEX_MODEL, checkMaterialPath, launch, validateResult } from "../scripts/agent-review.ts";

describe("review launcher", () => {
  it("refuses material paths that may hold secrets, Git data or agent instructions", () => {
    for (const path of [
      ".env",
      "a/.env.local",
      "a/.dev.vars",
      "secrets/key",
      ".git/config",
      "AGENTS.md",
      ".claude/x",
      "__proto__",
      "a/__proto__",
    ])
      expect(() => {
        checkMaterialPath(path);
      }, path).toThrow();
    expect(() => {
      checkMaterialPath("source/AGENTS.md");
    }).not.toThrow();
  });

  it("starts Codex offline, without approvals, with secret paths denied", () => {
    const args = launch("codex", "/materials", "/out.md").join(" ");
    expect(args).toContain('default_permissions="review"');
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain('web_search="disabled"');
    expect(args).toContain('"network"={"enabled"=false}');
    for (const path of ["**/.env", "**/.env.*", "**/.dev.vars*", "**/secrets/**"])
      expect(args).toContain(`${JSON.stringify(path)}="deny"`);
  });

  it("accepts a Codex review only when the log shows the read-only sandbox", () => {
    const banner = (sandbox: string): string =>
      [
        "OpenAI Codex v1.0.0",
        "--------",
        `model: ${CODEX_MODEL}`,
        `reasoning effort: ${CODEX_EFFORT}`,
        "approval: never",
        `sandbox: ${sandbox}`,
        "--------",
      ].join("\n");
    const review = "Findings: none.\nCODEX VERDICT: LGTM\n";
    expect(validateResult("codex", "pr", review, banner("read-only")).review).toBe(review);
    expect(() => validateResult("codex", "pr", review, banner("workspace-write"))).toThrow(/sandbox: read-only/u);
  });
});
