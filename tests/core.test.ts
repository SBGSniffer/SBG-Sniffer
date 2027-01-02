import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { Events, type ButtonInteraction, type Client, type GuildMember, type Message } from "discord.js";
import type { Browser, LaunchOptions } from "playwright";
import { readConfig } from "../src/config/env.js";
import { commentCards, sendAnnouncement } from "../src/services/announcementService.js";
import { handleWhoisButton, whoisPanel } from "../src/commands/public.js";
import { inspectBanner, renderAnimatedMemberCard } from "../src/services/imageService.js";
import {
  fetchInstagramPostComments,
  fetchInstagramPostPreview,
  fetchInstagramPosts,
  fetchInstagramStories,
  filterNewerInstagramPosts,
  instagramCommentCard,
  selectInstagramStories,
  selectInstagramArchivePosts,
  type InstagramStory,
} from "../src/services/instagramService.js";
import { extractEpisodeId, scrapeEpisodes } from "../src/services/webtoonService.js";
import { registerEvents } from "../src/events/registerEvents.js";
import { hasAdminRole, hasOwnerRole } from "../src/utils/permissions.js";
import { loadState, saveState, STATE_FILE } from "../src/utils/state.js";
import sharp from "sharp";
import gifenc from "gifenc";

function webtoonEpisodePage(numbers: number[]): string {
  const items = numbers.map((number) =>
    `<li class="_episodeItem"><a href="/en/thriller/school-bus-graveyard/viewer?episode_no=${number + 100}"><span class="subj">Episode ${number}</span></a><span class="thmb"><img data-lazy-src="https://example.com/thumb-${number}.jpg"></span><span class="date">Jan 1</span></li>`
  ).join("");
  return `<ul id="_listUl">${items}</ul>`;
}

test("environment parsing accepts legacy and plural role ID names", () => {
  const previous = { ...process.env };
  try {
    process.env.DISCORD_BOT_TOKEN = "test-token";
    process.env.CHANNEL_WEBTOON_ID = "111";
    process.env.CHANNEL_IG_ID = "222";
    process.env.OWNER_ROLE_ID = "";
    process.env.OWNER_ROLE_IDS = "333, 444";
    process.env.ADMIN_ROLE_ID = "555";
    process.env.ADMIN_ROLE_IDS = "";
    process.env.BOT_ACTIVITY_STREAM_URL = "https://example.com/stream";
    process.env.IG_TARGET_USER_ID = "";
    const config = readConfig();
    assert.deepEqual(config.ownerRoleIds, ["333", "444"]);
    assert.deepEqual(config.adminRoleIds, ["555"]);
    assert.equal(config.botActivityStreamUrl, "https://example.com/stream");
    assert.equal(config.instagramTargetUserId, "3136841621");
    process.env.IG_TARGET_USER_ID = "7654321";
    assert.equal(readConfig().instagramTargetUserId, "7654321");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  }
});

test("owner and administrator role checks use configured role IDs", () => {
  const user = {
    roles: { cache: new Map([["owner-role", {}], ["staff-role", {}]]) },
  } as unknown as GuildMember;
  const config = {
    ownerRoleIds: ["owner-role"],
    adminRoleIds: ["staff-role"],
  } as ReturnType<typeof readConfig>;
  assert.equal(hasOwnerRole(user, config), true);
  assert.equal(hasAdminRole(user, config), true);
  assert.equal(hasOwnerRole({ roles: { cache: new Map() } } as unknown as GuildMember, config), false);
});

