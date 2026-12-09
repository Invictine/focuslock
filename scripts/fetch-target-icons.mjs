#!/usr/bin/env node
/**
 * fetch-target-icons.mjs — curated LOCAL brand-icon pack for FocusLock desktop.
 *
 * Run once (and re-run whenever the seed list changes) to GENERATE committed
 * files. Re-runnable: the output directory's managed files are cleared first.
 *
 *   node scripts/fetch-target-icons.mjs
 *
 * Outputs
 *   desktop/public/target-icons/<file>.svg|png|jpg|ico   (served at /target-icons/<file>)
 *   desktop/public/target-icons/index.json               (same manifest, for reference/tooling)
 *   desktop/src/targetIcons.json                         (manifest imported by the app)
 *
 * Sources, in order per brand:
 *   1. Simple Icons CDN  https://cdn.simpleicons.org/<slug>   (brand-color SVG)
 *      (an entry may list several candidate slugs; the first 200 wins)
 *   2. Google favicon    https://www.google.com/s2/favicons?domain=<d>&sz=128
 *      (magic bytes validated: PNG/JPEG/GIF/ICO/WEBP)
 *   3. Local copy        (entry.localCopy — used for FocusLock itself)
 *   Brands failing all three are skipped and reported; the script exits 1.
 *
 * Manifest shape (targetIcons.json / index.json) — all keys normalized lowercase:
 *   {
 *     "version": 1,
 *     "generatedBy": "scripts/fetch-target-icons.mjs",
 *     "icons": {
 *       "youtube.svg": { "slug": "youtube", "label": "YouTube", "source": "simpleicons:youtube",
 *                        "names": ["youtube", ...], "domains": [...], "packages": [...], "tokens": [...] }
 *     },
 *     "byName":    { "<normalized-name-alnum>": "<file>", ... },   // exact-name lookup
 *     "byDomain":  { "<domain-or-registrable-domain>": "<file>", ... },
 *     "byPackage": { "<android-package>": "<file>", ... },
 *     "byToken":   { "<brand-token>": "<file>", ... }              // substring lookup (longest token wins)
 *   }
 * One file per brand: aliases (x/twitter, chatgpt/openai, ...) share the brand's
 * file with all names/domains/packages/tokens registered against it. On key
 * collisions the first brand (seed order) wins and the collision is logged.
 */

import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "desktop", "public", "target-icons");
const manifestSrcPath = path.join(root, "desktop", "src", "targetIcons.json");
const MANAGED = /\.(svg|png|jpe?g|ico|webp)$/i;

const normalizeName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const SECOND_LEVEL_HINTS = new Set(["co", "org", "net", "ac", "gov", "edu"]);
function registrableDomain(domain) {
  const labels = String(domain || "").trim().toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  return tld.length === 2 && SECOND_LEVEL_HINTS.has(second)
    ? labels.slice(-3).join(".")
    : labels.slice(-2).join(".");
}

// Seed entry shorthand: S(fileSlugOrFirstSlug, label, { slugs, names, domains, packages, tokens, localCopy })
const S = (slug, label, opts = {}) => ({ slug, label, ...opts });

