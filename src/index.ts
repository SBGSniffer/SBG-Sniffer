import {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
} from "discord.js";
import { readConfig } from "./config/env.js";
import { slashCommands, editMessageContext } from "./commands/index.js";
import { registerReadyEvent } from "./events/ready.js";
import { registerEvents } from "./events/registerEvents.js";
import { configureLogging } from "./utils/logger.js";

configureLogging();

export const client = new Client({
  partials: [Partials.Message, Partials.Channel],
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ],
});

async function syncCommands(): Promise<void> {
  const application = await client.application?.fetch();
  if (!application) throw new Error("Discord application could not be fetched.");
  const rest = new REST({ version: "10" }).setToken(readConfig().token);
  await rest.put(Routes.applicationCommands(application.id), {
    body: [...slashCommands, editMessageContext],
  });
}

registerEvents(client);
registerReadyEvent(client);
client.once("ready", () => {
  void syncCommands().catch((error) => console.error("Could not synchronize slash commands:", error));
});

const config = readConfig();
client.login(config.token).catch((error) => {
  console.error("Discord login failed:", error);
  process.exitCode = 1;
});
