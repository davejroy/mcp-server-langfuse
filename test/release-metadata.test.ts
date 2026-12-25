/** Files that registries and directories read must agree with package.json. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const server = JSON.parse(read("server.json"));

describe("release metadata", () => {
  it("server.json matches package.json and fits the MCP Registry limits", () => {
    assert.equal(server.name, pkg.mcpName);
    assert.equal(server.version, pkg.version);
    assert.ok(server.description.length <= 100, `${server.description.length} characters`);
    for (const p of server.packages) {
      assert.equal(p.identifier, pkg.name);
      assert.equal(p.version, pkg.version);
    }
  });

  it("server.json marks the secret key as secret", () => {
    const vars = server.packages[0].environmentVariables as Array<{ name: string; isSecret?: boolean }>;
    assert.equal(vars.find((v) => v.name === "LANGFUSE_SECRET_KEY")?.isSecret, true);
  });

  it("the changelog and security policy cover this version", () => {
    assert.ok(read("CHANGELOG.md").includes(`## [${pkg.version}]`));
    assert.ok(read("SECURITY.md").includes(`${pkg.version.split(".").slice(0, 2).join(".")}.x`));
  });

  it("the package ships its licence and readme, not the tests", () => {
    for (const f of ["LICENSE", "README.md", "build/src"]) assert.ok(pkg.files.includes(f), f);
    assert.ok(!pkg.files.includes("build"));
  });
});
