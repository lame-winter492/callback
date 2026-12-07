// Finds your messages or reactions, then removes them one at a time.
import { DiscordError, StoppedError } from './discord.js';
import { matches, messageTypes, msFromSnowflake, snowflakeFromMs } from './filters.js';

// Discord refuses to delete these system message types (calls, renames, etc).
const UNDELETABLE = new Set([1, 2, 3, 4, 5, 14, 15, 16, 17, 21]);
// Guild channel types that hold messages directly: text, voice, announcement, stage.
const TEXT_CHANNELS = new Set([0, 2, 5, 13]);

const CODE = {
  unknownChannel: 10003,
  unknownMessage: 10008,
  missingAccess: 50001,
  archivedThread: 50083,
};

const survivable = (error) => error instanceof DiscordError && !error.fatal;

function toItem(message, target, channelName) {
  return {
    key: `${message.channel_id}/${message.id}`,
    id: message.id,
    channelId: message.channel_id,
    where: channelName(message.channel_id) ?? target.name,
    timestamp: msFromSnowflake(message.id),
    content: message.content ?? '',
    attachments: (message.attachments ?? []).map((a) => ({ filename: a.filename, url: a.url })),
    types: messageTypes(message),
    type: message.type ?? 0,
  };
}

async function* searchPages(ctx, target, userId, filters) {
  const { client, signal, delays } = ctx;
  const minId = filters.minMs !== null ? snowflakeFromMs(filters.minMs) : null;
  let maxId = filters.maxMs !== null ? snowflakeFromMs(filters.maxMs) : null;
  const base = target.guildId ? `/guilds/${target.guildId}` : `/channels/${target.channelId}`;

  // Page by max_id rather than offset: no offset ceiling, and no skips if messages vanish.
  while (true) {
    const result = await client.request('GET', `${base}/messages/search`, {
      signal,
      query: {
        author_id: userId,
        channel_id: target.guildId ? target.channelId : null,
        include_nsfw: target.guildId ? 'true' : null,
        min_id: minId,
        max_id: maxId,
        sort_by: 'timestamp',
        sort_order: 'desc',
      },
    });
    const hits = (result?.messages ?? [])
      .map((group) => group.find((m) => m.hit) ?? group[0])
      .filter(Boolean);
    if (!hits.length) return;

    const oldest = hits.reduce((min, m) => (BigInt(m.id) < min ? BigInt(m.id) : min), BigInt(hits[0].id));
    if (maxId !== null && oldest >= BigInt(maxId)) return; // no progress, avoid looping
    yield hits;
    maxId = oldest.toString();
    await client.sleep(delays.search, signal);
  }
}

async function* historyPages(ctx, channelId, filters) {
  const { client, signal, delays } = ctx;
  let before = filters.maxMs !== null ? snowflakeFromMs(filters.maxMs) : null;
  while (true) {
    const page = await client.request('GET', `/channels/${channelId}/messages`, {
      signal,
      query: { limit: 100, before },
    });
    if (!page?.length) return;
    yield page;
    before = page[page.length - 1].id;
    if (page.length < 100) return;
    if (filters.minMs !== null && msFromSnowflake(before) < filters.minMs) return;
    await client.sleep(delays.history, signal);
  }
}

/**
 * @param ctx    { client, signal, delays, log, progress }
 * @param plan   { mode: 'messages'|'reactions', userId, targets, filters, deep, found }
 * Results are pushed into plan.found as they arrive, so a stopped scan keeps them.
 */