test("component comment snapshots split at 15 comments and retain the source link", () => {
  const comments = Array.from({ length: 16 }, (_, index) => ({
    author: `reader-${index}`,
    body: `comment ${index}`,
    likes: index,
  }));
  const cards = commentCards(comments, "https://example.com/comments");
  assert.equal(cards.length, 2);
  const rendered = cards.map((card) => JSON.stringify(card.toJSON())).join("\n");
  assert.match(rendered, /Top Comments #1–#15/);
  assert.match(rendered, /Top Comments #16–#16/);
  assert.match(rendered, /https:\/\/example\.com\/comments/);
});

test("Instagram comment snapshots cap at 15 and retain the permalink", () => {
  const comments = Array.from({ length: 16 }, (_, index) => ({
    author: `instagram-reader-${index}`,
    body: `Instagram comment ${index}`,
    likes: index,
  }));
  const card = instagramCommentCard(comments, "post1234");
  assert.ok(card);
  const rendered = JSON.stringify(card.toJSON());
  assert.match(rendered, /Top Comments #1–#15/);
  assert.match(rendered, /@instagram-reader-0/);
  assert.match(rendered, /@instagram-reader-14/);
  assert.doesNotMatch(rendered, /@instagram-reader-15/);
  assert.match(rendered, /https:\/\/www\.instagram\.com\/p\/post1234\//);
});

test("announcements start discussion threads from the sent message", async () => {
  let previousState: Buffer | undefined;
  try {
    previousState = await readFile(STATE_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let startThreadOptions: { name: string; autoArchiveDuration: number } | undefined;
  let editOptions: {
    components: Array<{ toJSON(): unknown }>;
    attachments: unknown[];
  } | undefined;
  let threadCreateCalls = 0;
  const sentMessageId = "123456789012345678";
  const attachment = {
    id: "existing-image",
    name: "cover.jpg",
    url: "https://cdn.discordapp.com/attachments/111/222/cover.jpg",
  };
  const threadMessages: unknown[] = [];
  let threadDeleteCalls = 0;
  const thread = {
    id: sentMessageId,
    send: async (message?: unknown) => { threadMessages.push(message); },
    delete: async () => { threadDeleteCalls += 1; },
  };
  const sentMessage = {
    id: sentMessageId,
    guildId: "987654321098765432",
    attachments: new Map([[attachment.id, attachment]]),
    startThread: async (options: { name: string; autoArchiveDuration: number }) => {
      startThreadOptions = options;
      return thread;
    },
    edit: async (options: {
      components: Array<{ toJSON(): unknown }>;
      attachments: unknown[];
    }) => { editOptions = options; },
  };
  const channel = {
    isTextBased: () => true,
    send: async () => sentMessage,
    threads: {
      create: async () => {
        threadCreateCalls += 1;
        throw new Error("Threads must be started from their announcement message.");
      },
    },
  };
  const client = {
    channels: { fetch: async () => channel },
  } as unknown as Client;
  const previousWebtoonChannel = process.env.CHANNEL_WEBTOON_ID;
  const previousInstagramChannel = process.env.CHANNEL_IG_ID;
  process.env.CHANNEL_WEBTOON_ID = "111";
  process.env.CHANNEL_IG_ID = "222";

  try {
    await sendAnnouncement(client, {
      channelId: "111",
      title: "Episode 42",
      header: "New episode",
      body: "Read the latest episode.",
      imageUrls: ["attachment://cover.jpg"],
      imageFiles: [{ name: "cover.jpg", data: Buffer.from("cover"), contentType: "image/jpeg" }],
      sourceUrl: "https://example.com/episode",
      sourceLabel: "Read",
      comments: [{ author: "reader", body: "Great episode!", likes: 4 }],
      thread: true,
    });

    assert.deepEqual(startThreadOptions, {
      name: "💬 Discussion: Episode 42",
      autoArchiveDuration: 10080,
    });
    assert.equal(thread.id, sentMessage.id);
    assert.equal(threadCreateCalls, 0);
    assert.ok(editOptions);
    const editedComponents = JSON.stringify(editOptions.components[0]?.toJSON());
    assert.match(editedComponents, /"label":"💬 Discussion"/);
    assert.match(editedComponents, /"style":5/);
    assert.match(editedComponents, /https:\/\/discord\.com\/channels\/987654321098765432\/123456789012345678/);
    assert.match(editedComponents, /https:\/\/cdn\.discordapp\.com\/attachments\/111\/222\/cover\.jpg/);
    assert.doesNotMatch(editedComponents, /attachment:\/\/cover\.jpg/);
    assert.deepEqual(editOptions.attachments, [attachment]);
    assert.equal(threadMessages.length, 2);
    assert.match(JSON.stringify(threadMessages[1]), /Top Comments #1–#1/);
    assert.match(JSON.stringify(threadMessages[1]), /https:\/\/example\.com\/episode/);
    assert.equal((await loadState()).message_threads[sentMessageId], thread.id);

    const listeners = new Map<string, (...args: unknown[]) => unknown>();
    const eventClient = {
      on(event: string, listener: (...args: unknown[]) => unknown) {
        listeners.set(event, listener);
        return this;
      },
      channels: {
        fetch: async (id: string) => {
          assert.equal(id, thread.id);
          return { isThread: () => true, delete: thread.delete };
        },
      },
    } as unknown as Client;
    registerEvents(eventClient);
    const deleteHandler = listeners.get(Events.MessageDelete);
    assert.ok(deleteHandler);
    await deleteHandler({
      id: sentMessageId,
      channelId: "111",
      client: eventClient,
    } as unknown as Message);
    assert.equal(threadDeleteCalls, 1);
    assert.equal((await loadState()).message_threads[sentMessageId], undefined);
  } finally {
    if (previousState) await writeFile(STATE_FILE, previousState);
    else {
      await unlink(STATE_FILE).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    if (previousWebtoonChannel === undefined) delete process.env.CHANNEL_WEBTOON_ID;
    else process.env.CHANNEL_WEBTOON_ID = previousWebtoonChannel;
    if (previousInstagramChannel === undefined) delete process.env.CHANNEL_IG_ID;
    else process.env.CHANNEL_IG_ID = previousInstagramChannel;
  }
});

test("WEBTOON episode IDs are extracted from episode links", () => {
  assert.equal(extractEpisodeId("https://www.webtoons.com/en/test/list?title_no=2705&episode_no=96"), "96");
  assert.equal(extractEpisodeId("https://www.webtoons.com/en/test/list?episode_no=12"), "12");
});

test("WEBTOON scraping stops when a page adds no new episode numbers", async () => {
  const pageEpisodes = [[36, 35], [33, 21], [20, 1], [20, 1]];
  const requestedPages: number[] = [];
  const originalFetch = globalThis.fetch;
  let firstPageAttempts = 0;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get("page"));
    requestedPages.push(page);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("referer"), "https://www.webtoons.com/");
    assert.match(headers.get("user-agent") ?? "", /Mozilla\/5\.0/);
    assert.ok(init?.signal instanceof AbortSignal);
    if (page === 1 && firstPageAttempts++ < 2) throw new TypeError("temporary network failure");
    return new Response(webtoonEpisodePage(pageEpisodes[page - 1] ?? []), { status: 200 });
  }) as typeof fetch;

  try {
    const episodes = await scrapeEpisodes();
    assert.deepEqual(requestedPages, [1, 1, 1, 2, 3, 4]);
    assert.deepEqual(episodes.map((episode) => episode.number), [1, 20, 21, 33, 35, 36]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WEBTOON scraping stops after page 15 even when every page is unique", async () => {
  const requestedPages: number[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const page = Number(new URL(String(input)).searchParams.get("page"));
    requestedPages.push(page);
    return new Response(webtoonEpisodePage([page]), { status: 200 });
  }) as typeof fetch;

  try {
    const episodes = await scrapeEpisodes();
    assert.deepEqual(requestedPages, Array.from({ length: 15 }, (_, index) => index + 1));
    assert.equal(episodes.length, 15);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Instagram uses Instaloader profile parsing and original preview requests", async () => {
  const originalFetch = globalThis.fetch;
  const previousSession = process.env.IG_SESSIONID;
  const previousCookie = process.env.IG_COOKIE;
  process.env.IG_SESSIONID = "123%3Atest-session";
  delete process.env.IG_COOKIE;
  let requests = 0;
  let oembedRequests = 0;
  const postPageRequests: string[] = [];
  const profileCookies = "sessionid=; mid=; ig_pr=1; ig_vw=1920; csrftoken=; s_network=; ds_user_id=";
  const post = (shortcode: string, caption: string, takenAt: number, isCarousel = false) => ({
    code: shortcode,
    shortcode,
    caption: { text: caption },
    taken_at: takenAt,
    owner: { id: "7654321" },
    image_versions2: { candidates: [{ url: `https://example.com/${shortcode}-embedded.jpg` }] },
    ...(isCarousel ? {
      carousel_media: [1, 2, 3].map((index) => ({
        media_type: 1,
        image_versions2: { candidates: [{ url: `https://example.com/${shortcode}-slide-${index}.jpg` }] },
      })),
    } : {}),
  });
  const metadataHtml = (shortcode: string) => `<script type="application/json">${JSON.stringify({
    __bbox: { result: { data: { xig_polaris_media: {
      if_not_gated_logged_out: post(
        shortcode,
        shortcode === "post1234" ? "Full caption from profile JSON" : "Reel caption from profile JSON",
        shortcode === "post1234" ? 1_700_000_000 : 1_700_000_100,
        shortcode === "reel4567",
      ),
    } } } },
  })}</script>`;
  const profileHtml = `<script type="application/json">${JSON.stringify({
    __bbox: { result: { data: { xig_user_by_username: {
      polaris_ordered_timeline_connection: {
        edges: [
          { node: { code: "post1234" } },
          { node: { code: "reel4567" } },
        ],
      },
    } } } },
  })}</script>`;
  globalThis.fetch = (async (input, init) => {
    requests += 1;
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.pathname === "/lilredbeany/") {
      assert.equal(url.toString(), "https://www.instagram.com/lilredbeany/");
      assert.match(headers.get("user-agent") ?? "", /Chrome\/142/);
      assert.equal(headers.get("accept"), "text/html");
      assert.equal(headers.get("sec-fetch-dest"), "document");
      assert.equal(headers.get("x-ig-app-id"), "936619743392459");
      assert.equal(headers.get("cookie"), profileCookies);
      return new Response(profileHtml, { status: 200 });
    }
    if (url.pathname === "/p/post1234/" && headers.get("cookie") === profileCookies) {
      assert.match(headers.get("user-agent") ?? "", /Chrome\/142/);
      return new Response(metadataHtml("post1234"), { status: 200 });
    }
    if (url.pathname === "/p/reel4567/" && headers.get("cookie") === profileCookies) {
      assert.match(headers.get("user-agent") ?? "", /Chrome\/142/);
      return new Response(metadataHtml("reel4567"), { status: 200 });
    }
    if (url.pathname === "/p/post1234/") {
      postPageRequests.push("post1234");
      assert.match(headers.get("user-agent") ?? "", /Chrome\/131/);
      assert.equal(headers.get("cookie"), "sessionid=123%3Atest-session");
      return new Response(`<meta property="og:image" content="https://example.com/post1234-highres.jpg">`, { status: 200 });
    }
    if (url.pathname === "/p/reel4567/") {
      postPageRequests.push("reel4567");
      assert.match(headers.get("user-agent") ?? "", /Chrome\/131/);
      assert.equal(headers.get("cookie"), "sessionid=123%3Atest-session");
      return new Response("<html></html>", { status: 200 });
    }
    if (url.pathname === "/api/v1/oembed/") {
      oembedRequests += 1;
      assert.equal(url.toString(), "https://www.instagram.com/api/v1/oembed/?url=https%3A%2F%2Fwww.instagram.com%2Fp%2Freel4567%2F");
      assert.match(headers.get("user-agent") ?? "", /Chrome\/131/);
      assert.equal(headers.get("cookie"), "sessionid=123%3Atest-session");
      return Response.json({ thumbnail_url: "https://example.com/reel4567-thumbnail.jpg" }, { status: 200 });
    }
    throw new Error(`Unexpected Instagram request: ${url}`);
  }) as typeof fetch;

  try {
    const posts = await fetchInstagramPosts(5);
    assert.equal(requests, 3);
    assert.equal(oembedRequests, 0);
    assert.deepEqual(postPageRequests, []);
    assert.equal(posts.find((post) => post.shortcode === "post1234")?.caption, "Full caption from profile JSON");
    assert.equal(posts.find((post) => post.shortcode === "post1234")?.imageUrls[0], "https://example.com/post1234-embedded.jpg");
    assert.equal(posts.find((post) => post.shortcode === "post1234")?.ownerId, "7654321");
    assert.equal(posts.find((post) => post.shortcode === "reel4567")?.caption, "Reel caption from profile JSON");
    assert.equal(posts.find((post) => post.shortcode === "reel4567")?.imageUrls[0], "https://example.com/reel4567-slide-1.jpg");
    assert.equal(await fetchInstagramPostPreview("post1234", process.env.IG_SESSIONID!), "https://example.com/post1234-highres.jpg");
    assert.equal(await fetchInstagramPostPreview("reel4567", process.env.IG_SESSIONID!), "https://example.com/reel4567-thumbnail.jpg");
    assert.equal(requests, 6);
    assert.equal(oembedRequests, 1);
    assert.deepEqual(postPageRequests, ["post1234", "reel4567"]);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSession === undefined) delete process.env.IG_SESSIONID;
    else process.env.IG_SESSIONID = previousSession;
    if (previousCookie === undefined) delete process.env.IG_COOKIE;
    else process.env.IG_COOKIE = previousCookie;
  }
});

test("Instagram comment JSON is recursively parsed and capped at 15", async () => {
  const originalFetch = globalThis.fetch;
  const previousSession = process.env.IG_SESSIONID;
  const previousCookie = process.env.IG_COOKIE;
  process.env.IG_SESSIONID = "123%3Atest-session";
  delete process.env.IG_COOKIE;
  let requests = 0;
  globalThis.fetch = (async (input, init) => {
    requests += 1;
    assert.equal(String(input), "https://www.instagram.com/p/post1234/?__a=1&__d=dis");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("cookie"), "sessionid=123%3Atest-session; ds_user_id=123");
    assert.equal(headers.get("x-csrftoken"), null);
    return Response.json({
      data: {
        edge_media_to_preview_comment: {
          edges: Array.from({ length: 20 }, (_, index) => ({
            node: {
              ...(index % 2 ? { user: { username: `reader-${index}` } } : { owner: { username: `reader-${index}` } }),
              text: `Comment ${index}`,
              ...(index % 2 ? { like_count: index } : { comment_like_count: index }),
            },
          })),
        },
      },
    });
  }) as typeof fetch;

  try {
    const comments = await fetchInstagramPostComments("post1234");
    assert.equal(requests, 1);
    assert.equal(comments.length, 15);
    assert.deepEqual(comments[0], { author: "reader-0", body: "Comment 0", likes: 0 });
    assert.deepEqual(comments[14], { author: "reader-14", body: "Comment 14", likes: 14 });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSession === undefined) delete process.env.IG_SESSIONID;
    else process.env.IG_SESSIONID = previousSession;
    if (previousCookie === undefined) delete process.env.IG_COOKIE;
    else process.env.IG_COOKIE = previousCookie;
  }
});

test("Instagram comment extraction falls back to HTML scripts and tolerates missing comments", async () => {
  const originalFetch = globalThis.fetch;
  const previousSession = process.env.IG_SESSIONID;
  const previousCookie = process.env.IG_COOKIE;
  delete process.env.IG_SESSIONID;
  process.env.IG_COOKIE = "sessionid=browser-session; csrftoken=csrf-token; ds_user_id=42";
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    requestedUrls.push(url.toString());
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("cookie"), process.env.IG_COOKIE);
    assert.equal(headers.get("x-csrftoken"), "csrf-token");
    if (url.search) return Response.json({ data: {} });
    if (url.pathname === "/p/reel4567/") {
      return new Response(`<script type="application/json">${JSON.stringify({
        data: {
          reels_media: [{
            comments: {
              edges: [{
                node: {
                  user: { username: "html-reader" },
                  text: "Comment from HTML payload",
                  comment_like_count: 9,
                },
              }],
            },
          }],
        },
      })}</script>`, { status: 200 });
    }
    return new Response("<html></html>", { status: 200 });
  }) as typeof fetch;

  try {
    const comments = await fetchInstagramPostComments("reel4567");
    assert.deepEqual(comments, [{
      author: "html-reader",
      body: "Comment from HTML payload",
      likes: 9,
    }]);
    assert.deepEqual(requestedUrls, [
      "https://www.instagram.com/p/reel4567/?__a=1&__d=dis",
      "https://www.instagram.com/p/reel4567/",
    ]);
    assert.deepEqual(await fetchInstagramPostComments("empty1234"), []);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousSession === undefined) delete process.env.IG_SESSIONID;
    else process.env.IG_SESSIONID = previousSession;
    if (previousCookie === undefined) delete process.env.IG_COOKIE;
    else process.env.IG_COOKIE = previousCookie;
  }
});