const SEED = [
  // --- Social / chat / community ---
  S("youtube", "YouTube", { names: ["YouTube"], domains: ["youtube.com", "youtu.be", "m.youtube.com"], packages: ["com.google.android.youtube", "app.revanced.android.youtube", "com.vanced.android.youtube"], tokens: ["youtube"] }),
  S("reddit", "Reddit", { names: ["Reddit", "Old Reddit"], domains: ["reddit.com", "old.reddit.com"], packages: ["com.reddit.frontpage"], tokens: ["reddit"] }),
  S("tiktok", "TikTok", { names: ["TikTok", "Musical.ly", "Musically"], domains: ["tiktok.com", "musical.ly"], packages: ["com.zhiliaoapp.musically", "com.ss.android.ugc.trill"], tokens: ["tiktok", "musically"] }),
  S("x", "X", { slugs: ["x", "twitter"], names: ["X", "Twitter", "X (Twitter)"], domains: ["x.com", "twitter.com"], packages: ["com.twitter.android"], tokens: ["twitter"] }),
  S("instagram", "Instagram", { names: ["Instagram"], domains: ["instagram.com"], packages: ["com.instagram.android"], tokens: ["instagram"] }),
  S("facebook", "Facebook", { names: ["Facebook", "FB"], domains: ["facebook.com", "fb.com"], packages: ["com.facebook.katana"], tokens: ["facebook"] }),
  S("messenger", "Messenger", { slugs: ["messenger", "facebookmessenger"], names: ["Messenger", "Facebook Messenger"], domains: ["messenger.com", "m.me"], packages: ["com.facebook.orca"], tokens: ["messenger"] }),
  S("discord", "Discord", { names: ["Discord"], domains: ["discord.com", "discord.gg"], packages: ["com.discord"], tokens: ["discord"] }),
  S("telegram", "Telegram", { names: ["Telegram", "Telegram Desktop"], domains: ["telegram.org", "t.me"], packages: ["org.telegram.messenger"], tokens: ["telegram"] }),
  S("whatsapp", "WhatsApp", { names: ["WhatsApp"], domains: ["whatsapp.com"], packages: ["com.whatsapp"], tokens: ["whatsapp"] }),
  S("signal", "Signal", { slugs: ["signal"], names: ["Signal", "Signal Messenger"], domains: ["signal.org"], packages: ["org.thoughtcrime.securesms"], tokens: ["signal"] }),
  S("snapchat", "Snapchat", { names: ["Snapchat"], domains: ["snapchat.com"], packages: ["com.snapchat.android"], tokens: ["snapchat"] }),
  S("pinterest", "Pinterest", { names: ["Pinterest"], domains: ["pinterest.com", "pinterest.in"], packages: ["com.pinterest"], tokens: ["pinterest"] }),
  S("linkedin", "LinkedIn", { names: ["LinkedIn"], domains: ["linkedin.com"], packages: ["com.linkedin.android"], tokens: ["linkedin"] }),
  S("threads", "Threads", { slugs: ["threads", "meta"], names: ["Threads", "Threads by Instagram"], domains: ["threads.net"], packages: ["com.instagram.barcelona"], tokens: ["threads"] }),
  S("tumblr", "Tumblr", { names: ["Tumblr"], domains: ["tumblr.com"], packages: ["com.tumblr"], tokens: ["tumblr"] }),
  S("bluesky", "Bluesky", { names: ["Bluesky", "Bluesky Social"], domains: ["bsky.app"], packages: ["social.greenglas.app", "app.bsky.app"], tokens: ["bluesky"] }),
  S("mastodon", "Mastodon", { names: ["Mastodon"], domains: ["mastodon.social"], packages: ["org.joinmastodon.android"], tokens: ["mastodon"] }),
  S("twitch", "Twitch", { names: ["Twitch"], domains: ["twitch.tv"], packages: ["tv.twitch.android.app"], tokens: ["twitch"] }),
  S("kick", "Kick", { slugs: ["kick"], names: ["Kick"], domains: ["kick.com"], packages: ["com.kick"], tokens: ["kick"] }),
  S("wechat", "WeChat", { names: ["WeChat"], domains: ["weixin.qq.com"], packages: ["com.tencent.mm"], tokens: ["wechat"] }),
  S("beeper", "Beeper", { slugs: ["beeper"], names: ["Beeper"], domains: ["beeper.com"], packages: ["com.beeper.app"], tokens: ["beeper"] }),
  // --- Music / media ---
  S("spotify", "Spotify", { names: ["Spotify"], domains: ["spotify.com", "open.spotify.com"], packages: ["com.spotify.music"], tokens: ["spotify"] }),
  S("youtubemusic", "YouTube Music", { slugs: ["youtubemusic"], names: ["YouTube Music", "YT Music"], domains: ["music.youtube.com"], packages: ["com.google.android.apps.youtube.music"], tokens: ["youtubemusic"] }),
  S("soundcloud", "SoundCloud", { names: ["SoundCloud"], domains: ["soundcloud.com"], packages: ["com.soundcloud.android"], tokens: ["soundcloud"] }),
  S("applemusic", "Apple Music", { slugs: ["applemusic"], names: ["Apple Music"], domains: ["music.apple.com"], packages: ["com.apple.android.music"], tokens: ["applemusic"] }),
  S("netflix", "Netflix", { names: ["Netflix"], domains: ["netflix.com"], packages: ["com.netflix.mediaclient"], tokens: ["netflix"] }),
  S("disneyplus", "Disney+", { slugs: ["disneyplus"], names: ["Disney+", "Disney Plus"], domains: ["disneyplus.com"], packages: ["com.disney.disneyplus"], tokens: ["disneyplus"] }),
  S("primevideo", "Prime Video", { slugs: ["primevideo", "amazonprimevideo"], names: ["Prime Video", "Amazon Prime Video"], domains: ["primevideo.com"], packages: ["com.amazon.avod.thirdpartyclient"], tokens: ["primevideo"] }),
  S("hotstar", "JioHotstar", { slugs: ["jiohotstar", "hotstar"], names: ["Hotstar", "Disney+ Hotstar", "JioHotstar"], domains: ["hotstar.com", "jiohotstar.com"], packages: ["in.startv.hotstar", "com.jio.hotstar"], tokens: ["hotstar", "jiohotstar"] }),
  S("hulu", "Hulu", { names: ["Hulu"], domains: ["hulu.com"], packages: ["com.hulu.plus"], tokens: ["hulu"] }),
  S("hbomax", "Max", { slugs: ["hbomax", "max"], names: ["Max", "HBO Max", "HBOMax"], domains: ["max.com", "hbomax.com"], packages: ["com.hbo.hbonow", "com.wbd.hbomax"], tokens: ["hbomax"] }),
  S("paramountplus", "Paramount+", { slugs: ["paramountplus"], names: ["Paramount+", "Paramount Plus"], domains: ["paramountplus.com"], packages: ["com.cbs.ott.mountainview"], tokens: ["paramountplus"] }),
  S("appletv", "Apple TV", { slugs: ["appletv"], names: ["Apple TV", "Apple TV+"], domains: ["tv.apple.com"], packages: ["com.apple.atve.androidtv.appletv"], tokens: ["appletv"] }),
  S("vimeo", "Vimeo", { names: ["Vimeo"], domains: ["vimeo.com"], packages: ["com.vimeo.android.videoapp"], tokens: ["vimeo"] }),
  S("vlcmediaplayer", "VLC", { slugs: ["vlcmediaplayer"], names: ["VLC", "VLC Media Player"], domains: ["videolan.org"], packages: ["org.videolan.vlc"], tokens: ["vlcmediaplayer"] }),
  // --- AI ---
  S("chatgpt", "ChatGPT", { slugs: ["chatgpt", "openai"], names: ["ChatGPT", "OpenAI", "OpenAI ChatGPT", "Chat GPT"], domains: ["chatgpt.com", "openai.com"], packages: ["com.openai.chatgpt"], tokens: ["chatgpt", "openai"] }),
  S("claude", "Claude", { slugs: ["claude", "anthropic"], names: ["Claude", "Anthropic Claude", "Anthropic"], domains: ["claude.ai", "anthropic.com"], packages: ["com.anthropic.claude"], tokens: ["claude", "anthropic"] }),
  S("googlegemini", "Gemini", { slugs: ["googlegemini"], names: ["Gemini", "Google Gemini", "Bard"], domains: ["gemini.google.com"], packages: ["com.google.android.apps.bard"], tokens: ["gemini"] }),
  S("perplexity", "Perplexity", { slugs: ["perplexity"], names: ["Perplexity"], domains: ["perplexity.ai"], packages: ["ai.perplexity.app.android"], tokens: ["perplexity"] }),
  S("deepseek", "DeepSeek", { slugs: ["deepseek"], names: ["DeepSeek"], domains: ["deepseek.com"], packages: ["com.deepseek.chat"], tokens: ["deepseek"] }),
  S("githubcopilot", "Copilot", { slugs: ["githubcopilot", "microsoftcopilot"], names: ["Copilot", "Microsoft Copilot", "GitHub Copilot"], domains: ["copilot.microsoft.com"], packages: ["com.microsoft.copilot"], tokens: ["copilot"] }),
  S("huggingface", "Hugging Face", { names: ["Hugging Face", "HuggingFace"], domains: ["huggingface.co"], packages: [], tokens: ["huggingface"] }),
  S("notebooklm", "NotebookLM", { slugs: ["notebooklm"], names: ["NotebookLM"], domains: ["notebooklm.google.com"], packages: [], tokens: ["notebooklm"] }),
  S("antigravity", "Antigravity", { slugs: ["antigravity"], names: ["Antigravity", "Google Antigravity"], domains: ["antigravity.google"], packages: [], tokens: ["antigravity"] }),
  // --- Google services ---
  S("google", "Google", { names: ["Google", "Google Search"], domains: ["google.com"], packages: ["com.google.android.googlequicksearchbox"], tokens: ["google"] }),
  S("gmail", "Gmail", { names: ["Gmail"], domains: ["mail.google.com"], packages: ["com.google.android.gm"], tokens: ["gmail"] }),
  S("googlemaps", "Google Maps", { slugs: ["googlemaps"], names: ["Google Maps", "Maps"], domains: ["maps.google.com"], packages: ["com.google.android.apps.maps"], tokens: ["googlemaps"] }),
  S("googleplay", "Google Play", { slugs: ["googleplay"], names: ["Google Play", "Play Store", "Google Play Store"], domains: ["play.google.com"], packages: ["com.android.vending"], tokens: ["googleplay"] }),
  S("googledrive", "Google Drive", { slugs: ["googledrive"], names: ["Google Drive", "Drive"], domains: ["drive.google.com"], packages: ["com.google.android.apps.docs"], tokens: ["googledrive"] }),
  S("googlecalendar", "Google Calendar", { slugs: ["googlecalendar"], names: ["Google Calendar", "Calendar"], domains: ["calendar.google.com"], packages: ["com.google.android.calendar"], tokens: ["googlecalendar"] }),
  S("googlephotos", "Google Photos", { slugs: ["googlephotos"], names: ["Google Photos", "Photos"], domains: ["photos.google.com"], packages: ["com.google.android.apps.photos"], tokens: ["googlephotos"] }),
  S("googledocs", "Google Docs", { slugs: ["googledocs"], names: ["Google Docs", "Docs"], domains: ["docs.google.com"], packages: ["com.google.android.apps.docs.editors.docs"], tokens: ["googledocs"] }),
  S("googlesheets", "Google Sheets", { slugs: ["googlesheets"], names: ["Google Sheets", "Sheets"], domains: ["sheets.google.com"], packages: ["com.google.android.apps.docs.editors.sheets"], tokens: ["googlesheets"] }),
  S("googleslides", "Google Slides", { slugs: ["googleslides"], names: ["Google Slides", "Slides"], domains: ["slides.google.com"], packages: ["com.google.android.apps.docs.editors.slides"], tokens: ["googleslides"] }),
  S("googlemeet", "Google Meet", { slugs: ["googlemeet"], names: ["Google Meet", "Meet"], domains: ["meet.google.com"], packages: ["com.google.android.apps.meetings"], tokens: ["googlemeet"] }),
  // No "android" token: it appears in nearly every Android package and
  // would shadow real brand tokens in the token-contains pass.
  S("android", "Android", { names: ["Android"], domains: ["android.com"], packages: [], tokens: [] }),
  // --- Browsers ---
  S("googlechrome", "Chrome", { slugs: ["googlechrome"], names: ["Chrome", "Google Chrome"], domains: ["chrome.google.com"], packages: ["com.android.chrome"], tokens: ["googlechrome", "chrome"] }),
  S("microsoftedge", "Edge", { slugs: ["microsoftedge"], names: ["Edge", "Microsoft Edge", "MSEdge"], domains: ["edge.microsoft.com"], packages: ["com.microsoft.emmx"], tokens: ["microsoftedge", "msedge"] }),
  S("firefox", "Firefox", { slugs: ["firefox", "mozillafirefox"], names: ["Firefox", "Mozilla Firefox"], domains: ["mozilla.org", "firefox.com"], packages: ["org.mozilla.firefox"], tokens: ["firefox"] }),
  S("opera", "Opera", { slugs: ["opera"], names: ["Opera", "Opera Browser"], domains: ["opera.com"], packages: ["com.opera.browser"], tokens: ["opera"] }),
  S("brave", "Brave", { names: ["Brave", "Brave Browser"], domains: ["brave.com"], packages: ["com.brave.browser"], tokens: ["brave"] }),
  S("vivaldi", "Vivaldi", { slugs: ["vivaldi"], names: ["Vivaldi"], domains: ["vivaldi.com"], packages: ["com.vivaldi.browser"], tokens: ["vivaldi"] }),
  S("torbrowser", "Tor Browser", { slugs: ["torproject", "torbrowser"], names: ["Tor Browser", "Tor"], domains: ["torproject.org"], packages: ["org.torproject.torbrowser"], tokens: ["torbrowser"] }),
  S("safari", "Safari", { slugs: ["safari"], names: ["Safari"], domains: [], packages: [], tokens: ["safari"] }),
  // --- Microsoft ---
  S("microsoft", "Microsoft", { names: ["Microsoft"], domains: ["microsoft.com"], packages: [], tokens: ["microsoft"] }),
  S("microsoftteams", "Teams", { slugs: ["microsoftteams"], names: ["Teams", "Microsoft Teams"], domains: ["teams.microsoft.com"], packages: ["com.microsoft.teams"], tokens: ["microsoftteams"] }),
  S("microsoftoutlook", "Outlook", { slugs: ["microsoftoutlook", "outlook"], names: ["Outlook", "Microsoft Outlook"], domains: ["outlook.live.com", "outlook.office.com"], packages: ["com.microsoft.office.outlook"], tokens: ["outlook"] }),
  S("microsoftword", "Word", { slugs: ["microsoftword"], names: ["Word", "Microsoft Word"], domains: ["word.microsoft.com"], packages: ["com.microsoft.office.word"], tokens: ["microsoftword"] }),
  S("microsoftexcel", "Excel", { slugs: ["microsoftexcel"], names: ["Excel", "Microsoft Excel"], domains: ["excel.microsoft.com"], packages: ["com.microsoft.office.excel"], tokens: ["microsoftexcel"] }),
  S("microsoftpowerpoint", "PowerPoint", { slugs: ["microsoftpowerpoint"], names: ["PowerPoint", "Microsoft PowerPoint"], domains: ["powerpoint.microsoft.com"], packages: ["com.microsoft.office.powerpoint"], tokens: ["microsoftpowerpoint"] }),
  S("microsoftonedrive", "OneDrive", { slugs: ["microsoftonedrive"], names: ["OneDrive", "Microsoft OneDrive"], domains: ["onedrive.live.com"], packages: ["com.microsoft.skydrive"], tokens: ["onedrive"] }),
  S("skype", "Skype", { names: ["Skype"], domains: ["skype.com"], packages: ["com.skype.raider"], tokens: ["skype"] }),
  S("microsoftbing", "Bing", { slugs: ["microsoftbing"], names: ["Bing", "Microsoft Bing"], domains: ["bing.com"], packages: ["com.microsoft.bing"], tokens: ["bing"] }),
  S("xbox", "Xbox", { names: ["Xbox"], domains: ["xbox.com"], packages: ["com.microsoft.xboxapp"], tokens: ["xbox"] }),
  // --- Apple ---
  S("apple", "Apple", { names: ["Apple"], domains: ["apple.com"], packages: [], tokens: ["apple"] }),
  S("icloud", "iCloud", { slugs: ["icloud"], names: ["iCloud"], domains: ["icloud.com"], packages: [], tokens: ["icloud"] }),
  S("appstore", "App Store", { slugs: ["appstore"], names: ["App Store"], domains: ["apps.apple.com"], packages: ["com.apple.appstore"], tokens: ["appstore"] }),
  // --- Dev / work tools ---
  S("github", "GitHub", { names: ["GitHub"], domains: ["github.com"], packages: ["com.github.android"], tokens: ["github"] }),
  S("gitlab", "GitLab", { names: ["GitLab"], domains: ["gitlab.com"], packages: [], tokens: ["gitlab"] }),
  S("bitbucket", "Bitbucket", { names: ["Bitbucket"], domains: ["bitbucket.org"], packages: [], tokens: ["bitbucket"] }),
  S("stackoverflow", "Stack Overflow", { slugs: ["stackoverflow"], names: ["Stack Overflow", "StackOverflow"], domains: ["stackoverflow.com"], packages: [], tokens: ["stackoverflow"] }),
  S("visualstudiocode", "VS Code", { slugs: ["visualstudiocode"], names: ["VS Code", "Visual Studio Code", "VSCode", "Code"], domains: ["code.visualstudio.com"], packages: ["com.microsoft.vscode"], tokens: ["visualstudiocode", "vscode"] }),
  S("intellijidea", "IntelliJ IDEA", { slugs: ["intellijidea"], names: ["IntelliJ IDEA", "IntelliJ"], domains: ["jetbrains.com"], packages: [], tokens: ["intellijidea", "intellij"] }),
  S("androidstudio", "Android Studio", { slugs: ["androidstudio"], names: ["Android Studio"], domains: ["developer.android.com"], packages: [], tokens: ["androidstudio"] }),
  S("xcode", "Xcode", { slugs: ["xcode"], names: ["Xcode"], domains: ["developer.apple.com"], packages: [], tokens: ["xcode"] }),
  S("docker", "Docker", { names: ["Docker"], domains: ["docker.com"], packages: [], tokens: ["docker"] }),
  S("kubernetes", "Kubernetes", { names: ["Kubernetes", "K8s"], domains: ["kubernetes.io"], packages: [], tokens: ["kubernetes"] }),
  S("git", "Git", { names: ["Git"], domains: ["git-scm.com"], packages: [], tokens: ["git"] }),
  S("nodedotjs", "Node.js", { slugs: ["nodedotjs"], names: ["Node.js", "NodeJS", "Node"], domains: ["nodejs.org"], packages: [], tokens: ["nodedotjs", "nodejs"] }),
  S("python", "Python", { names: ["Python"], domains: ["python.org"], packages: [], tokens: ["python"] }),
  S("slack", "Slack", { names: ["Slack"], domains: ["slack.com"], packages: ["com.Slack"], tokens: ["slack"] }),
  S("zoom", "Zoom", { slugs: ["zoom"], names: ["Zoom", "Zoom Meetings"], domains: ["zoom.us"], packages: ["us.zoom.android"], tokens: ["zoom"] }),
  S("notion", "Notion", { names: ["Notion"], domains: ["notion.so", "notion.com"], packages: ["net.notion.android", "notion.id"], tokens: ["notion"] }),
  S("figma", "Figma", { names: ["Figma"], domains: ["figma.com"], packages: ["com.figma.mirror"], tokens: ["figma"] }),
  S("obsidian", "Obsidian", { slugs: ["obsidian"], names: ["Obsidian"], domains: ["obsidian.md"], packages: ["md.obsidian"], tokens: ["obsidian"] }),
  S("evernote", "Evernote", { names: ["Evernote"], domains: ["evernote.com"], packages: ["com.evernote"], tokens: ["evernote"] }),
  S("todoist", "Todoist", { names: ["Todoist"], domains: ["todoist.com"], packages: ["com.todoist"], tokens: ["todoist"] }),
  S("ticktick", "TickTick", { slugs: ["ticktick"], names: ["TickTick"], domains: ["ticktick.com"], packages: ["com.ticktick.task"], tokens: ["ticktick"] }),
  S("trello", "Trello", { names: ["Trello"], domains: ["trello.com"], packages: ["com.trello"], tokens: ["trello"] }),
  S("asana", "Asana", { names: ["Asana"], domains: ["asana.com"], packages: ["com.asana.app"], tokens: ["asana"] }),
  S("clickup", "ClickUp", { slugs: ["clickup"], names: ["ClickUp"], domains: ["clickup.com"], packages: ["com.clickup"], tokens: ["clickup"] }),
  S("airtable", "Airtable", { names: ["Airtable"], domains: ["airtable.com"], packages: ["com.airtable.android", "com.airtable"], tokens: ["airtable"] }),
  S("dropbox", "Dropbox", { names: ["Dropbox"], domains: ["dropbox.com"], packages: ["com.dropbox.android"], tokens: ["dropbox"] }),
  S("canva", "Canva", { names: ["Canva"], domains: ["canva.com"], packages: ["com.canva.editor"], tokens: ["canva"] }),
  S("miro", "Miro", { names: ["Miro"], domains: ["miro.com"], packages: ["com.miro"], tokens: ["miro"] }),
  S("linear", "Linear", { slugs: ["linear"], names: ["Linear"], domains: ["linear.app"], packages: [], tokens: ["linear"] }),
  S("obsstudio", "OBS Studio", { slugs: ["obsstudio"], names: ["OBS Studio", "OBS"], domains: ["obsproject.com"], packages: [], tokens: ["obsstudio"] }),
  // --- Shopping / India / finance ---
  S("amazon", "Amazon", { names: ["Amazon", "Amazon Shopping"], domains: ["amazon.com", "amazon.in"], packages: ["in.amazon.mshop", "com.amazon.mshop"], tokens: ["amazon"] }),
  S("flipkart", "Flipkart", { names: ["Flipkart"], domains: ["flipkart.com"], packages: ["com.flipkart.android"], tokens: ["flipkart"] }),
  S("myntra", "Myntra", { slugs: ["myntra"], names: ["Myntra"], domains: ["myntra.com"], packages: ["com.myntra.android"], tokens: ["myntra"] }),
  S("meesho", "Meesho", { slugs: ["meesho"], names: ["Meesho"], domains: ["meesho.com"], packages: ["com.meesho.supply"], tokens: ["meesho"] }),
  S("blinkit", "Blinkit", { slugs: ["blinkit"], names: ["Blinkit"], domains: ["blinkit.com"], packages: ["com.blinkit.inventoryapp", "com.grofers.customerapp"], tokens: ["blinkit"] }),
  S("zomato", "Zomato", { names: ["Zomato"], domains: ["zomato.com"], packages: ["com.application.zomato"], tokens: ["zomato"] }),
  S("swiggy", "Swiggy", { names: ["Swiggy"], domains: ["swiggy.com"], packages: ["in.swiggy.android"], tokens: ["swiggy"] }),
  S("bigbasket", "BigBasket", { slugs: ["bigbasket"], names: ["BigBasket", "bigbasket"], domains: ["bigbasket.com"], packages: ["com.bigbasket.mobileapp"], tokens: ["bigbasket"] }),
  S("zepto", "Zepto", { slugs: ["zepto"], names: ["Zepto"], domains: ["zepto.com", "zeptonow.com"], packages: ["com.zepto.android"], tokens: ["zepto"] }),
  S("phonepe", "PhonePe", { slugs: ["phonepe"], names: ["PhonePe"], domains: ["phonepe.com"], packages: ["com.phonepe.app"], tokens: ["phonepe"] }),
  S("paytm", "Paytm", { names: ["Paytm"], domains: ["paytm.com"], packages: ["net.onlinesbi.bank", "com.paytm.wallet", "net.one97.paytm"], tokens: ["paytm"] }),
  S("googlepay", "Google Pay", { slugs: ["googlepay"], names: ["Google Pay", "GPay", "Tez"], domains: ["pay.google.com"], packages: ["com.google.android.apps.nbu.paisa.user"], tokens: ["googlepay"] }),
  S("cred", "CRED", { slugs: ["cred"], names: ["CRED", "Cred"], domains: ["cred.club"], packages: ["com.dreamplug.androidfitpe"], tokens: ["cred"] }),
  S("groww", "Groww", { slugs: ["groww"], names: ["Groww"], domains: ["groww.in"], packages: ["com.nextbillion.groww"], tokens: ["groww"] }),
  S("zerodha", "Zerodha", { slugs: ["zerodha"], names: ["Zerodha", "Zerodha Kite", "Kite"], domains: ["zerodha.com"], packages: ["com.zerodha.kite3"], tokens: ["zerodha"] }),
  S("jio", "Jio", { slugs: ["jio"], names: ["Jio", "MyJio"], domains: ["jio.com"], packages: ["com.jio.myjio"], tokens: ["jio"] }),
  S("airtel", "Airtel", { slugs: ["airtel"], names: ["Airtel", "Airtel Thanks"], domains: ["airtel.in"], packages: ["com.myairtelapp"], tokens: ["airtel"] }),
  // Ola dropped: no Simple Icons slug and olacabs.com serves no favicon
  // (Google s2 returns its generic globe) — shipping that would mislabel.
  S("paypal", "PayPal", { names: ["PayPal"], domains: ["paypal.com"], packages: ["com.paypal.android.p2pmobile"], tokens: ["paypal"] }),
  S("wise", "Wise", { slugs: ["wise"], names: ["Wise"], domains: ["wise.com"], packages: ["com.transferwise.android"], tokens: ["wise"] }),
  S("binance", "Binance", { names: ["Binance"], domains: ["binance.com"], packages: ["com.binance.dev"], tokens: ["binance"] }),
  S("coinbase", "Coinbase", { names: ["Coinbase"], domains: ["coinbase.com"], packages: ["com.coinbase.android"], tokens: ["coinbase"] }),
  S("stripe", "Stripe", { names: ["Stripe"], domains: ["stripe.com"], packages: [], tokens: ["stripe"] }),
  S("ebay", "eBay", { slugs: ["ebay"], names: ["eBay"], domains: ["ebay.com"], packages: ["com.ebay.mobile"], tokens: ["ebay"] }),
  S("etsy", "Etsy", { names: ["Etsy"], domains: ["etsy.com"], packages: ["com.etsy.android"], tokens: ["etsy"] }),
  S("wikipedia", "Wikipedia", { slugs: ["wikipedia"], names: ["Wikipedia"], domains: ["wikipedia.org"], packages: ["org.wikipedia"], tokens: ["wikipedia"] }),
  S("steam", "Steam", { names: ["Steam"], domains: ["steampowered.com", "steamcommunity.com"], packages: ["com.valvesoftware.android.steam.community"], tokens: ["steam"] }),
  S("epicgames", "Epic Games", { slugs: ["epicgames"], names: ["Epic Games", "Epic"], domains: ["epicgames.com"], packages: ["com.epicgames.portal"], tokens: ["epicgames"] }),
  S("roblox", "Roblox", { names: ["Roblox"], domains: ["roblox.com"], packages: ["com.roblox.client"], tokens: ["roblox"] }),
  S("minecraft", "Minecraft", { names: ["Minecraft"], domains: ["minecraft.net"], packages: ["com.mojang.minecraftpe"], tokens: ["minecraft"] }),
  S("riotgames", "Riot Games", { slugs: ["riotgames"], names: ["Riot Games", "Riot"], domains: ["riotgames.com"], packages: ["com.riotgames.leagueoflegends"], tokens: ["riotgames"] }),
  S("ubisoft", "Ubisoft", { names: ["Ubisoft"], domains: ["ubisoft.com"], packages: ["com.ubisoft"], tokens: ["ubisoft"] }),
  S("nintendo", "Nintendo", { names: ["Nintendo"], domains: ["nintendo.com"], packages: [], tokens: ["nintendo"] }),
  S("playstation", "PlayStation", { slugs: ["playstation"], names: ["PlayStation", "PSN"], domains: ["playstation.com"], packages: ["com.playstation.android"], tokens: ["playstation"] }),
  S("ea", "EA", { slugs: ["ea", "electronicarts"], names: ["EA", "Electronic Arts"], domains: ["ea.com"], packages: ["com.ea.gameeafifa14_na"], tokens: ["electronicarts"] }),
  // --- FocusLock itself (special-case local copy) ---
  S("focuslock", "FocusLock", {
    names: ["FocusLock", "Focus Lock"],
    domains: ["focuslock.app"],
    packages: ["com.focuslock.desktop", "com.focuslock"],
    tokens: ["focuslock"],
    localCopy: path.join(root, "desktop", "src-tauri", "icons", "128x128@2x.png"),
  }),
];

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) FocusLock target-icon fetcher";
const TIMEOUT_MS = 20000;

