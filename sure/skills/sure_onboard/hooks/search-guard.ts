import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";

interface SearchContext {
	cwd: string;
	repositoryRoot: string;
	timeout: unknown;
}

// A command-shape guard for accidental expensive scans, not a shell sandbox.
// Keep quoted patterns intact so a pipe or a command name in a pattern is data.
function segments(command: string): string[][] {
	const result: string[][] = [[]];
	const tokens = command.match(/"(?:\\.|[^"\\])*"|'[^']*'|&&|\|\||[;|\n()]|[^\s;|()]+/g) ?? [];
	for (const token of tokens) {
		if (/^(?:&&|\|\||[;|\n()])$/.test(token)) {
			result.push([]);
		} else {
			result[result.length - 1].push(token.replace(/^(['"])([\s\S]*)\1$/, "$2"));
		}
	}
	return result;
}

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function targetProblem(target: string, ctx: SearchContext): string | undefined {
	if (/[$`~*?[\]]/.test(target) || /[$`~]/.test(ctx.cwd)) {
		return `Search target "${target}" is not a literal path; resolve it first and use rg -g for filename patterns.`;
	}
	const literalPath = resolve(ctx.cwd, target);
	const path = canonical(literalPath);
	const repo = canonical(ctx.repositoryRoot);
	const broad = ["/", "/mnt", "/tmp", "/home", homedir(), repo, resolve(repo, "sure"), resolve(repo, "packages")];
	if (broad.some((root) => canonical(root) === path) || /^\/(?:hpc_stor[^/]*|mnt\/[^/]+)$/.test(path)) {
		return `Search target "${target}" resolves to broad root "${path}".`;
	}
	for (const directory of [".sure", ".sure/runs", "sure/models", "sure/handoffs", "sure/.runtime"]) {
		if (path === resolve(repo, directory))
			return `Search target "${path}" spans unrelated runs, models, or runtimes.`;
	}
	if ([literalPath, path].some((entry) => /(?:^|\/)(?:\.cache|node_modules|\.venv|\.git)(?:\/|$)/.test(entry))) {
		return `Search target "${path}" traverses a cache, dependency environment, or Git internals.`;
	}
	return undefined;
}

const RG_VALUE_OPTIONS = new Set([
	"-g",
	"--glob",
	"--iglob",
	"-t",
	"--type",
	"-T",
	"--type-not",
	"--type-add",
	"--type-clear",
	"-m",
	"--max-count",
	"--max-depth",
	"--max-filesize",
	"-A",
	"-B",
	"-C",
	"--after-context",
	"--before-context",
	"--context",
	"-j",
	"--threads",
	"--encoding",
	"--color",
	"--colors",
	"--sort",
	"--sortr",
	"--engine",
	"--path-separator",
	"--replace",
	"-r",
]);

export function searchCommandProblem(command: string, context: SearchContext, depth = 0): string | undefined {
	if (depth > 3) return "Use a direct search command instead of nested shells.";
	let cwd = context.cwd;
	for (const original of segments(command)) {
		const words = [...original];
		while (words[0] === "env" || words[0] === "command" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? ""))
			words.shift();
		// A shell timeout alone is not sufficient: use the tool timeout, which
		// supervises the process group, including pipelines and descendants.
		if (basename(words[0] ?? "") === "timeout") {
			words.shift();
			while (words[0]?.startsWith("-")) words.shift();
			words.shift();
		}
		const name = basename(words.shift() ?? "");
		if (name === "cd") {
			cwd = resolve(cwd, words.filter((word) => word !== "--")[0] ?? "~");
			continue;
		}
		if (["bash", "sh", "zsh"].includes(name)) {
			const index = words.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
			if (index >= 0 && words[index + 1]) {
				const problem = searchCommandProblem(words[index + 1], { ...context, cwd }, depth + 1);
				if (problem) return problem;
			}
			continue;
		}
		if (name === "grep" || name === "egrep" || name === "fgrep") {
			const optionEnd = words.indexOf("--");
			const options = optionEnd < 0 ? words : words.slice(0, optionEnd);
			if (
				options.some(
					(word) =>
						/^-[^-]*[rR]/.test(word) ||
						/^(?:--recursive|--dereference-recursive|--directories=recurse)$/.test(word),
				) ||
				options.some(
					(word, index) => (word === "-d" || word === "--directories") && options[index + 1] === "recurse",
				)
			) {
				return "Recursive grep is not allowed during onboard; use rg with an explicit narrow source directory. Piping to head or grep -v does not limit traversal.";
			}
			continue;
		}
		if (!["rg", "find", "du"].includes(name)) continue;
		const redirect = words.findIndex((word) => /^\d*[<>]/.test(word));
		const args = words.slice(0, redirect < 0 ? words.length : redirect);
		let targets: string[];
		if (name === "find") {
			if (args.includes("-L") || args.includes("-H")) return "Do not follow symlinks during onboard searches.";
			const firstOption = args.findIndex((word) => word.startsWith("-"));
			targets = args.slice(0, firstOption < 0 ? args.length : firstOption);
			const maxDepth = Number(args[args.indexOf("-maxdepth") + 1]);
			if (!args.includes("-maxdepth") || !Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 6) {
				return "find requires an explicit narrow path and -maxdepth between 0 and 6.";
			}
		} else if (name === "du") {
			if (args.some((arg) => /^-[^-]*[LH]/.test(arg) || arg.startsWith("--dereference"))) {
				return "Do not follow symlinks during onboard disk usage diagnostics.";
			}
			targets = args.filter((word) => !word.startsWith("-"));
		} else {
			targets = [];
			let patternSeen =
				args.includes("--files") || args.some((word) => /^(?:-[ef].+|--(?:regexp|file)=)/.test(word));
			let options = true;
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if (options && arg === "--") {
					options = false;
					continue;
				}
				if (options && (/^-[^-]*[Lu]/.test(arg) || ["--follow", "--hidden", "--no-ignore"].includes(arg))) {
					return "Do not follow symlinks or disable rg's ignore/hidden-directory protections during onboard searches.";
				}
				if (options && ["-e", "--regexp", "-f", "--file"].includes(arg)) {
					patternSeen = true;
					i++;
					continue;
				}
				if (options && RG_VALUE_OPTIONS.has(arg)) {
					i++;
					continue;
				}
				if (options && arg.startsWith("-")) continue;
				if (!patternSeen) {
					patternSeen = true;
					continue;
				}
				targets.push(arg);
			}
		}
		if (targets.length === 0)
			return `${name} requires an explicit narrow search path; do not rely on the working directory.`;
		for (const target of targets) {
			const problem = targetProblem(target, { ...context, cwd });
			if (problem) return problem;
		}
		if (
			name !== "find" &&
			!(
				typeof context.timeout === "number" &&
				Number.isFinite(context.timeout) &&
				context.timeout > 0 &&
				context.timeout <= 60
			)
		) {
			return `${name} diagnostics require a bash tool timeout between 1 and 60 seconds. Run searches separately from builds and downloads.`;
		}
	}
	return undefined;
}
