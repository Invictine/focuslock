import type { TargetGroup, TargetGroupMember } from "./sync";

export type AutoMergeSuggestion = {
  /** Deterministic service id (e.g. "instagram", "youtube", "generic:notion"). */
  id: string;
  /** Human-friendly bucket title (e.g. "Instagram"). */
  name: string;
  /** Ungrouped members that will be merged (or added to `targetGroupId`). */
  members: TargetGroupMember[];
  /** Existing single-service group to append into, if one already exists. */
  targetGroupId?: string;
  targetGroupName?: string;
  /** Deterministic signature used to remember dismissed suggestions. */
  signature: string;
};

type ServiceDef = {
  id: string;
  name: string;
  domains: string[];
  appKeys?: string[];
  labels: string[];
};

const KNOWN_SERVICES: ServiceDef[] = [
  {
    id: "instagram",
    name: "Instagram",
    domains: ["instagram.com", "instagr.am"],
    appKeys: ["com.instagram.android", "com.instagram.lite", "instagram.exe", "instagram"],
    labels: ["instagram", "instagram lite"],
  },
  {
    id: "youtube",
    name: "YouTube",
    domains: ["youtube.com", "youtu.be"],
    appKeys: [
      "com.google.android.youtube",
      "app.revanced.android.youtube",
      "app.rvx.android.youtube",
      "com.vanced.android.youtube",
      "com.youtube.desktop",
      "youtube.exe",
      "youtube",
    ],
    labels: ["youtube", "youtube desktop", "youtube revanced"],
  },
  {
    id: "youtube-music",
    name: "YouTube Music",
    domains: ["music.youtube.com"],
    appKeys: ["com.google.android.apps.youtube.music", "youtube music.exe"],
    labels: ["youtube music", "yt music"],
  },
  {
    id: "x",
    name: "X",
    domains: ["x.com", "twitter.com"],
    appKeys: ["com.twitter.android", "com.twitter.android.lite", "twitter.exe", "x.exe"],
    labels: ["x", "twitter", "x (twitter)"],
  },
  {
    id: "reddit",
    name: "Reddit",
    domains: ["reddit.com"],
    appKeys: ["com.reddit.frontpage", "reddit.exe", "reddit"],
    labels: ["reddit"],
  },
  {
    id: "tiktok",
    name: "TikTok",
    domains: ["tiktok.com"],
    appKeys: [
      "com.zhiliaoapp.musically",
      "com.ss.android.ugc.trill",
      "com.zhiliaoapp.musically.go",
      "tiktok.exe",
      "tiktok",
    ],
    labels: ["tiktok", "tiktok lite"],
  },
  {
    id: "facebook",
    name: "Facebook",
    domains: ["facebook.com", "fb.com"],
    appKeys: ["com.facebook.katana", "com.facebook.lite", "facebook.exe", "facebook"],
    labels: ["facebook", "facebook lite"],
  },
  {
    id: "messenger",
    name: "Messenger",
    domains: ["messenger.com"],
    appKeys: ["com.facebook.orca", "com.facebook.mlite", "messenger.exe"],
    labels: ["messenger"],
  },
  {
    id: "threads",
    name: "Threads",
    domains: ["threads.net", "threads.com"],
    appKeys: ["com.instagram.barcelona", "threads.exe"],
    labels: ["threads"],
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    domains: ["whatsapp.com"],
    appKeys: ["com.whatsapp", "com.whatsapp.w4b", "whatsapp.exe", "whatsapp.root.exe"],
    labels: ["whatsapp", "whatsapp desktop", "whatsapp business"],
  },
  {
    id: "telegram",
    name: "Telegram",
    domains: ["telegram.org", "t.me"],
    appKeys: [
      "org.telegram.messenger",
      "org.telegram.messenger.web",
      "telegram.exe",
      "unigram.exe",
    ],
    labels: ["telegram", "telegram desktop", "unigram"],
  },
  {
    id: "discord",
    name: "Discord",
    domains: ["discord.com", "discordapp.com"],
    appKeys: ["com.discord", "discord.exe", "discordptb.exe", "discordcanary.exe"],
    labels: ["discord", "discord ptb", "discord canary"],
  },
  {
    id: "twitch",
    name: "Twitch",
    domains: ["twitch.tv"],
    appKeys: ["tv.twitch.android.app", "twitch.exe"],
    labels: ["twitch"],
  },
  {
    id: "netflix",
    name: "Netflix",
    domains: ["netflix.com"],
    appKeys: ["com.netflix.mediaclient", "netflix.exe"],
    labels: ["netflix"],
  },
  {
    id: "spotify",
    name: "Spotify",
    domains: ["spotify.com"],
    appKeys: ["com.spotify.music", "com.spotify.lite", "spotify.exe"],
    labels: ["spotify", "spotify music"],
  },
  {
    id: "snapchat",
    name: "Snapchat",
    domains: ["snapchat.com"],
    appKeys: ["com.snapchat.android", "snapchat.exe"],
    labels: ["snapchat"],
  },
  {
    id: "pinterest",
    name: "Pinterest",
    domains: ["pinterest.com"],
    appKeys: ["com.pinterest", "pinterest.exe"],
    labels: ["pinterest"],
  },
  {
    id: "linkedin",
    name: "LinkedIn",
    domains: ["linkedin.com"],
    appKeys: ["com.linkedin.android", "linkedin.exe"],
    labels: ["linkedin"],
  },
  {
    id: "bluesky",
    name: "Bluesky",
    domains: ["bsky.app"],
    appKeys: ["xyz.blueskyweb.app"],
    labels: ["bluesky"],
  },
  {
    id: "kick",
    name: "Kick",
    domains: ["kick.com"],
    appKeys: ["com.kick.mobile"],
    labels: ["kick"],
  },
  {
    id: "tumblr",
    name: "Tumblr",
    domains: ["tumblr.com"],
    appKeys: ["com.tumblr"],
    labels: ["tumblr"],
  },
  {
    id: "quora",
    name: "Quora",
    domains: ["quora.com"],
    appKeys: ["com.quora.android"],
    labels: ["quora"],
  },
  {
    id: "prime-video",
    name: "Prime Video",
    domains: ["primevideo.com"],
    appKeys: ["com.amazon.avod.thirdpartyclient"],
    labels: ["prime video", "amazon prime video"],
  },
  {
    id: "disney-plus",
    name: "Disney+",
    domains: ["disneyplus.com"],
    appKeys: ["com.disney.disneyplus"],
    labels: ["disney+", "disney plus"],
  },
  {
    id: "slack",
    name: "Slack",
    domains: ["slack.com"],
    appKeys: ["com.slack", "slack.exe"],
    labels: ["slack"],
  },
  {
    id: "notion",
    name: "Notion",
    domains: ["notion.so", "notion.site"],
    appKeys: ["notion.id", "notion.exe"],
    labels: ["notion"],
  },
  {
    id: "github",
    name: "GitHub",
    domains: ["github.com"],
    appKeys: ["com.github.android", "githubdesktop.exe"],
    labels: ["github", "github desktop"],
  },
];