async function fetchBuffer(url) {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "image/*,*/*" },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return { buf, contentType: res.headers.get("content-type") || "" };
}

async function trySimpleIcons(slugs) {
  for (const slug of slugs) {
    try {
      const { buf } = await fetchBuffer(`https://cdn.simpleicons.org/${encodeURIComponent(slug)}`);
      const head = buf.subarray(0, 512).toString("utf8");
      if (buf.length > 50 && (head.includes("<svg") || head.trimStart().startsWith("<"))) {
        return { buf, ext: "svg", source: `simpleicons:${slug}` };
      }
    } catch { /* try next slug */ }
  }
  return null;
}

function sniffImage(buf) {
  if (buf.length < 8) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.subarray(0, 3).toString("ascii") === "GIF") return "gif";
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return "ico";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  const head = buf.subarray(0, 512).toString("utf8");
  if (head.includes("<svg")) return "svg";
  return null;
}

async function tryFavicon(domains) {
  // Full host first (docs.google.com keeps its own icon), then registrable.
  const candidates = [];
  for (const domain of domains || []) {
    const full = String(domain).toLowerCase().replace(/^www\./, "");
    candidates.push(full, registrableDomain(full));
  }
  const seen = new Set();
  for (const host of candidates) {
    if (!host || seen.has(host)) continue;
    seen.add(host);
    try {
      const { buf } = await fetchBuffer(
        `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`,
      );
      const ext = sniffImage(buf);
      if (ext && buf.length > 100) return { buf, ext, source: `favicon:${host}` };
    } catch { /* try next host */ }
  }
  // Tertiary: the site's own /favicon.ico (Google 404s with a generic globe
  // for hosts that declare no favicon, which we do not want to ship).
  for (const host of candidates) {
    if (!host || seen.has(`direct:${host}`)) continue;
    seen.add(`direct:${host}`);
    try {
      const { buf } = await fetchBuffer(`https://${host}/favicon.ico`);
      const ext = sniffImage(buf);
      if (ext && buf.length > 100) return { buf, ext, source: `direct-favicon:${host}` };
    } catch { /* try next host */ }
  }
  return null;
}

