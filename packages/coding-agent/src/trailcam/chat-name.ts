import type { SessionManager } from "../session/session-manager";

const FIRST_NAMES = (
	"Ada Alex Alma Amir Bea Ben Bob Carmen Clara Cleo Cora Diego Eli Ella Felix Finn Grace Hugo Iris Ivan " +
	"Jade Jo June Kai Leah Leo Luis Mae Margie Max Maya Mina Nico Nora Omar Oscar Pearl Priya Rosa Ruby Sam Tess Tom Vera"
).split(" ");

/** A new chat's name, like an explicit rename, stays put until the user changes it. */
export async function nameNewChat(manager: SessionManager): Promise<void> {
	if (manager.getSessionName()) return;
	await manager.setSessionName(FIRST_NAMES[Math.floor(Math.random() * FIRST_NAMES.length)]!, "user");
	// A chat can be reopened from History even before its first message. In-memory sessions stay in memory.
	await manager.ensureOnDisk();
}