// Browsers host arbitrary websites and should never be auto-merged with a single site.
const BROWSER_APP_KEYS = new Set([
  "chrome",
  "chrome.exe",
  "com.android.chrome",
  "msedge",
  "msedge.exe",
  "com.microsoft.emmx",
  "firefox",
  "firefox.exe",
  "org.mozilla.firefox",
  "brave",
  "brave.exe",
  "com.brave.browser",
  "opera",
  "opera.exe",
  "com.opera.browser",
  "vivaldi",
  "vivaldi.exe",
  "arc",
  "arc.exe",
  "safari",
  "chromium",
  "com.sec.android.app.sbrowser",
  "com.duckduckgo.mobile.android",
  "org.torproject.torbrowser",
]);

const BROWSER_LABELS = new Set([
  "google chrome",
  "chrome",
  "microsoft edge",
  "edge",
  "firefox",
  "mozilla firefox",
  "brave",
  "opera",
  "vivaldi",
  "arc",
  "safari",
  "samsung internet",
  "duckduckgo",
  "tor browser",
]);

// Generic segments that are too ambiguous to serve as standalone brand tokens.
const GENERIC_TOKENS = new Set([
  "app",
  "apps",
  "web",
  "www",
  "home",
  "mail",
  "email",
  "chat",
  "news",
  "shop",
  "store",
  "bank",
  "game",
  "games",
  "music",
  "video",
  "media",
  "photo",
  "photos",
  "camera",
  "clock",
  "notes",
  "drive",
  "cloud",
  "docs",
  "search",
  "browser",
  "launcher",
  "system",
  "settings",
  "windows",
  "android",
  "desktop",
  "mobile",
  "client",
  "viewer",
  "player",
  "editor",
  "studio",
  "helper",
  "service",
  "google",
  "microsoft",
  "apple",
  "meta",
  "amazon",
  "adobe",
  "lite",
  "free",
  "plus",
  "pro",
]);

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "com.au",
  "co.jp",
  "co.in",
  "com.br",
  "co.nz",
]);

function normalizeSiteDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .replace(/^www\./, "")
    .replace(/\.$/, "");
}

function domainMatches(host: string, baseDomain: string): boolean {
  return host === baseDomain || host.endsWith(`.${baseDomain}`);
}

function cleanAppLabel(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, "")
    .replace(/\b(desktop|app|client|for windows|for pc)\b/g, " ")
    .replace(/[^a-z0-9+]+/g, " ")
    .trim();
}

function compactToken(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function extractDomainStem(host: string): string | null {
  const stripped = host.replace(/^(www|m|mobile|web|app)\./, "");
  const parts = stripped.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  const suffix2 = parts.slice(-2).join(".");
  const labelCount = TWO_PART_PUBLIC_SUFFIXES.has(suffix2) ? 3 : 2;
  if (parts.length > labelCount) {
    // Preserve distinctive subdomains (e.g. docs.google.com -> docsgoogle)
    // instead of collapsing unrelated subdomains into "google".
    const joined = parts.slice(0, parts.length - (labelCount - 1)).join("");
    return joined.length >= 4 && !GENERIC_TOKENS.has(joined) ? joined : null;
  }
  const stem = compactToken(parts[0]);
  if (stem.length < 3 || GENERIC_TOKENS.has(stem)) return null;
  return stem;
}

function titleCase(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function normalizeMember(member: TargetGroupMember): TargetGroupMember {
  const targetKey =
    member.targetKind === "website"
      ? normalizeSiteDomain(member.targetKey)
      : member.targetKey.trim().toLowerCase();
  return {
    targetKind: member.targetKind,
    targetKey,
    targetLabel: member.targetLabel.trim() || targetKey,
  };
}

export function memberIdentityKey(member: {
  targetKind: string;
  targetKey: string;
}): string {
  const key =
    member.targetKind === "website"
      ? normalizeSiteDomain(member.targetKey)
      : member.targetKey.trim().toLowerCase();
  return `${member.targetKind}:${key}`;
}

export type ServiceDescriptor = {
  id: string;
  name: string;
};

/**
 * Resolves a known app or website to a canonical service descriptor when
 * confident, or `null` when it should not be matched against known brands.
 */
export function resolveKnownService(
  member: TargetGroupMember,
): ServiceDescriptor | null {
  const norm = normalizeMember(member);
  const labelClean = cleanAppLabel(norm.targetLabel);

  if (norm.targetKind === "app") {
    if (BROWSER_APP_KEYS.has(norm.targetKey) || BROWSER_LABELS.has(labelClean)) {
      return null;
    }
  }

  for (const service of KNOWN_SERVICES) {
    if (norm.targetKind === "website") {
      if (service.domains.some((domain) => domainMatches(norm.targetKey, domain))) {
        return { id: service.id, name: service.name };
      }
      if (service.labels.includes(labelClean)) {
        return { id: service.id, name: service.name };
      }
    } else {
      if (service.appKeys?.includes(norm.targetKey)) {
        return { id: service.id, name: service.name };
      }
      if (service.labels.includes(labelClean)) {
        return { id: service.id, name: service.name };
      }
    }
  }
  return null;
}

function genericTokensForMember(member: TargetGroupMember): string[] {
  const norm = normalizeMember(member);
  const labelClean = cleanAppLabel(norm.targetLabel);
  if (norm.targetKind === "app") {
    if (BROWSER_APP_KEYS.has(norm.targetKey) || BROWSER_LABELS.has(labelClean)) {
      return [];
    }
    const tokens = new Set<string>();
    const compactLabel = compactToken(labelClean);
    if (compactLabel.length >= 3 && !GENERIC_TOKENS.has(compactLabel)) {
      tokens.add(compactLabel);
    }
    if (norm.targetKey.endsWith(".exe")) {
      const exeStem = compactToken(norm.targetKey.slice(0, -4));
      if (exeStem.length >= 3 && !GENERIC_TOKENS.has(exeStem)) {
        tokens.add(exeStem);
      }
    } else if (norm.targetKey.includes(".")) {
      // Android package tokens like com.crunchyroll.crunchyroid -> crunchyroll
      const segments = norm.targetKey.split(".").slice(1);
      for (const seg of segments) {
        const cleanSeg = compactToken(seg);
        if (cleanSeg.length >= 4 && !GENERIC_TOKENS.has(cleanSeg)) {
          tokens.add(cleanSeg);
        }
      }
    }
    return [...tokens];
  }

  const tokens = new Set<string>();
  const stem = extractDomainStem(norm.targetKey);
  if (stem) tokens.add(stem);
  const compactLabel = compactToken(labelClean);
  // Only trust website displayName when it isn't equal to the raw host and is long enough.
  if (
    compactLabel.length >= 4 &&
    !norm.targetLabel.includes(".") &&
    !GENERIC_TOKENS.has(compactLabel)
  ) {
    tokens.add(compactLabel);
  }
  return [...tokens];
}

export function buildSuggestionSignature(
  id: string,
  members: TargetGroupMember[],
  targetGroupId?: string,
): string {
  const keys = members.map(memberIdentityKey).sort().join(",");
  return `${targetGroupId || "new"}|${id}|${keys}`;
}

/**
 * Finds ungrouped apps & websites that represent the same service (such as
 * Instagram + instagram.com, YouTube + youtube.com, X + x.com/twitter.com),
 * or ungrouped members matching an existing single-service group.
 */
export function findAutoMergeSuggestions({
  candidates,
  groups,
  dismissedSignatures,
}: {
  candidates: TargetGroupMember[];
  groups: TargetGroup[];
  dismissedSignatures?: Set<string>;
}): AutoMergeSuggestion[] {
  const deduped = new Map<string, TargetGroupMember>();
  for (const raw of candidates) {
    const member = normalizeMember(raw);
    if (!member.targetKey) continue;
    const key = memberIdentityKey(member);
    if (!deduped.has(key)) deduped.set(key, member);
  }

  const memberOwner = new Map<string, TargetGroup>();
  for (const group of groups) {
    for (const member of group.members || []) {
      memberOwner.set(memberIdentityKey(member), group);
    }
  }

  type Bucket = {
    id: string;
    name: string;
    members: TargetGroupMember[];
  };

  const buckets = new Map<string, Bucket>();
  const unresolved: TargetGroupMember[] = [];

  for (const member of deduped.values()) {
    const known = resolveKnownService(member);
    if (known) {
      const existing = buckets.get(known.id) ?? {
        id: known.id,
        name: known.name,
        members: [],
      };
      existing.members.push(member);
      buckets.set(known.id, existing);
    } else {
      unresolved.push(member);
    }
  }

  // Generic matching across remaining unresolved targets: require at least one
  // app and one website (or same token across distinct items) sharing a token.
  const tokenToMembers = new Map<string, TargetGroupMember[]>();
  for (const member of unresolved) {
    for (const token of genericTokensForMember(member)) {
      const list = tokenToMembers.get(token) ?? [];
      list.push(member);
      tokenToMembers.set(token, list);
    }
  }

  const claimedGeneric = new Set<string>();
  const genericEntries = [...tokenToMembers.entries()].sort(
    (a, b) => b[1].length - a[1].length || b[0].length - a[0].length,
  );
  for (const [token, members] of genericEntries) {
    const available = members.filter(
      (member) => !claimedGeneric.has(memberIdentityKey(member)),
    );
    if (available.length < 2) continue;
    const hasApp = available.some((member) => member.targetKind === "app");
    const hasWebsite = available.some((member) => member.targetKind === "website");
    if (!hasApp || !hasWebsite) continue;

    for (const member of available) {
      claimedGeneric.add(memberIdentityKey(member));
    }
    const preferredLabel =
      available.find(
        (member) =>
          member.targetKind === "app" &&
          cleanAppLabel(member.targetLabel).length >= 3,
      )?.targetLabel || titleCase(token);
    buckets.set(`generic:${token}`, {
      id: `generic:${token}`,
      name: preferredLabel,
      members: available,
    });
  }

  const suggestions: AutoMergeSuggestion[] = [];

  for (const bucket of buckets.values()) {
    const ungrouped: TargetGroupMember[] = [];
    const ownerGroups = new Map<string, TargetGroup>();

    for (const member of bucket.members) {
      const owner = memberOwner.get(memberIdentityKey(member));
      if (!owner) {
        ungrouped.push(member);
      } else {
        ownerGroups.set(owner.groupId, owner);
      }
    }

    if (ownerGroups.size === 0) {
      if (ungrouped.length < 2) continue;
      // Avoid merging two unrelated-looking items unless there's at least one
      // cross-kind pair or two distinct apps/domains for the same service.
      const signature = buildSuggestionSignature(bucket.id, ungrouped);
      if (dismissedSignatures?.has(signature)) continue;
      suggestions.push({
        id: bucket.id,
        name: bucket.name,
        members: ungrouped,
        signature,
      });
    } else if (ownerGroups.size === 1 && ungrouped.length >= 1) {
      const [owner] = [...ownerGroups.values()];
      // Only suggest adding to an existing group if that group itself
      // represents this same service (so a broad "Social Media" group isn't hijacked).
      const ownerMatchesService =
        owner.name.trim().toLowerCase() === bucket.name.toLowerCase() ||
        (owner.members || []).every((existingMember) => {
          const svc = resolveKnownService(existingMember);
          if (svc) return svc.id === bucket.id;
          return genericTokensForMember(existingMember).some(
            (token) => `generic:${token}` === bucket.id,
          );
        });
      if (!ownerMatchesService) continue;

      const signature = buildSuggestionSignature(
        bucket.id,
        ungrouped,
        owner.groupId,
      );
      if (dismissedSignatures?.has(signature)) continue;
      suggestions.push({
        id: bucket.id,
        name: owner.name,
        members: ungrouped,
        targetGroupId: owner.groupId,
        targetGroupName: owner.name,
        signature,
      });
    }
  }

  return suggestions.sort((a, b) =>
    a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
  );
}

/**
 * Applies one or more auto-merge suggestions onto the current `TargetGroup[]`,
 * creating new groups or appending ungrouped members into matching groups.
 */
export function applyAutoMergeToGroups(
  currentGroups: TargetGroup[],
  suggestions: AutoMergeSuggestion[],
  createGroupId: () => string = () =>
    typeof crypto !== "undefined" && crypto.randomUUID
      ? `group-${crypto.randomUUID()}`
      : `group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
): TargetGroup[] {
  const next = currentGroups.map((group) => ({
    ...group,
    members: group.members.map((member) => ({ ...member })),
  }));
  const claimed = new Set<string>();
  for (const group of next) {
    for (const member of group.members) {
      claimed.add(memberIdentityKey(member));
    }
  }

  for (const suggestion of suggestions) {
    const freshMembers = suggestion.members.filter((member) => {
      const key = memberIdentityKey(member);
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    });
    if (!freshMembers.length) continue;

    if (suggestion.targetGroupId) {
      const target = next.find(
        (group) => group.groupId === suggestion.targetGroupId,
      );
      if (target) {
        target.members.push(...freshMembers);
        continue;
      }
    }

    if (freshMembers.length < 2) continue;
    next.push({
      groupId: createGroupId(),
      name: suggestion.name,
      members: freshMembers,
    });
  }

  return next;
}
