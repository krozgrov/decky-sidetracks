/**
 * Podcast RSS parsing, done in the Steam client's browser engine (DOMParser)
 * because Decky's bundled Python has no XML modules.
 */
import type { Episode, Feed } from "./backend";
import { MAX_URL_CHARS } from "./urlPolicy";

const NS_ITUNES = "http://www.itunes.com/dtds/podcast-1.0.dtd";

function child(el: Element, name: string): Element | undefined {
  return Array.from(el.children).find((c) => c.localName === name && !c.namespaceURI);
}

function itunes(el: Element, name: string): Element | undefined {
  return Array.from(el.children).find((c) => c.localName === name && c.namespaceURI === NS_ITUNES);
}

const text = (el?: Element) => (el?.textContent ?? "").trim();

/**
 * Longest title and episode id taken from a feed. Both are sent to the backend, and Decky drops its
 * connection for every plugin when one message reaches 4 MiB, then resends it on each reconnect.
 */
const MAX_TITLE = 500;
const MAX_GUID = 1024;

const title = (el?: Element) => text(el).slice(0, MAX_TITLE);
/** An address, or "" when it's too long to be a real one. */
const address = (raw?: string | null) => (raw && raw.length <= MAX_URL_CHARS ? raw : "");

/** Feed text often contains escaped HTML; reduce it to plain text. */
export function plainText(html: string, limit = 600): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const t = (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
  return t.length > limit ? t.slice(0, limit) + "…" : t;
}

/** itunes:duration may be seconds, MM:SS or HH:MM:SS. */
export function parseDuration(raw: string): number {
  if (!raw.trim()) return 0;
  const parts = raw.trim().split(":").map((p) => parseInt(p, 10));
  if (parts.some((p) => isNaN(p))) return 0;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/**
 * Episodes newest or oldest first. Goes by date when every episode has one; otherwise the feed's
 * own order counts, which is newest first by convention.
 */
export function orderEpisodes(episodes: Episode[], oldestFirst: boolean): Episode[] {
  const ordered = [...episodes];
  if (ordered.every((e) => e.published)) ordered.sort((a, b) => b.published - a.published);
  return oldestFirst ? ordered.reverse() : ordered;
}

/** Reads every episode in the feed. */
export function parseFeed(xml: string): Feed {
  // Untrusted input: refuse DTDs (entity-expansion / external-entity tricks).
  // Real podcast feeds never declare one.
  if (/<!DOCTYPE/i.test(xml.slice(0, 4096)) || /<!ENTITY/i.test(xml)) {
    throw new Error("Feed contains a DTD, refusing to parse");
  }
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("Could not read this podcast feed");
  const channel = doc.documentElement.localName === "rss" ? child(doc.documentElement, "channel") : undefined;
  if (!channel) throw new Error("Not an RSS podcast feed");

  const channelArt =
    address(itunes(channel, "image")?.getAttribute("href")) || address(text(child(child(channel, "image") ?? channel, "url")));

  const episodes: Episode[] = [];
  for (const item of Array.from(channel.children)) {
    if (item.localName !== "item" || item.namespaceURI) continue;
    const enclosure = child(item, "enclosure");
    const url = address(enclosure?.getAttribute("url"));
    if (!url) continue;
    const guid = text(child(item, "guid"));
    const published = Date.parse(text(child(item, "pubDate")));
    episodes.push({
      // Not cut short when too long: two episodes could end up with the same id.
      guid: guid && guid.length <= MAX_GUID ? guid : url,
      title: title(child(item, "title")) || "Untitled",
      url,
      mime: enclosure?.getAttribute("type") || "audio/mpeg",
      published: isNaN(published) ? 0 : Math.floor(published / 1000),
      duration: parseDuration(text(itunes(item, "duration"))),
      artwork: address(itunes(item, "image")?.getAttribute("href")) || channelArt,
      position: 0,
    });
  }

  return {
    title: title(child(channel, "title")),
    author: title(itunes(channel, "author")),
    artwork: channelArt,
    description: plainText(text(child(channel, "description"))),
    episodes,
  };
}
