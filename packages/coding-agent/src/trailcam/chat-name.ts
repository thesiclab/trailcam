import { NEW_CHAT_NAME_TRIGGER } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";

const FIRST_NAMES = (
	"Ada Alex Alma Amir Bea Ben Bob Carmen Clara Cleo Cora Diego Eli Ella Felix Finn Grace Hugo Iris Ivan " +
	"Jade Jo June Kai Leah Leo Luis Mae Margie Max Maya Mina Nico Nora Omar Oscar Pearl Priya Rosa Ruby Sam Tess Tom Vera"
).split(" ");

export function randomChatName(): string {
	return FIRST_NAMES[Math.floor(Math.random() * FIRST_NAMES.length)]!;
}

/** A new chat's name, like an explicit rename, stays put until the user changes it. */
export async function nameNewChat(manager: SessionManager): Promise<void> {
	if (manager.getSessionName()) return;
	await manager.setSessionName(randomChatName(), "user", NEW_CHAT_NAME_TRIGGER);
}
