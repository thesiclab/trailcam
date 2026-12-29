/* oxlint-disable eslint/no-template-curly-in-string -- The cases quote source code. */
import { expect, test } from "bun:test";
import { renameText } from "../rename-packages";

const OLD = `@${"oh-my-pi"}`;

test.each([
	[`from "${OLD}/pi-ai/oauth"`, 'from "@thesiclab/trailcam-ai/oauth"'],
	[`${OLD}/pi-agent-core ${OLD}/pi-agent`, "@thesiclab/trailcam-agent-core @thesiclab/trailcam-agent-core"],
	[`${OLD}/omp-stats ${OLD}/omptype/zod`, "@thesiclab/trailcam-stats @thesiclab/trailcam-omptype/zod"],
	[`\`${OLD}/pi-natives-\${tag}\``, "`@thesiclab/trailcam-natives-${tag}`"],
	[`/^${OLD}\\/pi-utils$/`, "/^@thesiclab\\/trailcam-utils$/"],
	[`"node_modules\\\\${OLD}\\\\pi-natives"`, '"node_modules\\\\@thesiclab\\\\trailcam-natives"'],
	[`${OLD}%2fpi-coding-agent`, "@thesiclab%2ftrailcam-coding-agent"],
	[`"${OLD}", "pi-coding-agent"`, '"@thesiclab", "trailcam-coding-agent"'],
	[`${OLD}/* ${OLD}/pi-* ${OLD}:registry`, "@thesiclab/* @thesiclab/trailcam-* @thesiclab:registry"],
	["github.com/can1357/oh-my-pi pi-ai omp-stats", "github.com/can1357/oh-my-pi pi-ai omp-stats"],
])("renames %s", (text, expected) => {
	expect(renameText(text)).toBe(expected);
	expect(renameText(expected)).toBe(expected);
});
