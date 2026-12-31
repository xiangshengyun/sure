import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preToolCall } from "../../../../sure/skills/sure_onboard/hooks/index.ts";
import { MODEL_TOOL_UNITS } from "../../../../sure/skills/sure_onboard/hooks/state-machine.ts";
import type { SureHookContext } from "../../src/core/sure/hook-types.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("onboard search boundaries", () => {
	let harness: Harness;
	let ctx: SureHookContext;

	beforeEach(async () => {
		harness = await createHarness();
		const cwd = harness.tempDir;
		const packageDir = join(cwd, "sure/skills/sure_onboard");
		const runDir = join(cwd, ".sure/runs/search-test");
		mkdirSync(join(packageDir, "scripts"), { recursive: true });
		mkdirSync(join(cwd, "sure/runtime/harness"), { recursive: true });
		mkdirSync(join(runDir, "artifacts"), { recursive: true });
		ctx = {
			point: "pre_tool_call",
			cwd,
			packageDir,
			runDir,
			args: "",
			skill: { name: "sure_onboard", command: "sure_onboard", prompt: "SKILL.md" },
			run: {
				runId: "search-test",
				skillName: "sure_onboard",
				command: "sure_onboard",
				status: "running",
				cwd,
				packageDir,
				runDir,
				args: "",
				startedAt: "2026-12-31T00:00:00Z",
				updatedAt: "2026-12-31T00:00:00Z",
			},
		};
	});
	afterEach(() => harness.cleanup());

	function check(command: string, timeout?: number, unit = "package_container") {
		writeFileSync(
			join(ctx.runDir, "state.json"),
			JSON.stringify({
				checkpoint: {
					data: { currentUnit: unit, completedUnits: [], retries: {} },
				},
			}),
		);
		return preToolCall({ ...ctx, event: { toolName: "bash", input: { command, timeout } } });
	}

	it.each(MODEL_TOOL_UNITS.map((unit) => unit.id))("blocks recursive grep in %s", (unit) => {
		expect(check('grep -rn "runtime" . | grep -v node_modules | head -20', undefined, unit).ok).toBe(false);
	});

	it.each([
		'cd sure/skills/sure_onboard && grep -rn "def normalize_prediction_payload" ../../../ 2>/dev/null | head -3',
		'grep -rn "SURE_HARNESS_RUNTIME_ID" --include=*.ts --include=*.py . | grep -v node_modules | head -20',
		"ls -la ~/.cache/uv | head; du -sh ~/.cache/uv; du -sh /hpc_stor01/home/worker/.cache/uv",
		"/usr/bin/grep -R needle sure/runtime",
		"grep --directories=recurse needle sure/runtime",
		"grep -d recurse needle sure/runtime",
		"env LANG=C timeout 60 grep -rn needle .",
		'bash -lc "grep -rn needle ."',
		"rg needle .",
		"rg needle",
		"rg --files",
		"rg --files sure/",
		"cd sure/skills/sure_onboard && rg needle ../../..",
		"rg needle sure/models",
		"rg needle sure/models/*",
		"cd $MODEL_DIR && rg needle .",
		"rg needle .sure/runs",
		"rg needle /mnt",
		'rg needle "$MODEL_DIR"',
		"rg -uuu needle sure/runtime",
		"rg --follow needle sure/runtime",
		'find . -maxdepth 3 -name "runtime.json"',
		'find sure/runtime -name "runtime.json"',
		"du -sh .",
		"du -shL sure/runtime/harness",
	])("rejects expensive scan: %s", (command) => {
		expect(check(command, 60).ok).toBe(false);
	});

	it.each([
		'rg -n "SURE_HARNESS_RUNTIME_ID" sure/runtime/harness',
		'rg --files -g "*.py" sure/skills/sure_onboard/scripts',
		'rg -g "*.py" -e "find /|grep -r" sure/runtime',
		"cd sure/skills/sure_onboard && rg -n needle scripts",
		"rg needle sure/runtime | head -20",
		'find sure/runtime -maxdepth 2 -name "runtime.json"',
		"du -sh sure/runtime/harness",
	])("allows bounded scan: %s", (command) => {
		expect(check(command, 60).ok).toBe(true);
	});

	it.each([undefined, 0, -1, 61, 3600, Number.NaN, Number.POSITIVE_INFINITY])(
		"requires a finite short rg tool timeout: %s",
		(timeout) => {
			expect(check("rg needle sure/runtime/harness", timeout).ok).toBe(false);
		},
	);

	it.each([
		"cat sure/runtime/harness/runtime.json",
		'grep -n "SURE_HARNESS_RUNTIME_ID" sure/runtime/harness/resolve.ts',
		'grep -n -- "-r" sure/runtime/harness/resolve.ts',
		'echo "grep -rn needle ."',
		'python3 -c "print("grep -rn needle .")"',
		"docker build -t test-image sure/models/example",
	])("preserves reads and long build commands: %s", (command) => {
		expect(check(command, 3600).ok).toBe(true);
	});

	it.skipIf(process.platform === "win32")("resolves a search-root alias before checking scope", () => {
		symlinkSync(ctx.cwd, join(ctx.cwd, "alias"));
		expect(check("rg needle alias", 60).ok).toBe(false);
	});

	it("returns an actionable refusal before a faux provider's scan executes", async () => {
		const executed: string[] = [];
		const repairs: string[] = [];
		const agent = await createHarness({
			tools: [
				{
					name: "bash",
					label: "Bash",
					description: "Record commands without executing a shell",
					parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
					execute: async (_id, input) => {
						executed.push((input as { command: string }).command);
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", (event) => {
						const result = preToolCall({ ...ctx, event });
						if (result.ok === false) {
							repairs.push(result.repair ?? "");
							return { block: true, reason: result.repair };
						}
					});
				},
			],
		});
		try {
			check("cat README.md");
			await agent.session.bindExtensions({});
			agent.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "grep -rn runtime . | head -20" })),
				fauxAssistantMessage(fauxToolCall("bash", { command: "rg runtime sure/runtime/harness", timeout: 60 })),
				fauxAssistantMessage("Done"),
			]);
			await agent.session.prompt("Locate runtime metadata");
			expect(executed).toEqual(["rg runtime sure/runtime/harness"]);
			expect(repairs).toHaveLength(1);
			expect(repairs[0]).toContain("describe_harness_runtime.py");
		} finally {
			agent.cleanup();
		}
	});
});
