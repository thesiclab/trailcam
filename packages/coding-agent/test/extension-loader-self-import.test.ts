import { expect, it } from "bun:test";
import * as path from "node:path";
import * as PiCodingAgent from "@thesiclab/trailcam-coding-agent";
import { loadCustomCommands } from "@thesiclab/trailcam-coding-agent/extensibility/custom-commands/loader";
import { loadCustomTools } from "@thesiclab/trailcam-coding-agent/extensibility/custom-tools/loader";
import { loadExtensions } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { TempDir } from "@thesiclab/trailcam-utils";

declare global {
	var __ompHostPiForLoaderIdentityTest: typeof PiCodingAgent | undefined;
}

it("passes the in-process host pi module through every loader API", async () => {
	using project = TempDir.createSync("loader-host-runtime-");
	const cwd = project.path();
	const agentDir = path.join(cwd, "agent");
	async function writeModule(file: string, body: string) {
		const modulePath = project.join(file);
		await Bun.write(
			modulePath,
			`export default function(api) {
			if (api.pi !== globalThis.__ompHostPiForLoaderIdentityTest) throw new Error("injected pi is not the host module");
			${body}
		}`,
		);
		return modulePath;
	}

	// Bun caches directory entries; write everything before the first loader runs.
	const [extension, tool, command] = await Promise.all([
		writeModule("extension.ts", 'api.registerCommand("identity", { handler: async () => {} });'),
		writeModule(
			"tool.ts",
			`return {
			name: "identity_tool", label: "Identity Tool", description: "Identity test",
			parameters: api.zod.object({}), execute: async () => ({ content: [] }),
		};`,
		),
		writeModule(
			"agent/commands/identity/index.ts",
			'return { name: "identity_command", description: "Identity test", execute: () => "ok" };',
		),
	]);

	globalThis.__ompHostPiForLoaderIdentityTest = PiCodingAgent;
	try {
		const extensions = await loadExtensions([extension], cwd);
		expect(extensions.errors).toEqual([]);
		expect(extensions.extensions[0]?.commands.has("identity")).toBe(true);

		const tools = await loadCustomTools([{ path: tool }], cwd, []);
		expect(tools.errors).toEqual([]);
		expect(tools.tools.map(tool => tool.tool.name)).toEqual(["identity_tool"]);

		const commands = await loadCustomCommands({ cwd, agentDir });
		expect(commands.errors.filter(error => error.path === command)).toEqual([]);
		expect(commands.commands.some(command => command.command.name === "identity_command")).toBe(true);
	} finally {
		globalThis.__ompHostPiForLoaderIdentityTest = undefined;
	}
});
