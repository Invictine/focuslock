import { describe, expect, it } from "vitest";
import {
  applyAutoMergeToGroups,
  findAutoMergeSuggestions,
} from "../desktop/src/autoMerge";
import type { TargetGroup, TargetGroupMember } from "../desktop/src/sync";

const app = (targetKey: string, targetLabel: string): TargetGroupMember => ({
  targetKind: "app",
  targetKey,
  targetLabel,
});

const site = (targetKey: string, targetLabel = targetKey): TargetGroupMember => ({
  targetKind: "website",
  targetKey,
  targetLabel,
});

describe("autoMerge similar apps and websites", () => {
  it("matches known services across Android/Windows apps and websites (e.g. Instagram + instagram.com)", () => {
    const suggestions = findAutoMergeSuggestions({
      candidates: [
        app("com.instagram.android", "Instagram"),
        site("instagram.com"),
        app("com.google.android.youtube", "YouTube"),
        site("youtube.com", "YouTube"),
        app("com.twitter.android", "X"),
        site("x.com"),
        site("twitter.com"),
        app("chrome.exe", "Google Chrome"),
        site("google.com"),
      ],
      groups: [],
    });

    expect(suggestions.map((s) => s.name)).toEqual(["Instagram", "X", "YouTube"]);
    expect(suggestions[0].members.map((m) => `${m.targetKind}:${m.targetKey}`).sort()).toEqual([
      "app:com.instagram.android",
      "website:instagram.com",
    ]);
    expect(suggestions[1].members.map((m) => `${m.targetKind}:${m.targetKey}`).sort()).toEqual([
      "app:com.twitter.android",
      "website:twitter.com",
      "website:x.com",
    ]);
  });

  it("matches generic apps and websites by normalized brand/domain stem without false positives", () => {
    const suggestions = findAutoMergeSuggestions({
      candidates: [
        app("figma.exe", "Figma Desktop"),
        site("figma.com"),
        app("com.crunchyroll.crunchyroid", "Crunchyroll"),
        site("crunchyroll.com"),
        site("docs.google.com", "Google Docs"),
        site("mail.google.com", "Gmail"),
        app("chrome.exe", "Chrome"),
      ],
      groups: [],
    });

    expect(suggestions.map((s) => s.name)).toEqual(["Crunchyroll", "Figma Desktop"]);
    expect(suggestions[0].members).toHaveLength(2);
    expect(suggestions[1].members).toHaveLength(2);
  });

  it("offers adding a newly seen platform target into an existing single-service group", () => {
    const existing: TargetGroup[] = [
      {
        groupId: "g-ig",
        name: "Instagram",
        members: [app("com.instagram.android", "Instagram"), site("instagram.com")],
      },
    ];
    const suggestions = findAutoMergeSuggestions({
      candidates: [
        app("com.instagram.android", "Instagram"),
        site("instagram.com"),
        app("instagram.exe", "Instagram"),
      ],
      groups: existing,
    });

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      id: "instagram",
      name: "Instagram",
      targetGroupId: "g-ig",
      targetGroupName: "Instagram",
    });
    expect(suggestions[0].members).toEqual([app("instagram.exe", "Instagram")]);

    const updated = applyAutoMergeToGroups(existing, suggestions, () => "unused");
    expect(updated).toHaveLength(1);
    expect(updated[0].members).toHaveLength(3);
  });

  it("does not hijack a multi-service custom group when an ungrouped counterpart exists", () => {
    const existing: TargetGroup[] = [
      {
        groupId: "g-social",
        name: "Social Media",
        members: [app("com.instagram.android", "Instagram"), app("com.zhiliaoapp.musically", "TikTok")],
      },
    ];
    const suggestions = findAutoMergeSuggestions({
      candidates: [
        app("com.instagram.android", "Instagram"),
        site("instagram.com"),
        app("com.zhiliaoapp.musically", "TikTok"),
      ],
      groups: existing,
    });

    expect(suggestions).toEqual([]);
  });

  it("respects dismissed signatures and creates valid TargetGroup entries", () => {
    const candidates = [
      app("com.instagram.android", "Instagram"),
      site("instagram.com"),
      app("com.reddit.frontpage", "Reddit"),
      site("reddit.com"),
    ];
    const initial = findAutoMergeSuggestions({ candidates, groups: [] });
    expect(initial.map((s) => s.name)).toEqual(["Instagram", "Reddit"]);

    const afterDismiss = findAutoMergeSuggestions({
      candidates,
      groups: [],
      dismissedSignatures: new Set([initial[0].signature]),
    });
    expect(afterDismiss.map((s) => s.name)).toEqual(["Reddit"]);

    let seq = 0;
    const merged = applyAutoMergeToGroups([], afterDismiss, () => `g-${++seq}`);
    expect(merged).toEqual([
      {
        groupId: "g-1",
        name: "Reddit",
        members: [app("com.reddit.frontpage", "Reddit"), site("reddit.com")],
      },
    ]);
  });
});