test("Instagram filters pinned posts older than the saved shortcode or timestamp", () => {
  const posts = [
    { shortcode: "A", caption: "Pinned", date: new Date(1_000), imageUrls: ["https://example.com/old.jpg"] },
    { shortcode: "B", caption: "Already sent", date: new Date(2_000), imageUrls: ["https://example.com/saved.jpg"] },
    { shortcode: "C", caption: "New", date: new Date(3_000), imageUrls: ["https://example.com/new.jpg"] },
  ];
  assert.deepEqual(filterNewerInstagramPosts(posts, "B").map((post) => post.shortcode), ["C"]);
  assert.deepEqual(filterNewerInstagramPosts(posts, "?", 2_000).map((post) => post.shortcode), ["C"]);
});

test("manual Instagram sync and latest modes can include seen posts", () => {
  const posts = [
    { shortcode: "A", caption: "Oldest", date: new Date(1_000), imageUrls: ["https://example.com/a.jpg"] },
    { shortcode: "B", caption: "Seen", date: new Date(2_000), imageUrls: ["https://example.com/b.jpg"] },
    { shortcode: "C", caption: "Newest", date: new Date(3_000), imageUrls: ["https://example.com/c.jpg"] },
  ];
  assert.deepEqual(
    selectInstagramArchivePosts(posts, "B", 2_000, { limit: 10, ignoreSeen: true }).map((post) => post.shortcode),
    ["A", "B", "C"],
  );
  assert.deepEqual(
    selectInstagramArchivePosts(posts, "B", 2_000, { limit: 10 }).map((post) => post.shortcode),
    ["C"],
  );
  assert.deepEqual(
    selectInstagramArchivePosts(posts, "C", 3_000, { latest: true }).map((post) => post.shortcode),
    [],
  );
  assert.deepEqual(
    selectInstagramArchivePosts(posts, "C", 3_000, { latest: true, ignoreSeen: true }).map((post) => post.shortcode),
    ["C"],
  );
});

