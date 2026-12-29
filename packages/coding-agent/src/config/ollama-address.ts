/**
 * `/login` → **Ollama (address)**: point omp at an Ollama server on this or
 * another machine. Asks for the address and an optional API key, checks that
 * `<address>/api/tags` answers, then saves the address as the `ollama`
 * provider in models.yml, so its models show in the model picker at once and
 * on every later launch. Nothing is saved when the server does not answer.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { OAuthPrompt } from "@thesiclab/trailcam-ai/oauth/types";
import { LoginCancelledError } from "@thesiclab/trailcam-ai/error";
import { errorMessage, isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { type Document, isMap, isScalar, parseDocument } from "yaml";
import { writeFileAtomically } from "../utils/atomic-file";
import { getImplicitOllamaBaseUrl, normalizeOllamaHostEnv } from "./model-discovery";

/** The login id the address flow answers for. */
export const OLLAMA_PROVIDER_ID = "ollama";

/** How long the server gets to answer `/api/tags`. */
const PROBE_TIMEOUT_MS = 10_000;

/** What the flow asks of its host: the dialog's prompts and progress line. */
export interface OllamaAddressHost {
	onPrompt(prompt: OAuthPrompt): Promise<string>;
	onProgress?(message: string): void;
	signal?: AbortSignal;
}

/** A saved Ollama address and the models it served. */
export interface OllamaAddress {
	readonly baseUrl: string;
	readonly models: readonly string[];
	readonly configPath: string;
}

/**
 * Ask for the Ollama address and key, check the server, save the address to
 * the models.yml at `configPath`.
 *
 * @throws LoginCancelledError on an empty address; an Error, with nothing
 * saved, when the address is invalid or the server does not answer like Ollama.
 */
export async function connectOllamaAddress(configPath: string, host: OllamaAddressHost): Promise<OllamaAddress> {
	const current = (await savedOllamaAddress(configPath)) ?? getImplicitOllamaBaseUrl();
	const answer = (
		await host.onPrompt({ message: "Ollama address (leave empty to cancel)", placeholder: current, allowEmpty: true })
	).trim();
	if (!answer) throw new LoginCancelledError("Ollama setup cancelled");
	const baseUrl = normalizeOllamaHostEnv(answer);
	if (!baseUrl) throw new Error(`"${answer}" is not an address; use host, host:port or http://host:port`);
	const apiKey = (
		await host.onPrompt({
			message: "API key, only if a proxy in front of Ollama needs one (leave empty for none)",
			secret: true,
			allowEmpty: true,
		})
	).trim();
	host.onProgress?.(`Checking ${baseUrl}/api/tags…`);
	const models = await listOllamaModels(baseUrl, apiKey, host.signal);
	await saveOllamaAddress(configPath, baseUrl, apiKey);
	return { baseUrl, models, configPath };
}

/** One line a host shows after a saved address. */
export interface OllamaAddressLine {
	readonly tone: "success" | "dim";
	readonly text: string;
}

/** The lines a host shows after a saved address: where, what it serves, where it was saved. */
export function ollamaAddressLines(result: OllamaAddress): OllamaAddressLine[] {
	const count = result.models.length;
	return [
		{
			tone: "success",
			text: `Ollama at ${result.baseUrl} answered with ${count} model${count === 1 ? "" : "s"}`,
		},
		...(count > 0 ? [{ tone: "dim" as const, text: result.models.join(", ") }] : []),
		{ tone: "dim", text: `Address saved to ${result.configPath}` },
	];
}

/** The `ollama` provider's `baseUrl` in the models.yml at `configPath`, if one is set. */
async function savedOllamaAddress(configPath: string): Promise<string | undefined> {
	const source = await readSource(configPath);
	const value = parseDocument(source).getIn(["providers", OLLAMA_PROVIDER_ID, "baseUrl"]);
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Model ids `<baseUrl>/api/tags` lists. */
async function listOllamaModels(baseUrl: string, apiKey: string, signal: AbortSignal | undefined): Promise<string[]> {
	const url = `${baseUrl}/api/tags`;
	const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(url, {
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		const reason = timeout.aborted ? `no answer in ${PROBE_TIMEOUT_MS / 1000}s` : errorMessage(error);
		throw new Error(`Ollama at ${baseUrl} did not answer (${reason}); nothing was saved`);
	}
	if (!response.ok) {
		const hint = response.status === 401 || response.status === 403 ? ", check the API key" : "";
		throw new Error(`Ollama at ${baseUrl} answered HTTP ${response.status}${hint}; nothing was saved`);
	}
	const body: unknown = await response.json().catch(() => undefined);
	if (!isRecord(body) || !Array.isArray(body.models)) {
		throw new Error(`${url} did not answer like Ollama (no model list); nothing was saved`);
	}
	return body.models.flatMap(item => {
		if (!isRecord(item)) return [];
		const id = (typeof item.model === "string" && item.model) || (typeof item.name === "string" && item.name);
		return id ? [id] : [];
	});
}

/**
 * Save `baseUrl` as `providers.ollama` in the models.yml at `configPath`,
 * keeping the file's comments and any other settings of the provider. The key,
 * when given, is sent as the `Authorization` header; without one that header
 * is removed, so the file always matches the address just checked.
 */
async function saveOllamaAddress(configPath: string, baseUrl: string, apiKey: string): Promise<void> {
	const source = await readSource(configPath);
	const doc = parseDocument(source);
	const [parseError] = doc.errors;
	if (parseError) throw new Error(`${configPath}: ${parseError.message}`);
	const entry = ["providers", OLLAMA_PROVIDER_ID];
	clearNull(doc, ["providers"]);
	clearNull(doc, entry);
	doc.setIn([...entry, "baseUrl"], baseUrl);
	if (!doc.hasIn([...entry, "api"])) doc.setIn([...entry, "api"], "openai-responses");
	doc.setIn([...entry, "auth"], "none");
	if (!doc.hasIn([...entry, "discovery"])) doc.setIn([...entry, "discovery"], doc.createNode({ type: "ollama" }));
	const headers = [...entry, "headers"];
	if (apiKey) {
		clearNull(doc, headers);
		doc.setIn([...headers, "Authorization"], `Bearer ${apiKey}`);
	} else if (doc.hasIn([...headers, "Authorization"])) {
		doc.deleteIn([...headers, "Authorization"]);
		const rest = doc.getIn(headers);
		if (isMap(rest) && rest.items.length === 0) doc.deleteIn(headers);
	}
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await writeFileAtomically(configPath, doc.toString());
}

/** A bare `key:` holds null, which `setIn` cannot descend into: make it an empty map. */
function clearNull(doc: Document, keys: string[]): void {
	const node = doc.getIn(keys, true);
	if (doc.hasIn(keys) && (node === null || (isScalar(node) && node.value === null))) {
		doc.setIn(keys, doc.createNode({}));
	}
}

async function readSource(configPath: string): Promise<string> {
	try {
		return await Bun.file(configPath).text();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}
