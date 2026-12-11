import { afterEach, describe, expect, it } from "vitest";
import { applyNonInteractiveDefaults, buildAgentEnv } from "./childEnv.js";

describe("buildAgentEnv / applyNonInteractiveDefaults", () => {
  const prevNpmYes = process.env["npm_config_yes"];
  const prevGitPrompt = process.env["GIT_TERMINAL_PROMPT"];

  afterEach(() => {
    if (prevNpmYes === undefined) delete process.env["npm_config_yes"];
    else process.env["npm_config_yes"] = prevNpmYes;
    if (prevGitPrompt === undefined) delete process.env["GIT_TERMINAL_PROMPT"];
    else process.env["GIT_TERMINAL_PROMPT"] = prevGitPrompt;
  });

  it("injects npm_config_yes=false and GIT_TERMINAL_PROMPT=0 when unset so headless turns fail fast instead of hanging on prompts", () => {
    delete process.env["npm_config_yes"];
    delete process.env["GIT_TERMINAL_PROMPT"];
    const env = buildAgentEnv();
    expect(env["npm_config_yes"]).toBe("false");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
  });

  it("preserves explicit operator overrides", () => {
    const env: NodeJS.ProcessEnv = {
      npm_config_yes: "true",
      GIT_TERMINAL_PROMPT: "1",
    };
    applyNonInteractiveDefaults(env);
    expect(env["npm_config_yes"]).toBe("true");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("1");
  });
});