test("Instagram Stories inject full cookies, collect GraphQL slides, and close Chromium", async () => {
  const previousCookie = process.env.IG_COOKIE;
  const previousSession = process.env.IG_SESSIONID;
  const fullCookie = "datr=datr-value; ig_did=device-id; mid=mid-value; csrftoken=browser-csrf; ds_user_id=12345; sessionid=browser-session; rur=rur-value";
  process.env.IG_COOKIE = fullCookie;
  process.env.IG_SESSIONID = "ignored-session";
  const embeddedStory = {
    id: "story-page_12345",
    pk: "story-page",
    taken_at: 1_700_000_100,
    expiring_at: Math.floor(Date.now() / 1_000) + 3_600,
    caption: { text: "From the Stories page" },
    image_versions2: { candidates: [
      { url: "https://example.com/story-small.jpg", width: 320, height: 568 },
      { url: "https://example.com/story-highres.jpg", width: 1080, height: 1920 },
    ] },
  };
  const videoStory = {
    id: "story-video_12345",
    pk: "story-video",
    taken_at: 1_700_000_200,
    expiring_at: Math.floor(Date.now() / 1_000) + 3_600,
    video_versions: [
      {
        url: "https://example.com/video-low.mp4",
        thumbnail_url: "https://example.com/video-low.jpg",
        width: 640,
        height: 1136,
        bitrate: 100,
      },
      {
        url: "https://example.com/video-high.mp4",
        thumbnail_url: "https://example.com/video-high.jpg",
        width: 1080,
        height: 1920,
        bitrate: 500,
      },
    ],
  };
  const thirdStory = {
    id: "story-third_12345",
    pk: "story-third",
    taken_at: 1_700_000_300,
    expiring_at: Math.floor(Date.now() / 1_000) + 3_600,
    image_versions2: { candidates: [{ url: "https://example.com/story-third.jpg", width: 720, height: 1280 }] },
  };
  let responseListener: ((response: {
    url(): string;
    headers(): Record<string, string>;
    json(): Promise<unknown>;
  }) => void) | undefined;
  let viewStoryClicked = false;
  let nextClicks = 0;
  let browserClosed = false;
  let navigationError = false;
  let browserCookies: Array<{ name: string; value: string; domain: string; httpOnly: boolean }> = [];
  const emitGraphQl = (payload: unknown): void => {
    responseListener?.({
      url: () => "https://www.instagram.com/graphql/query/?query_hash=stories",
      headers: () => ({ "content-type": "application/json" }),
      json: async () => payload,
    });
  };
  const makeLocator = (isVisible: () => boolean, click: () => void) => ({
    first: () => makeLocator(isVisible, click),
    isVisible: async () => isVisible(),
    click: async () => click(),
  });
  const page = {
    on: (event: string, listener: typeof responseListener) => {
      assert.equal(event, "response");
      responseListener = listener;
    },
    goto: async (url: string, options: { waitUntil: string; timeout: number }) => {
      assert.equal(url, "https://www.instagram.com/stories/lilredbeany/");
      assert.equal(options.waitUntil, "domcontentloaded");
      assert.equal(options.timeout, 60_000);
      if (navigationError) throw new Error("navigation failed");
    },
    waitForTimeout: async () => {},
    content: async () => `<script type="application/json">${JSON.stringify({
      relay_payload: { deeply: { nested: { reels_media: { items: [embeddedStory] } } } },
    })}</script>`,
    getByText: () => makeLocator(
      () => !viewStoryClicked,
      () => {
        viewStoryClicked = true;
        emitGraphQl({ data: { reels_media: [{ items: [embeddedStory, videoStory] }] } });
      },
    ),
    getByRole: () => makeLocator(
      () => viewStoryClicked && nextClicks < 2,
      () => {
        nextClicks += 1;
        emitGraphQl({ data: { user: { username: "lilredbeany", reels_media: { items: [nextClicks === 1 ? videoStory : thirdStory] } } } });
      },
    ),
    locator: () => makeLocator(() => false, () => {}),
  };
  const fakeBrowser = {
    newContext: async (options: { userAgent?: string }) => {
      assert.equal(options.userAgent, "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0");
      return {
        addCookies: async (cookies: Array<{ name: string; value: string; domain: string; httpOnly: boolean }>) => {
          browserCookies = cookies;
        },
        setExtraHTTPHeaders: async (headers: Record<string, string>) => {
          assert.equal(headers["x-csrftoken"], "browser-csrf");
          assert.equal(headers["x-ig-app-id"], "936619743392459");
          assert.equal(headers["x-asbd-id"], "359341");
          assert.equal(headers["x-requested-with"], "XMLHttpRequest");
          assert.equal(headers.Origin, "https://www.instagram.com");
        },
        newPage: async () => page,
      };
    },
    close: async () => {
      browserClosed = true;
    },
  };
  const launchBrowser = async (options: LaunchOptions): Promise<Browser> => {
    assert.equal(options.headless, true);
    assert.deepEqual(options.args, ["--no-sandbox", "--disable-setuid-sandbox"]);
    browserClosed = false;
    return fakeBrowser as unknown as Browser;
  };

  try {
    const pageStories = await fetchInstagramStories(launchBrowser);
    assert.equal(pageStories.length, 3);
    assert.equal(pageStories[0]?.id, "story-page_12345");
    assert.equal(pageStories[0]?.caption, "From the Stories page");
    assert.equal(pageStories[0]?.imageUrl, "https://example.com/story-highres.jpg");
    assert.equal(pageStories[1]?.id, "story-video_12345");
    assert.equal(pageStories[1]?.imageUrl, "https://example.com/video-high.jpg");
    assert.equal(pageStories[1]?.videoUrl, "https://example.com/video-high.mp4");
    assert.equal(pageStories[2]?.imageUrl, "https://example.com/story-third.jpg");
    assert.equal(pageStories[2]?.id, "story-third_12345");
    assert.equal(browserCookies.length, 7);
    assert.deepEqual(browserCookies.map((cookie) => cookie.name), [
      "datr", "ig_did", "mid", "csrftoken", "ds_user_id", "sessionid", "rur",
    ]);
    assert.ok(browserCookies.every((cookie) => cookie.domain === ".instagram.com"));
    assert.equal(browserCookies.find((cookie) => cookie.name === "sessionid")?.httpOnly, true);
    assert.equal(browserClosed, true);

    navigationError = true;
    await assert.rejects(fetchInstagramStories(launchBrowser), /navigation failed/);
    assert.equal(browserClosed, true);
  } finally {
    if (previousCookie === undefined) delete process.env.IG_COOKIE;
    else process.env.IG_COOKIE = previousCookie;
    if (previousSession === undefined) delete process.env.IG_SESSIONID;
    else process.env.IG_SESSIONID = previousSession;
  }
});