async function resolveEntry(entry) {
  const fileBase = String(entry.slug || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (entry.localCopy) {
    try {
      const buf = await readFile(entry.localCopy);
      const ext = sniffImage(buf);
      if (ext) return { fileBase, buf, ext, source: `local:${path.relative(root, entry.localCopy)}` };
    } catch { /* fall through */ }
  }
  const slugs = entry.slugs && entry.slugs.length ? entry.slugs : [entry.slug];
  const simple = await trySimpleIcons(slugs);
  if (simple) return { fileBase, ...simple };
  const fav = await tryFavicon(entry.domains);
  if (fav) return { fileBase, ...fav };
  return { fileBase, skipped: true };
}

async function main() {
  const seeds = SEED.filter((e) => !e.skip);
  await mkdir(publicDir, { recursive: true });
  // Clear managed files so removed seeds cannot linger (re-runnable generation).
  for (const name of await readdir(publicDir)) {
    if (MANAGED.test(name) || name === "index.json") {
      await rm(path.join(publicDir, name), { force: true });
    }
  }

  const results = new Array(seeds.length);
  let next = 0;
  const CONCURRENCY = 8;
  async function worker() {
    while (next < seeds.length) {
      const i = next++;
      results[i] = await resolveEntry(seeds[i]);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const icons = {};
  const byName = {}, byDomain = {}, byPackage = {}, byToken = {};
  const collisions = [];
  const put = (map, key, file, kind) => {
    if (!key) return;
    if (Object.prototype.hasOwnProperty.call(map, key) && map[key] !== file) {
      collisions.push(`${kind} "${key}": ${map[key]} kept, ${file} ignored`);
      return;
    }
    map[key] = file;
  };

  let okSimple = 0, okFavicon = 0, okLocal = 0;
  const skipped = [];
  console.log("slug".padEnd(20), "file".padEnd(28), "source");
  for (let i = 0; i < seeds.length; i++) {
    const entry = seeds[i];
    const r = results[i];
    if (r.skipped) {
      skipped.push(entry.slug);
      console.log(String(entry.slug).padEnd(20), "(skipped)".padEnd(28), "SKIPPED");
      continue;
    }
    const file = `${r.fileBase}.${r.ext}`;
    if (r.source.startsWith("simpleicons:")) okSimple++;
    else if (r.source.startsWith("favicon:") || r.source.startsWith("direct-favicon:")) okFavicon++;
    else okLocal++;
    await writeFile(path.join(publicDir, file), r.buf);
    const names = [...new Set((entry.names || []).map((n) => String(n).toLowerCase()))];
    const domains = [...new Set((entry.domains || []).map((d) => String(d).toLowerCase().replace(/^www\./, "")))];
    const packages = [...new Set((entry.packages || []).map((p) => String(p).toLowerCase()))];
    const tokens = [...new Set((entry.tokens || []).map((t) => normalizeName(t)).filter((t) => t.length >= 3))];
    icons[file] = { slug: r.fileBase, label: entry.label, source: r.source, names, domains, packages, tokens };
    console.log(String(entry.slug).padEnd(20), file.padEnd(28), r.source, `(${r.buf.length}B)`);
  }

  // Lookup maps: full keys first (pass 1), derived registrable domains after (pass 2).
  for (const [file, icon] of Object.entries(icons)) {
    for (const name of icon.names) put(byName, normalizeName(name), file, "name");
    put(byName, normalizeName(icon.slug), file, "name-slug");
    for (const d of icon.domains) put(byDomain, d, file, "domain");
    for (const p of icon.packages) put(byPackage, p, file, "package");
    for (const t of icon.tokens) put(byToken, t, file, "token");
  }
  for (const [file, icon] of Object.entries(icons)) {
    for (const d of icon.domains) put(byDomain, registrableDomain(d), file, "registrable-domain");
  }

  const manifest = { version: 1, generatedBy: "scripts/fetch-target-icons.mjs", icons, byName, byDomain, byPackage, byToken };
  const json = JSON.stringify(manifest, null, 2) + "\n";
  await writeFile(path.join(publicDir, "index.json"), json);
  await mkdir(path.dirname(manifestSrcPath), { recursive: true });
  await writeFile(manifestSrcPath, json);

  if (collisions.length) {
    console.log("\nCollisions (first brand wins):");
    for (const c of collisions) console.log("  " + c);
  }
  console.log(`\nCoverage: seed=${seeds.length} simpleicons=${okSimple} favicon-fallback=${okFavicon} local-copy=${okLocal} skipped=${skipped.length}`);
  if (skipped.length) console.log("Skipped:", skipped.join(", "));
  console.log(`Wrote ${Object.keys(icons).length} icons to ${path.relative(root, publicDir)} + manifest (${json.length}B) to src/targetIcons.json and public/index.json`);
  if (skipped.length) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
