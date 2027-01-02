import {
  Events,
  type Client,
  type GuildMember,
  type PartialGuildMember,
  type Message,
  type VoiceBasedChannel,
} from "discord.js";
import { readConfig } from "../config/env.js";
import { autocompleteActivityAsset, executeAdmin, editBotMessage, handleAdminModal, openMessageEditor } from "../commands/admin.js";
import { autocompleteUnban, executeModeration } from "../commands/moderation.js";
import { executeWhois, handleWhoisButton } from "../commands/public.js";
import { farewellMember, welcomeMember } from "../services/memberService.js";
import { recentLogTail, sendAdminAlert } from "../services/alertService.js";
import { getVoiceTarget, joinVoice, setVoiceTarget } from "../services/voiceService.js";
import { loadState, saveState } from "../utils/state.js";
import { hasOwnerRole } from "../utils/permissions.js";

let reconnectTask: Promise<void> | undefined;
let voiceChannelWasOccupied = false;
let lastVoiceAlertAt = 0;

function isUnknownThreadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === 10003 || code === 10008;
}

async function reconnectVoice(client: Client, targetId: string): Promise<void> {
  if (reconnectTask) return reconnectTask;
  reconnectTask = (async () => {
    let delay = 200;
    while (getVoiceTarget() === targetId && client.isReady()) {
      try {
        const channel = await client.channels.fetch(targetId);
        if (!channel?.isVoiceBased()) throw new TypeError(`Saved voice channel ${targetId} is not a voice channel.`);
        await joinVoice(channel as VoiceBasedChannel);
        console.info(`Rejoined voice channel ${targetId}.`);
        return;
      } catch (error) {
        console.error(`Voice reconnection to ${targetId} failed; retrying in ${delay}ms:`, error);
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 10_000);
      }
    }
  })().finally(() => { reconnectTask = undefined; });
  return reconnectTask;
}

async function editRepliedMessage(message: Message): Promise<void> {
  const config = readConfig(false);
  if (!message.guild || !hasOwnerRole(message.member as GuildMember, config)) {
    await message.reply({ content: "❌ Only bot owners can edit bot messages.", allowedMentions: { repliedUser: false } });
    return;
  }
  const match = message.content.match(/^!edit(?:\s+([\s\S]*))?$/i);
  const newText = match?.[1]?.trim();
  if (!newText) {
    await message.reply({ content: "⚠️ Reply to a bot message with `!edit <new text>`.", allowedMentions: { repliedUser: false } });
    return;
  }
  const targetId = message.reference?.messageId;
  if (!targetId) {
    await message.reply({ content: "⚠️ Reply to a bot message with `!edit <new text>`.", allowedMentions: { repliedUser: false } });
    return;
  }
  const target = await message.channel.messages.fetch(targetId);
  if (target.author.id !== message.client.user?.id) {
    await message.reply({ content: "❌ You can only edit messages sent by this bot.", allowedMentions: { repliedUser: false } });
    return;
  }
  await editBotMessage(target, newText);
  await message.delete().catch((error) => console.warn("Could not delete !edit command message:", error));
}

export function registerEvents(client: Client): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        if (interaction.commandName === "unban") await autocompleteUnban(interaction);
        else if (interaction.commandName === "admin" && interaction.options.getSubcommand() === "activity" && interaction.options.getFocused(true).name === "image_asset") await autocompleteActivityAsset(interaction);
        return;
      }
      if (interaction.isModalSubmit()) {
        await handleAdminModal(interaction);
        return;
      }
      if (interaction.isButton() && interaction.customId.startsWith("whois:")) {
        await handleWhoisButton(interaction);
        return;
      }
      if (interaction.isMessageContextMenuCommand()) {
        await openMessageEditor(interaction);
        return;
      }
      if (!interaction.isChatInputCommand()) return;
      if (interaction.commandName === "whois") {
        await executeWhois(interaction, client);
      } else if (["dm", "warn", "kick", "timeout", "ban", "unban"].includes(interaction.commandName)) {
        await executeModeration(interaction, client);
      } else {
        await executeAdmin(interaction, client, interaction.commandName);
      }
    } catch (error) {
      console.error(`Interaction ${interaction.id} failed:`, error);
      const response = { content: "❌ The command could not be completed. Check the bot logs.", ephemeral: true };
      if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) await interaction.followUp(response).catch((sendError) => console.error("Could not report interaction failure:", sendError));
        else await interaction.reply(response).catch((sendError) => console.error("Could not report interaction failure:", sendError));
      }
    }
  });

  client.on(Events.GuildMemberAdd, async (member) => {
    try {
      await welcomeMember(member);
    } catch (error) {
      console.error(`Welcome event failed for member ${member.id}:`, error);
    }
  });
  client.on(Events.GuildMemberRemove, async (member) => {
    try {
      await farewellMember(member as GuildMember | PartialGuildMember);
    } catch (error) {
      console.error(`Leave event failed for member ${member.id}:`, error);
    }
  });
  client.on(Events.VoiceStateUpdate, async (before, after) => {
    const target = getVoiceTarget();
    if (!target) return;
    if (after.id === client.user?.id) {
      if (after.channelId === target) return;
      if (before.channelId === target || after.channelId === null) {
        await reconnectVoice(client, target);
      }
      return;
    }
    if (after.channelId === target) {
      voiceChannelWasOccupied = true;
      return;
    }
    if (before.channelId === target && voiceChannelWasOccupied) {
      const remainingCount = before.channel?.members.filter((member) => member.id !== after.id).size ?? 0;
      if (remainingCount === 0) {
        voiceChannelWasOccupied = false;
        const now = Date.now();
        if (now - lastVoiceAlertAt >= 600_000) {
          lastVoiceAlertAt = now;
          const timestamp = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" });
          void sendAdminAlert(
            client,
            readConfig(false),
            "Voice channel reset",
            `**Timestamp:** ${timestamp} WIB\n\n**Recent bot logs:**\n${await recentLogTail()}`,
          ).catch((error) => console.error("Could not send voice channel alert:", error));
        }
      }
    }
  });
  client.on(Events.MessageDelete, async (message) => {
    const config = readConfig(false);
    if (message.channelId !== config.webtoonChannelId && message.channelId !== config.instagramChannelId) return;
    try {
      const state = await loadState();
      const savedThreadId = state.message_threads[message.id];
      try {
        const threadIds = [...new Set([savedThreadId, message.id].filter((id): id is string => Boolean(id)))];
        for (const threadId of threadIds) {
          try {
            const channel = await message.client.channels.fetch(threadId);
            if (channel?.isThread()) {
              await channel.delete();
              break;
            }
          } catch (error) {
            if (!isUnknownThreadError(error)) throw error;
          }
        }
      } finally {
        if (savedThreadId) {
          delete state.message_threads[message.id];
          await saveState(state);
        }
      }
    } catch (error) {
      console.warn(`Could not remove discussion thread for deleted message ${message.id}:`, error);
    }
  });
  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || !/^!edit(?:\s|$)/i.test(message.content)) return;
    try {
      await editRepliedMessage(message);
    } catch (error) {
      console.error(`!edit failed in channel ${message.channelId}:`, error);
      await message.reply({ content: "❌ Could not edit that message. Check the bot logs.", allowedMentions: { repliedUser: false } }).catch(() => undefined);
    }
  });
}

export async function persistVoiceTarget(channelId: string | undefined): Promise<void> {
  setVoiceTarget(channelId);
  const state = await loadState();
  if (channelId) state.target_voice_channel_id = channelId;
  else delete state.target_voice_channel_id;
  await saveState(state);
}