test("automatic Instagram story selection filters seen IDs while manual modes bypass them", () => {
  const stories: InstagramStory[] = [
    { id: "story-old", permalinkId: "old", caption: "Old", date: new Date(1_000) },
    { id: "story-new", permalinkId: "new", caption: "New", date: new Date(2_000) },
  ];
  assert.deepEqual(selectInstagramStories(stories, ["story-new", "story-old"]), []);
  assert.deepEqual(
    selectInstagramStories(stories, ["story-new", "story-old"], { latest: true, ignoreSeen: true }).map((story) => story.id),
    ["story-new"],
  );
  assert.deepEqual(
    selectInstagramStories(stories, ["story-new"], { ignoreSeen: true }).map((story) => story.id),
    ["story-old", "story-new"],
  );
});

test("WHOIS main row keeps three buttons and Red's reply includes its link", async () => {
  const previousWebtoonChannel = process.env.CHANNEL_WEBTOON_ID;
  const previousInstagramChannel = process.env.CHANNEL_IG_ID;
  process.env.CHANNEL_WEBTOON_ID = "111";
  process.env.CHANNEL_IG_ID = "222";
  try {
    const mainPanel = JSON.stringify(whoisPanel().toJSON());
    assert.equal((mainPanel.match(/"label":/g) ?? []).length, 3);
    assert.doesNotMatch(mainPanel, /Red's Corner/);

    let reply: unknown;
    const interaction = {
      customId: "whois:red:0",
      user: { id: "user-123" },
      reply: async (options: unknown) => { reply = options; },
    } as unknown as ButtonInteraction;
    await handleWhoisButton(interaction);
    assert.ok(reply);
    const redReply = JSON.stringify(reply);
    assert.match(redReply, /"ephemeral":true/);
    assert.match(redReply, /"label":"Red's Corner"/);
    assert.match(redReply, /"style":5/);
    assert.match(redReply, /https:\/\/redscorner\.art/);
  } finally {
    if (previousWebtoonChannel === undefined) delete process.env.CHANNEL_WEBTOON_ID;
    else process.env.CHANNEL_WEBTOON_ID = previousWebtoonChannel;
    if (previousInstagramChannel === undefined) delete process.env.CHANNEL_IG_ID;
    else process.env.CHANNEL_IG_ID = previousInstagramChannel;
  }
});

test("deleting update-channel messages fetches the matching thread and ignores unknown threads", async () => {
  const previousWebtoonChannel = process.env.CHANNEL_WEBTOON_ID;
  const previousInstagramChannel = process.env.CHANNEL_IG_ID;
  let previousState: Buffer | undefined;
  try {
    previousState = await readFile(STATE_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  process.env.CHANNEL_WEBTOON_ID = "111";
  process.env.CHANNEL_IG_ID = "222";
  const state = await loadState();
  state.message_threads["message-mapped"] = "webtoon-thread";
  state.message_threads["fallback-message"] = "missing";
  await saveState(state);
  const listeners = new Map<string, (...args: unknown[]) => unknown>();
  const fetchedIds: string[] = [];
  const deletedIds: string[] = [];
  const client = {
    on(event: string, listener: (...args: unknown[]) => unknown) {
      listeners.set(event, listener);
      return this;
    },
    channels: {
      async fetch(id: string) {
        fetchedIds.push(id);
        if (id === "missing" || id === "unmapped-missing") {
          throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
        }
        return {
          isThread: () => true,
          delete: async () => { deletedIds.push(id); },
        };
      },
    },
  } as unknown as Client;
  registerEvents(client);
  const handler = listeners.get(Events.MessageDelete);
  assert.ok(handler);

  try {
    for (const [id, channelId] of [
      ["message-mapped", "111"],
      ["instagram-thread", "222"],
      ["fallback-message", "111"],
      ["unmapped-missing", "111"],
    ]) {
      await handler({
        id,
        channelId,
        client,
        thread: { delete: () => { throw new Error("Should not use cached thread."); } },
        author: { id: "not-the-bot" },
      } as unknown as Message);
    }
    assert.deepEqual(fetchedIds, [
      "webtoon-thread",
      "instagram-thread",
      "missing",
      "fallback-message",
      "unmapped-missing",
    ]);
    assert.deepEqual(deletedIds, ["webtoon-thread", "instagram-thread", "fallback-message"]);
    const latestState = await loadState();
    assert.equal(latestState.message_threads["message-mapped"], undefined);
    assert.equal(latestState.message_threads["fallback-message"], undefined);
  } finally {
    if (previousState) await writeFile(STATE_FILE, previousState);
    else {
      await unlink(STATE_FILE).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    if (previousWebtoonChannel === undefined) delete process.env.CHANNEL_WEBTOON_ID;
    else process.env.CHANNEL_WEBTOON_ID = previousWebtoonChannel;
    if (previousInstagramChannel === undefined) delete process.env.CHANNEL_IG_ID;
    else process.env.CHANNEL_IG_ID = previousInstagramChannel;
  }
});

test("banner validation rejects a file extension that does not match image bytes", async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#d92b2b" } }).png().toBuffer();
  assert.deepEqual(await inspectBanner("welcome.png", png), { width: 8, height: 8 });
  await assert.rejects(inspectBanner("welcome.jpg", png), /contents do not match/);
});

test("animated member cards preserve multiple GIF frames", async () => {
  const encoder = gifenc.GIFEncoder();
  for (const color of [[220, 30, 30], [20, 30, 220]]) {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let index = 0; index < rgba.length; index += 4) {
      rgba[index] = color[0]!;
      rgba[index + 1] = color[1]!;
      rgba[index + 2] = color[2]!;
      rgba[index + 3] = 255;
    }
    const palette = gifenc.quantize(rgba, 256);
    encoder.writeFrame(gifenc.applyPalette(rgba, palette), 4, 4, { palette, delay: 100, repeat: 0 });
  }
  encoder.finish();
  const gif = Buffer.from(encoder.bytes());
  const avatar = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const result = await renderAnimatedMemberCard(gif, avatar, "member", 3, true);
  const metadata = await sharp(result, { animated: true }).metadata();
  assert.equal(metadata.format, "gif");
  assert.equal(metadata.pages, 2);
});

test("state loader retains existing tracker and runtime fields", async () => {
  const state = await loadState();
  assert.equal(typeof state.last_webtoon_id, "string");
  assert.equal(typeof state.last_ig_shortcode, "string");
  assert.ok(Array.isArray(state.seen_story_ids));
  assert.ok(state.message_threads && typeof state.message_threads === "object" && !Array.isArray(state.message_threads));
  assert.ok(state.activity_config === null || (
    typeof state.activity_config === "object" && !Array.isArray(state.activity_config)
  ));
});