export async function scan(ctx, { mode, userId, targets, filters, deep, found }) {
  const { client, signal, log, progress } = ctx;
  const seen = new Set();
  const add = (item) => {
    if (seen.has(item.key)) return;
    seen.add(item.key);
    found.push(item);
    progress.found = found.length;
  };
  const guildChannels = new Map();
  const names = new Map();
  const channelName = (id) => names.get(id);

  const loadGuild = async (guildId) => {
    if (!guildChannels.has(guildId)) {
      const channels = await client.request('GET', `/guilds/${guildId}/channels`, { signal });
      guildChannels.set(guildId, channels);
      for (const channel of channels) names.set(channel.id, `#${channel.name}`);
    }
    return guildChannels.get(guildId);
  };

  const useHistory = mode === 'reactions' || deep;
  progress.total = targets.length;

  for (const target of targets) {
    progress.current = target.name;
    try {
      if (target.guildId) await loadGuild(target.guildId);

      if (useHistory) {
        const channelIds = target.channelId
          ? [target.channelId]
          : guildChannels.get(target.guildId).filter((c) => TEXT_CHANNELS.has(c.type)).map((c) => c.id);

        for (const channelId of channelIds) {
          try {
            for await (const page of historyPages(ctx, channelId, filters)) {
              for (const message of page) {
                progress.scanned++;
                message.channel_id ??= channelId;
                if (mode === 'reactions') {
                  if (!matches(message, { ...filters, skipPinned: false })) continue;
                  for (const reaction of message.reactions ?? []) {
                    if (!reaction.me) continue;
                    const { id, name } = reaction.emoji;
                    const emoji = id ? `${name}:${id}` : name;
                    const item = toItem(message, target, channelName);
                    add({ ...item, key: `${item.key}/${emoji}`, emoji, emojiName: id ? `:${name}:` : name });
                  }
                } else if (
                  message.author?.id === userId &&
                  !UNDELETABLE.has(message.type) &&
                  matches(message, filters)
                ) {
                  add(toItem(message, target, channelName));
                }
              }
            }
          } catch (error) {
            if (!survivable(error)) throw error;
            log(`Skipped ${channelName(channelId) ?? target.name}: ${error.message}`);
          }
        }
      } else {
        for await (const hits of searchPages(ctx, target, userId, filters)) {
          for (const message of hits) {
            progress.scanned++;
            // Only ever your own messages, whatever the search returned.
            if (message.author?.id !== userId || UNDELETABLE.has(message.type)) continue;
            if (matches(message, filters)) add(toItem(message, target, channelName));
          }
        }
      }
    } catch (error) {
      if (!survivable(error)) throw error;
      log(`Skipped ${target.name}: ${error.message}`);
    }
    progress.done++;
  }
}

/** Matches messages imported from a Discord data package against the filters. */
export function scanPackage(channels, filters, channelIds, found) {
  const wanted = new Set(channelIds);
  for (const channel of channels) {
    if (!wanted.has(channel.id)) continue;
    for (const message of channel.messages) {
      if (!matches(message, filters)) continue;
      found.push(toItem(message, { name: channel.name }, () => channel.name));
    }
  }
  found.sort((a, b) => b.timestamp - a.timestamp);
}

async function removeOne(ctx, item, mode, overwrite) {
  const { client, signal, delays, log } = ctx;
  const path = `/channels/${item.channelId}/messages/${item.id}`;

  if (mode === 'reactions') {
    await client.request('DELETE', `${path}/reactions/${encodeURIComponent(item.emoji)}/@me`, { signal });
    return;
  }

  if (overwrite && item.content && (item.type === 0 || item.type === 19)) {
    try {
      await client.request('PATCH', path, { body: { content: overwrite }, signal });
    } catch (error) {
      if (!survivable(error) || error.code === CODE.archivedThread) throw error;
      log(`Could not overwrite a message in ${item.where}, deleting it anyway: ${error.message}`);
    }
    await client.sleep(delays.delete, signal);
  }
  await client.request('DELETE', path, { signal });
}

/**
 * @param ctx  { client, signal, delays, log, progress }
 * @param plan { mode, items, overwrite, onRemoved }
 */
export async function remove(ctx, { mode, items, overwrite, onRemoved }) {
  const { client, signal, delays, log, progress } = ctx;
  const deadChannels = new Set();
  const reopened = new Set();
  progress.total = items.length;

  for (const item of items) {
    if (signal.aborted) throw new StoppedError();
    progress.current = item.where;

    if (deadChannels.has(item.channelId)) {
      progress.skipped++;
      progress.done++;
      continue;
    }

    try {
      try {
        await removeOne(ctx, item, mode, overwrite);
      } catch (error) {
        if (error.code !== CODE.archivedThread || reopened.has(item.channelId)) throw error;
        reopened.add(item.channelId);
        await client.request('PATCH', `/channels/${item.channelId}`, { body: { archived: false }, signal });
        await removeOne(ctx, item, mode, overwrite);
      }
      progress.removed++;
      onRemoved?.(item);
    } catch (error) {
      if (!survivable(error)) throw error;
      if (error.code === CODE.unknownMessage) {
        progress.removed++; // already gone
        onRemoved?.(item);
      } else if (error.code === CODE.unknownChannel || error.code === CODE.missingAccess) {
        deadChannels.add(item.channelId);
        progress.skipped++;
        log(`No access to ${item.where}, skipping its remaining messages.`);
      } else {
        progress.failed++;
        log(`Failed in ${item.where}: ${error.message}`);
      }
    }

    progress.done++;
    await client.sleep(delays.delete, signal);
  }
}
