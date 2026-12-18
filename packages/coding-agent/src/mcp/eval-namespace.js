// Installs one MCP eval namespace; `eval-namespaces.ts` appends the `{ name, methods, groups }` spec call.
// Each method runs its session tool through the `__mcp__` bridge op, which applies the tool's own
<<<<<<< 1c25726473053d28fb46a1b0a2841e7dbad70df1
// approval, maps its content to a value, and throws on a tool error.
spec => {
	const namespace = {};
	for (const method in spec.methods) {
		const tool = spec.methods[method];
		const label = `${spec.name}.${method}`;
		namespace[method] = args => globalThis.__omp_call_tool__("__mcp__", { tool, label, args: args ?? {} });
=======
// approval, maps its content to a value, and throws on a tool error. Groups nest as `<ns>.<group>.<method>`.
(spec => {
	const bind = (target, methods, scope) => {
		for (const method in methods) {
			const tool = methods[method];
			const label = `${scope}.${method}`;
			target[method] = args => globalThis.__omp_call_tool__("__mcp__", { tool, label, args: args ?? {} });
		}
		return target;
	};
	const namespace = bind({}, spec.methods, spec.name);
	for (const group in spec.groups ?? {}) {
		namespace[group] = Object.freeze(bind({}, spec.groups[group], `${spec.name}.${group}`));
>>>>>>> e3b95344b3f24c7bbe42c9e482b05419cd337a00
	}
	globalThis[spec.name] = Object.freeze(namespace);
};
