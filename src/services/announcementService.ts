import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  TextDisplayBuilder,
  type Client,
  type TextBasedChannel,
} from "discord.js";
import { formatTemplate } from "../utils/templates.js";
import { loadState, saveState } from "../utils/state.js";

const RED = 0xd92b2b;
export const SERIES_URL = "https://www.webtoons.com/en/thriller/school-bus-graveyard/list?title_no=2705";

export interface Comment {
  author: string;
  body: string;
  likes: number;
}

export interface Announcement {
  channelId: string;
  title: string;
  header: string;
  body: string;
  imageUrls: string[];
  imageFiles?: Array<{ name: string; data: Buffer; contentType: string }>;
  sourceUrl: string;
  sourceLabel: string;
  comments?: Comment[];
  thread?: boolean;
  secondaryUrl?: string;
  secondaryLabel?: string;
  allowedRoleIds?: string[];
}

function gallery(urls: string[]): MediaGalleryBuilder {
  const result = new MediaGalleryBuilder();
  result.addItems(...urls.slice(0, 3).map((url) => new MediaGalleryItemBuilder().setURL(url)));
  return result;
}

function feedContainer(
  data: Announcement,
  discussionUrl?: string,
  imageUrls: string[] = data.imageUrls,
): ContainerBuilder {
  const card = new ContainerBuilder()
    .setAccentColor(RED)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(data.header))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(data.body));
  if (imageUrls.length) card.addMediaGalleryComponents(gallery(imageUrls));
  const buttons = [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(data.sourceLabel).setURL(data.sourceUrl)];
  if (data.secondaryUrl && data.secondaryLabel) {
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(data.secondaryLabel).setURL(data.secondaryUrl));
  }
  if (discussionUrl) {
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("💬 Discussion").setURL(discussionUrl));
  }
  card.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons));
  return card;
}

export function commentCards(comments: Comment[], sourceUrl: string): ContainerBuilder[] {
  const safe = comments.slice(0, 30).filter((comment) => comment.author.trim() && comment.body.trim());
  const chunks: Comment[][] = [];
  let current: Comment[] = [];
  for (const comment of safe) {
    const candidate = [...current, comment];
    const body = candidate.map((item, index) =>
      `**${chunks.length * 15 + index + 1}. @${item.author.trim().slice(0, 50)}** • ❤️ \`${Math.max(0, item.likes)}\`\n*"${item.body.trim().slice(0, 150)}"*`).join("\n\n");
    if (current.length && (candidate.length > 15 || body.length > 3700)) {
      chunks.push(current);
      current = [comment];
    } else current = candidate;
  }
  if (current.length) chunks.push(current);
  return chunks.map((chunk, index) => {
    const offset = chunks.slice(0, index).reduce((sum, items) => sum + items.length, 0);
    const body = chunk.map((item, itemIndex) => {
      const author = item.author.trim().replace(/([*_`~|])/g, "\\$1").slice(0, 50);
      const text = item.body.trim().replace(/([*_`~|])/g, "\\$1").slice(0, 150);
      return `**${offset + itemIndex + 1}. @${author}** • ❤️ \`${Math.max(0, item.likes)}\`\n*"${text}"*`;
    }).join("\n\n");
    const card = new ContainerBuilder()
      .setAccentColor(RED)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`💬 **Top Comments #${offset + 1}–#${offset + chunk.length}**`))
      .addSeparatorComponents(new SeparatorBuilder())
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
    if (index === chunks.length - 1) {
      card.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("View All Comments").setURL(sourceUrl),
      ));
    }
    return card;
  });
}

function discussionThreadName(title: string): string {
  const prefix = "💬 Discussion: ";
  return `${prefix}${title.replace(/\s+/g, " ").slice(0, 90 - prefix.length).trimEnd()}`;
}

export async function sendAnnouncement(client: Client, data: Announcement): Promise<void> {
  const channel = await client.channels.fetch(data.channelId);
  if (!channel?.isTextBased() || !("send" in channel)) {
    throw new TypeError(`Configured update channel ${data.channelId} is not text-based.`);
  }
  const files = data.imageFiles?.map((file) => new AttachmentBuilder(file.data, { name: file.name })) ?? [];
  const sentMessage = await (channel as TextBasedChannel & { send: (options: object) => Promise<import("discord.js").Message> }).send({
    components: [feedContainer(data)],
    files,
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], roles: data.allowedRoleIds ?? [] },
  });
  if (!data.thread) return;
  try {
    if (!sentMessage.guildId) throw new TypeError(`Announcement ${sentMessage.id} is not in a guild.`);
    const thread = await sentMessage.startThread({
      name: discussionThreadName(data.title),
      autoArchiveDuration: 10080,
    });
    const state = await loadState();
    state.message_threads[sentMessage.id] = thread.id;
    await saveState(state);
    const attachments = [...sentMessage.attachments.values()];
    const imageUrls = data.imageUrls.flatMap((url) => {
      if (!url.startsWith("attachment://")) return [url];
      const filename = url.slice("attachment://".length);
      const attachment = attachments.find((item) => item.name === filename);
      if (!attachment) {
        console.warn(`Announcement media ${filename} has no uploaded attachment; omitting it from the edited container.`);
        return [];
      }
      return [attachment.url];
    });
    await sentMessage.edit({
      components: [feedContainer(data, `https://discord.com/channels/${sentMessage.guildId}/${thread.id}`, imageUrls)],
      attachments,
    });
    await thread.send("👃 *Fresh drop detected!* The trail's warm—bring your theories, phantom survival plans, and favorite panel reactions below. 🚌");
    for (const card of commentCards(data.comments ?? [], data.sourceUrl)) {
      await thread.send({ components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
    }
  } catch (error) {
    console.warn(`Announcement ${sentMessage.id} was posted, but its discussion thread could not be fully created:`, error);
  }
}

export async function webtoonHeader(title: string, roleId?: string): Promise<string> {
  const ping = roleId ? `🔔 <@&${roleId}> ` : "";
  return ping + await formatTemplate("webtoon", "header", { title });
}

export async function instagramHeader(caption: string, postedAt: string, roleId?: string): Promise<{ header: string; body: string }> {
  let text = caption.trim() || "(No caption)";
  if (text.length > 300) text = `${text.slice(0, 297).trimEnd()}...`;
  const roleMention = roleId ? `🔔 <@&${roleId}> ` : "";
  return {
    header: await formatTemplate("instagram", "header", { role_mention: roleMention }),
    body: await formatTemplate("instagram", "footer", { caption: text, posted_at: postedAt || "Unknown date" }),
  };
}
