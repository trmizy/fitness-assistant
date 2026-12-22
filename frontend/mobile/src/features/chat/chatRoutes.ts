import { useWorkspace, type Workspace } from "../../theme/workspace";

/**
 * Where the chat screens live for a workspace. A trainer opening a chat from the PT workspace used to land on
 * `/client/messages`, which swaps the whole tab bar for the client's (seen 22/12). The same screens are mounted
 * under `/pt/messages` too (app/pt/messages/*), so a PT stays in the PT workspace; everyone else uses the client's.
 */
export const chatBasePath = (workspace: Workspace): "/pt/messages" | "/client/messages" => (workspace === "pt" ? "/pt/messages" : "/client/messages");

export const useChatBase = () => chatBasePath(useWorkspace());
