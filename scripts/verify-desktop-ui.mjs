// Deterministic UI walkthroughs for the real desktop React components.
// All persistence, auth, Convex, and Tauri calls are local fixtures.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "build/ui-verification");
await mkdir(out, { recursive: true });

function resolvePackage(name) {
  const candidates = [
    process.env[`${name.replaceAll("-", "_").toUpperCase()}_PATH`],
    path.join(root, "desktop"),
    path.join(root, "extension"),
    root,
  ].filter(Boolean);
  let lastError;
  for (const base of candidates) {
    try { return createRequire(path.join(base, "package.json")).resolve(name); }
    catch (error) { lastError = error; }
  }
  throw new Error(`Could not resolve ${name}; install it in desktop/ or extension/. ${lastError}`);
}

const playwright = await import(pathToFileURL(resolvePackage("playwright-core")));
const chromium = playwright.chromium || playwright.default?.chromium;
const { build } = await import(pathToFileURL(resolvePackage("esbuild")));

const fixture = {
  signedIn: true,
  nuke: { isActive: false },
  blocker: { visible: true, reason: "boundary", target: "youtube.com" },
  repair: { browser: "chrome.exe", appId: "chrome.exe", graceRemainingSeconds: 35, reason: "extension_missing" },
  dashboard: {
    state: { creditBalanceSeconds: 7380 },
    apps: [
      { packageName: "com.code.editor", appName: "Code Editor", isBlocked: false, category: "Windows" },
      { packageName: "com.spotify", appName: "Spotify", isBlocked: false, category: "Music" },
      { packageName: "com.youtube.desktop", appName: "YouTube", isBlocked: true, category: "Video" },
    ],
    sites: [
      { domain: "youtube.com", displayName: "YouTube", isBlocked: true, category: "Video" },
      { domain: "reddit.com", displayName: "Reddit", isBlocked: true, category: "Social" },
      { domain: "docs.google.com", displayName: "Google Docs", isBlocked: false, category: "Work" },
    ],
    permanentBlocks: [], limits: [], schedules: [], records: [], sessions: [],
    prefs: { strictMode: false, strictEndsAt: 0, strictPreset: "custom", workRatio: 4, taskBonusMinutes: 5 },
  },
  groups: [{ groupId: "study", name: "Study group", dailyLimitMinutes: 60, members: [
    { targetKind: "app", targetKey: "com.code.editor", targetLabel: "Code Editor" },
    { targetKind: "website", targetKey: "docs.google.com", targetLabel: "Google Docs" },
  ] }],
  devices: [{ deviceId: "windows-ui", name: "Review PC", platform: "windows", trackingStatus: "active", lastSeen: Date.now() }],
  ticktick: { revision: 1, connection: null },
  usage: {
    totalTrackedSeconds: 6840,
    devices: [{ deviceId: "windows-ui", trackedSeconds: 3240, name: "Review PC", platform: "windows" }],
    targets: [{ targetKind: "app", targetKey: "com.code.editor", targetLabel: "Code Editor", trackedSeconds: 900, deviceIds: ["windows-ui"] }],
  },
};

const authStub = `import {useSyncExternalStore} from 'react';const subscribe=f=>{window.addEventListener('fixture-change',f);return()=>window.removeEventListener('fixture-change',f)};export function useFocusAuth(){useSyncExternalStore(subscribe,()=>window.__fixtureVersion,()=>window.__fixtureVersion);return {user:window.__fixture.signedIn?{id:'ui-review',name:'UI Review',email:'review@example.test'}:null,loading:Boolean(window.__fixture.loading),error:null,signInInBrowser:async()=>{window.__calls.push({kind:'auth',action:'signInInBrowser'})},signOut:async()=>{window.__calls.push({kind:'auth',action:'signOut'})},getSyncToken:async()=> 'fixture-token'}};export function ClerkWebAuthProvider({children}){return children};export function DesktopBrowserAuthProvider({children}){return children}`;
const durableStub = `export const accountClient=()=>({mutation:async()=>({}),query:async()=>({revision:1,connection:window.__fixture.ticktick?.connection||null})});export async function flushMutations(){return new Map()};export function useMutationReplay(){};export function useDurableMutation(ref){return async(args)=>{window.__calls.push({kind:'mutation',ref:String(ref),args});if(String(ref).includes('saveGroups'))window.__fixture.groups=args.groups||[];if(String(ref).includes('recordWork')){window.__fixture.dashboard.records=[args,...(window.__fixture.dashboard.records||[])];}if(String(ref).includes('setBlockedWebsite')){if(window.__fixture.rejectedSite===args.domain)return {applied:false};window.__fixture.dashboard.sites=window.__fixture.dashboard.sites.filter(x=>x.domain!==args.domain);window.__fixture.dashboard.sites.push({...args,displayName:args.displayName||args.domain,category:'Custom'})}window.__fixtureVersion++;window.dispatchEvent(new Event('fixture-change'));return {applied:true,duplicate:false}}}`;
const clerkStub = `import React from 'react';export function SignIn(){return React.createElement('div',{className:'fixture-sign-in'},'Clerk sign-in fixture')};export function ClerkProvider({children}){return children};export function useAuth(){return {isSignedIn:true}}`;
const convexStub = `import React,{useSyncExternalStore} from 'react';const subscribe=f=>{window.addEventListener('fixture-change',f);return()=>window.removeEventListener('fixture-change',f)};const version=()=>window.__fixtureVersion;export const Authenticated=({children})=>children;export const Unauthenticated=()=>null;export const AuthLoading=()=>null;export function ConvexProvider({children}){return children};export function ConvexProviderWithClerk({children}){return children};export function ConvexReactClient(){return {}};export function useQuery(ref,args){useSyncExternalStore(subscribe,version,version);if(args==='skip')return undefined;const k=String(ref),f=window.__fixture;if(f.crash)throw new Error('Fixture render failure');if(k.includes('getDashboard')||k.includes('getConfiguration'))return f.waiting?undefined:{...f.dashboard,groups:f.groups};if(k.includes('getState'))return {state:f.dashboard.state};if(k.includes('getHistory'))return {records:f.dashboard.records,sessions:[]};if(k.includes('getUsageSummary'))return f.usage;if(k.includes('listDevices'))return f.devices;if(k.includes('listGroups'))return f.groups;if(k.includes('getNuke'))return f.nuke;if(k.includes('getConnection'))return f.ticktick||{revision:1,connection:null};if(k.includes('getGuardian'))return null;if(k.includes('getApprovalState'))return null;return undefined};export function useMutation(ref){return async args=>{window.__calls.push({kind:'mutation',ref:String(ref),args});if(String(ref).includes('completeMeditation')){window.__fixture.nuke={...window.__fixture.nuke,meditationCompletedAt:Date.now()};window.__fixtureVersion++;window.dispatchEvent(new Event('fixture-change'))}if(String(ref).includes('saveConnection')){const nextRev=((window.__fixture.ticktick?.revision)||1)+1;window.__fixture.ticktick={revision:nextRev,connection:args?.connection||null};window.__fixtureVersion++;window.dispatchEvent(new Event('fixture-change'));return {applied:true,revision:nextRev}}return {applied:true}}};export function useAction(ref){return async args=>{window.__calls.push({kind:'action',ref:String(ref),args});return {reply:'Fixture check-in response'}}}`;
const apiStub = `export const api={focus:{getDashboard:'focus.getDashboard',getConfiguration:'focus.getConfiguration',getState:'focus.getState',getHistory:'focus.getHistory',getAccount:'focus.getAccount',savePrefs:'focus.savePrefs',recordWork:'focus.recordWork',saveBlockedApps:'focus.saveBlockedApps',saveBlockedWebsites:'focus.saveBlockedWebsites',setBlockedWebsite:'focus.setBlockedWebsite'},devices:{heartbeat:'devices.heartbeat',listDevices:'devices.listDevices'},usage:{recordUsageBatch:'usage.recordUsageBatch',getUsageSummary:'usage.getUsageSummary',listKnownTargets:'usage.listKnownTargets'},ticktick:{getConnection:'ticktick.getConnection',saveConnection:'ticktick.saveConnection'},groups:{listGroups:'groups.listGroups',saveGroups:'groups.saveGroups'},strictApproval:{getGuardian:'strictApproval.getGuardian',getApprovalState:'strictApproval.getApprovalState',configureGuardian:'strictApproval.configureGuardian',requestApprovalEmail:'strictApproval.requestApprovalEmail'},nuke:{getNuke:'nuke.getNuke',activate:'nuke.activate',completeMeditation:'nuke.completeMeditation',checkin:'nuke.checkin'}};`;
const tauriStub = `export async function invoke(command,args){window.__calls.push({kind:'invoke',command,args});const f=window.__fixture;if(command==='get_frog_policy')return f.frogPolicy||{enabled:false,locked:false,emergencyDisabled:false,essentialAppIds:[],essentialDomains:[]};if(command==='get_tracking_snapshot')return {device:{id:'windows-ui',name:'Review PC',platform:'windows',createdAtMs:Date.now()},current:{capturedAtMs:Date.now(),appId:'com.code.editor',appName:'Code Editor',windowTitle:'UI fixture',deviceId:'windows-ui',deviceName:'Review PC',idle:false,blocked:false},usage:[],running:true,blockedTargets:{appIds:[],domains:[]},config:{sampleIntervalMs:5000,idleThresholdSeconds:120,captureBrowserDomains:true}};if(command==='get_tracker_status')return f.trackerStatus||{running:true,enforcementActive:true};if(command==='get_device_identity')return {id:'windows-ui',name:'Review PC',platform:'windows',createdAtMs:Date.now()};if(command==='get_permanent_targets')return f.permanentTargets||[];if(command==='get_blocker_state')return f.blocker;if(command==='get_browser_repair_state')return f.repair;if(command==='add_permanent_targets')return {added:args?.appIds||[],rejected:[]};if(command==='get_app_icon')return null;if(command==='get_void_launcher_status')return {running:false};if(command==='get_restricted_browsing')return f.restrictedBrowsing||{sites:[],topics:[],model:null};if(command==='set_restricted_browsing'){f.restrictedBrowsing=args?.settings||{sites:[],topics:[],model:null};return f.restrictedBrowsing;}if(command==='check_restricted_browsing')return {ok:true};if(command==='ticktick_verify_token')return {valid:true,userName:'Review User (2 projects)',projectsCount:2};if(command==='ticktick_fetch_sync_data')return {expiredOrUnauthorized:false,error:null,focusAvailable:true,projectsCount:2,completedTodayCount:1,completedToday:[{id:'done-1',title:'Review design tokens',projectId:'p1',projectName:'FocusLock',status:2,priority:3,completedMillis:Date.now()-60000}],openTasks:[{id:'open-1',title:'Ship TickTick Desktop Sync',projectId:'p1',projectName:'FocusLock',status:0,priority:5}],focusSessions:[{recordId:'ticktick_focus_0_fx1',focusType:0,title:'Morning Deep Work',durationMinutes:25,timestamp:Date.now()-120000,projectName:'FocusLock'}],fetchedAtMs:Date.now()};if(command==='ticktick_cancel_oauth')return undefined;return undefined};`;
const windowStub = `export function getCurrentWindow(){return {startDragging:async()=>{window.__calls.push({kind:'window',action:'startDragging'})}}}`;

const entry = path.join(out, "desktop-ui-entry.tsx");
await writeFile(entry, `import ${JSON.stringify(path.join(root, "desktop/src/main.tsx"))};`);
const requireFrom = createRequire(path.join(root, "desktop", "package.json"));
const result = await build({
  absWorkingDir: path.join(root, "desktop"), nodePaths: [path.join(root, "desktop/node_modules")],
  entryPoints: [entry], bundle: true, write: false, format: "iife", platform: "browser", target: "es2020", jsx: "automatic",
  define: { "import.meta.env.VITE_CONVEX_URL": "window.__FIXTURE_ENV__.VITE_CONVEX_URL", "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": "window.__FIXTURE_ENV__.VITE_CLERK_PUBLISHABLE_KEY", "import.meta.env.VITE_TICKTICK_CLIENT_ID": '""', "import.meta.env.VITE_TICKTICK_CLIENT_SECRET": '""' },
  plugins: [{ name: "desktop-fixtures", setup(b) {
    const normalized = a => String(a.importer).replace(/\\/g, "/");
    const fromDesktop = a => normalized(a).includes("/desktop/src/");
    const fromApp = a => normalized(a).endsWith("/desktop/src/App.tsx");
    b.onResolve({ filter: /^react$/ }, () => ({ path: requireFrom.resolve("react") }));
    b.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: requireFrom.resolve("react-dom/client") }));
    b.onResolve({ filter: /^\.\/auth$/ }, a => fromDesktop(a) ? ({ path: "auth", namespace: "fixture" }) : undefined);
    b.onResolve({ filter: /^\.\/durableSync$/ }, a => fromDesktop(a) ? ({ path: "durable", namespace: "fixture" }) : undefined);
    b.onResolve({ filter: /convex[\\/]react$/ }, () => ({ path: "convex", namespace: "fixture" }));
    b.onResolve({ filter: /convex[\\/]react-clerk$/ }, () => ({ path: "convex-clerk", namespace: "fixture" }));
    b.onResolve({ filter: /clerk-react$/ }, () => ({ path: "clerk", namespace: "fixture" }));
    b.onResolve({ filter: /@tauri-apps[\\/]api[\\/]core$/ }, () => ({ path: "tauri", namespace: "fixture" }));
    b.onResolve({ filter: /@tauri-apps[\\/]api[\\/]window$/ }, () => ({ path: "window", namespace: "fixture" }));
    b.onResolve({ filter: /_generated/ }, () => ({ path: "api", namespace: "fixture" }));
    b.onResolve({ filter: /\.css$/ }, a => ({ path: path.resolve(a.resolveDir, a.path), namespace: "fixture-css" }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, a => ({ contents: ({ auth: authStub, durable: durableStub, convex: convexStub, "convex-clerk": `export const ConvexProviderWithClerk=({children})=>children`, clerk: clerkStub, tauri: tauriStub, window: windowStub, api: apiStub })[a.path], loader: "js" }));
    b.onLoad({ filter: /.*/, namespace: "fixture-css" }, async a => {
      const tokens = await readFile(path.join(root, "desktop/src/theme-tokens.css"), "utf8");
      const css = tokens + "\n" + (await readFile(a.path, "utf8")).replace(/@import\\s+[\"'][^\"']+[\"'];/g, "");
      return { contents: `const s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s)`, loader: "js" };
    });
  }}],
});
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script>${result.outputFiles[0].text}</script></body></html>`;
const browser = await chromium.launch({ headless: true });
const errors = [];

async function openPage(state = {}, hash = "") {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" });
  await context.addInitScript((data) => {
    if (!data.state.firstRun) localStorage.setItem("focuslock.welcome.v1.ui-review", "done");
    if (data.state.frogPolicy?.enabled) {
      const today = new Date();
      const cycle = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')].join('-');
      for (const [key, value] of Object.entries({ cycle_date: cycle, enabled: 1, setup_complete: 1, armed: 1, wake_hour: 0, required_minutes: 1 })) {
        localStorage.setItem("focuslock_desktop_frog_" + key, String(value));
      }
    }
    window.__fixture = structuredClone(data.fixture);
    Object.assign(window.__fixture, data.state);
    window.__FIXTURE_ENV__ = data.state.environment || { VITE_CONVEX_URL: "https://ui-review.convex.cloud", VITE_CLERK_PUBLISHABLE_KEY: "pk_test_fixture" };
    window.__fixtureVersion = 0;
    window.__calls = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback(callback, once = false) {
        const callbacks = window.__tauriCallbacks ||= {};
        const id = String(Object.keys(callbacks).length + 1);
        callbacks[id] = callback;
        if (once) callbacks[id].once = true;
        return id;
      },
      unregisterCallback(id) { delete window.__tauriCallbacks?.[id]; },
      invoke(command, args) {
        if (command === "plugin:event|listen") return Promise.resolve(1);
        if (command === "plugin:event|unlisten") return Promise.resolve();
        return Promise.resolve(undefined);
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  }, { fixture, state });
  // Serve the real bundled pack icons so Boundaries screenshots show the
  // actual SVG/PNG artwork (fulfilling them with HTML made every pack <img>
  // fail decode, hiding it and leaving only the letter fallback).
  await context.route("**/*", async route => {
    const pathname = new URL(route.request().url()).pathname;
    const pack = pathname.match(/^\/target-icons\/([\w.-]+)$/);
    if (pack) {
      try {
        const body = await readFile(path.join(root, "desktop/public/target-icons", pack[1]));
        const type = pack[1].endsWith(".png") ? "image/png"
          : /\.(jpe?g)$/.test(pack[1]) ? "image/jpeg"
          : pack[1].endsWith(".webp") ? "image/webp"
          : "image/svg+xml";
        return route.fulfill({ contentType: type, body });
      } catch { /* fall through to the HTML fixture */ }
    }
    return route.fulfill({ contentType: "text/html", body: html });
  });
  const page = await context.newPage();
  if (state.fakeClock) await page.clock.install();
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => { if (!state.crash) errors.push(`${hash || "app"}: ${e.message}`); });
  await page.goto(`http://focuslock.test/${hash}`);
  return { context, page };
}

async function assertInsideViewport(page, locator, label) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(box, `${label} has a visible bounding box`);
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1,
    `${label} fits the ${viewport.width}x${viewport.height} viewport after scrolling (${JSON.stringify(box)})`);
}

try {
  // A fresh Windows account gets real setup. Returning users can replay or skip.
  {
    const { page, context } = await openPage({ firstRun: true });
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Pick one thing." }).waitFor();
    await page.setViewportSize({ width: 1000, height: 720 });
    await page.screenshot({ path: path.join(out, "desktop-ui-welcome.png") });
    await dialog.getByLabel(/Session goal/).fill("Finish the essay");
    await dialog.getByRole("button", { name: "50 min" }).click();
    await dialog.getByRole("button", { name: /Continue/ }).click();
    await dialog.getByRole("button", { name: /Instagram/ }).click();
    await dialog.getByRole("button", { name: /Continue/ }).click();
    await dialog.getByText("Finish the essay").waitFor();
    assert.equal(await page.evaluate(() => window.__calls.filter(x => x.ref?.includes("setBlockedWebsite")).length), 0, "Setup waits for explicit confirmation");
    await page.setViewportSize({ width: 390, height: 480 });
    await assertInsideViewport(page, dialog.getByRole("button", { name: "Start focus" }), "Start setup in short window");
    await page.screenshot({ path: path.join(out, "desktop-ui-welcome-short.png") });
    await dialog.getByRole("button", { name: "Start focus" }).click();
    await page.getByRole("button", { name: "Pause" }).waitFor();
    assert.ok(await page.evaluate(() => window.__calls.some(x => x.ref?.includes("setBlockedWebsite") && x.args.domain === "instagram.com" && x.args.isBlocked)));
    await page.getByLabel("For later").fill("Check the bibliography");
    await page.reload();
    await page.getByRole("button", { name: "Resume" }).waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal(await page.getByLabel("For later").inputValue(), "Check the bibliography");
    await page.getByText("Finish the essay").waitFor();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: /Windows setup/ }).click();
    await dialog.getByRole("button", { name: "Skip setup" }).click();
    assert.equal(await dialog.count(), 0);
    await context.close();
  }
  {
    const { page, context } = await openPage({ fakeClock: true, trackerStatus: { running: true, enforcementActive: false } });
    await page.getByRole("button", { name: "No active blocks" }).click();
    await page.locator(".boundaries-segment").waitFor({ state: "attached" });
    await page.getByRole("button", { name: "Focus", exact: true }).click();
    await page.getByLabel("Session goal").fill("Review sources");
    await page.getByRole("button", { name: "Custom" }).click();
    await page.getByLabel("Custom minutes").fill("1");
    await page.getByRole("button", { name: "Set", exact: true }).click();
    await page.getByRole("button", { name: "Start focus" }).click();
    await page.getByRole("button", { name: "Open quiet view" }).click();
    await page.screenshot({ path: path.join(out, "desktop-ui-quiet.png") });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Open quiet view" }).waitFor();
    await page.clock.fastForward(61_000);
    await page.getByRole("button", { name: "5 min break", exact: true }).click();
    await page.clock.fastForward(301_000);
    await page.getByRole("button", { name: "Back to focus" }).click();
    const records = await page.evaluate(() => window.__calls.filter(x => x.ref?.includes("recordWork")).map(x => x.args));
    assert.equal(records.length, 1, "One credit for focus and none for break");
    assert.equal(records[0].title, "Review sources");
    assert.equal(records[0].durationMinutes, 1);
    await context.close();
  }
  {
    const { page, context } = await openPage({ firstRun: true, rejectedSite: "x.com" });
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /Continue/ }).click();
    await dialog.getByRole("button", { name: /Instagram/ }).click();
    await dialog.getByRole("button", { name: /^X/ }).click();
    await dialog.getByRole("button", { name: /Continue/ }).click();
    await dialog.getByRole("button", { name: "Save for later" }).click();
    await dialog.getByText(/Already blocked instagram.com/).waitFor();
    await dialog.getByRole("button", { name: "Close setup" }).click();
    assert.equal(await page.evaluate(() => localStorage.getItem("focuslock.welcome.v1.ui-review")), null);
    await context.close();
  }
  {
    const { page, context } = await openPage({ waiting: true, fakeClock: true });
    await page.locator(".sk-hero").waitFor();
    await page.clock.fastForward(9000);
    await page.getByRole("button", { name: "Retry sync" }).click();
    await page.evaluate(() => {
      window.__fixture.waiting = false;
      window.__fixtureVersion++;
      window.dispatchEvent(new Event('fixture-change'));
    });
    await page.getByRole("button", { name: "Start focus" }).waitFor();
    await context.close();
  }
  {
    const { page, context } = await openPage({ fakeClock: true, frogPolicy: { enabled: true, setupComplete: true, appIds: ["code.exe"], domains: [] } });
    await page.getByRole("button", { name: "Choose task here" }).click();
    await page.getByLabel("Today's priority").fill("Practice integration");
    await page.getByRole("button", { name: "Use this task" }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.evaluate(() => window.dispatchEvent(new Event("focuslock:open-main")));
    await page.getByRole("button", { name: "Mark Practice integration complete" }).waitFor();
    await page.getByRole("button", { name: "Custom" }).click();
    await page.getByLabel("Custom minutes").fill("1");
    await page.getByRole("button", { name: "Set", exact: true }).click();
    await page.getByRole("button", { name: "Start focus" }).click();
    await page.clock.fastForward(61_000);
    await page.getByText("1m tracked").waitFor();
    await page.getByRole("button", { name: "Mark Practice integration complete" }).click();
    await page.getByText("Complete for today").waitFor();
    await context.close();
  }
  // Signed-in main app: all five tabs and basic Focus interactions.
  const { context, page } = await openPage();
  await page.locator(".app-frame").waitFor();
  const tabs = ["Focus", "Boundaries", "Permalock", "Settings", "Account"];
  for (const viewport of [{ width: 1280, height: 900, name: "wide" }, { width: 1000, height: 720, name: "1000x720" }, { width: 390, height: 720, name: "390x720" }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const tab of tabs) {
      await page.getByRole("button", { name: tab, exact: true }).click();
      assert.match(await page.locator(".nav-button.active").innerText(), new RegExp(tab, "i"));
      const buttons = page.locator(".rail nav .nav-button");
      assert.equal(await buttons.count(), 5, "All five navigation buttons are present");
      if (viewport.width < 900) {
        const rects = await buttons.evaluateAll(nodes => nodes.map(node => {
          const r = node.getBoundingClientRect();
          return { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
        }));
        const rail = await page.locator(".rail nav").boundingBox();
        assert.ok(rects.every(r => Math.abs(r.top - rects[0].top) < 1), `Mobile navigation stays in one row at ${viewport.width}px`);
        assert.ok(rects.every(r => r.left >= rail.x && r.right <= rail.x + rail.width && r.top >= rail.y && r.bottom <= rail.y + rail.height), `Navigation buttons fit inside rail at ${viewport.width}px`);
        assert.equal(await page.locator(".rail-avatar").evaluate(node => getComputedStyle(node).display), "none", "Rail avatar is hidden in compact navigation");
      }
      if (tab === "Boundaries") {
        // Let pack icons finish loading (and their letter fallbacks hide)
        // so the screenshot shows the settled icon boxes, not mid-load.
        await page.waitForFunction(() => {
          const imgs = [...document.querySelectorAll("img.target-icon-img")];
          const letter = document.querySelector('.boundary-column[data-kind="sites"] .target-icon-letter');
          return imgs.length > 0 && imgs.every(img => img.complete)
            && letter && getComputedStyle(letter).opacity === "0";
        }).catch(() => {});
      }
      await page.screenshot({ path: path.join(out, `desktop-ui-${tab.toLowerCase()}-${viewport.name}.png`), fullPage: true, animations: "disabled" });
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Focus", exact: true }).click();
  await page.getByRole("button", { name: "Start focus" }).click();
  assert.equal(await page.getByRole("button", { name: "Pause" }).count(), 1, "Focus timer starts");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Focus", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Pause" }).count(), 1, "Running focus timer survives tab navigation");
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("button", { name: "Keep session" }).click();
  await page.getByRole("button", { name: "Resume" }).click();
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("button", { name: "Discard session" }).click();
  await page.getByRole("button", { name: "Log work", exact: true }).click();
  await page.getByLabel("Work minutes").fill("2.5");
  await page.locator("#manual-log").getByRole("button", { name: "Log work" }).click();
  await page.getByText("Enter work minutes between 1 and 480.").waitFor();
  await page.getByLabel("Work minutes").fill("35");
  await page.getByLabel("Tasks finished").fill("2");
  await page.getByLabel("Work title").fill("Fixture work log");
  await page.locator("#manual-log").getByRole("button", { name: "Log work" }).click();
  await page.getByText(/Logged 35m \+ 2 tasks/).waitFor();
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("recordWork"))), "Manual log uses fixture mutation");

  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await page.getByText("Fixture work log", { exact: true }).waitFor();
  await page.getByRole("button", { name: "7 days", exact: true }).click();
  await page.screenshot({ path: path.join(out, "desktop-ui-activity.png"), fullPage: true });
  await page.getByRole("button", { name: "Session", exact: true }).click();

  // Boundaries app/site, zero-jank toggle stability, auto-merge, and add-site dialog.
  await page.getByRole("button", { name: "Boundaries", exact: true }).click();
  assert.equal(await page.locator(".boundaries-segment button").count(), 3, "Boundaries segmented control has Groups/Applications/Websites buttons");
  // Wide viewport (1280px): segmented control hidden, all three columns visible.
  assert.equal(await page.locator(".boundaries-segment").isVisible(), false, "Segmented control is hidden at wide Boundaries viewport");
  for (const columnKind of ["groups", "apps", "sites"]) {
    assert.ok(await page.locator(`.boundary-column[data-kind="${columnKind}"]`).isVisible(), `Wide Boundaries shows the ${columnKind} column`);
  }
  // Real icons + right-side usage. Resolution: local pack first (bundled
  // /target-icons/<file>), then Google favicon (sz=128), then the native exe
  // hook, then the letter. Fixture rows that miss the pack (Code Editor)
  // keep the letter; pack-hit fixtures (youtube.com, Spotify, Study group's
  // Google Docs member) render the bundled pack file.
  const youtubeFavicon = page.locator('.boundary-column[data-kind="sites"] .boundary-row', { hasText: "youtube.com" }).locator("img.target-icon-img");
  assert.match((await youtubeFavicon.getAttribute("src")) || "", /^\/(target-icons\/youtube\.svg|.*google\.com\/s2\/favicons\?domain=youtube\.com&sz=128)$/, "Website row shows local pack icon (or Google favicon fallback) over letter");
  const spotifyIcon = page.locator('.boundary-column[data-kind="apps"] .boundary-row', { hasText: "Spotify" }).locator("img.target-icon-img");
  assert.equal(await spotifyIcon.getAttribute("src"), "/target-icons/spotify.svg", "App row resolves pack icon by package token before the exe hook");
  const codeEditorRow = page.locator('.boundary-column[data-kind="apps"] .boundary-row', { hasText: "Code Editor" });
  assert.equal(await codeEditorRow.locator("img.target-icon-img").count(), 0, "Pack-miss app row keeps the letter fallback (no img)");
  const studyGroupIcon = page.locator('.boundary-column[data-kind="groups"] .boundary-row', { hasText: "Study group" }).locator("img.target-icon-img");
  assert.equal(await studyGroupIcon.getAttribute("src"), "/target-icons/googledocs.svg", "Group row falls back to first pack-hit member icon when the group name misses");
  // Pack artwork fits its fixed icon box and hides the letter behind it.
  // ViewBox-only SVGs have a large intrinsic size; the <img> must stay
  // absolutely inset within the relative, overflow:hidden box (its
  // bounding box inside the box's), and the letter fallback must reach
  // opacity 0 once the image loads — transparent SVG glyphs would
  // otherwise let the letter peek through/beside the icon.
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll("img.target-icon-img")];
    return imgs.length > 0 && imgs.every(img => img.complete);
  });
  for (const [scope, label] of [
    ['.boundary-column[data-kind="sites"] .boundary-row', "youtube.com"],
    ['.boundary-column[data-kind="apps"] .boundary-row', "Spotify"],
    ['.boundary-column[data-kind="groups"] .boundary-row', "Study group"],
  ]) {
    const row = page.locator(scope, { hasText: label });
    await row.scrollIntoViewIfNeeded();
    const iconBox = row.locator(".target-icon");
    const img = iconBox.locator("img.target-icon-img");
    const boxRect = await iconBox.boundingBox();
    const imgRect = await img.boundingBox();
    assert.ok(boxRect && imgRect, `${label} icon box and pack img have bounding boxes`);
    assert.ok(imgRect.x >= boxRect.x - 1 && imgRect.y >= boxRect.y - 1
      && imgRect.x + imgRect.width <= boxRect.x + boxRect.width + 1
      && imgRect.y + imgRect.height <= boxRect.y + boxRect.height + 1,
      `${label} pack icon fits inside its icon box (${JSON.stringify(imgRect)} within ${JSON.stringify(boxRect)})`);
    assert.ok(imgRect.width <= boxRect.width + 1 && imgRect.height <= boxRect.height + 1,
      `${label} pack icon is no larger than its icon box`);
    const boxStyle = await iconBox.evaluate(node => {
      const cs = getComputedStyle(node);
      return { position: cs.position, overflow: cs.overflow, width: cs.width, height: cs.height };
    });
    assert.equal(boxStyle.position, "relative", `${label} icon box is position:relative`);
    assert.equal(boxStyle.overflow, "hidden", `${label} icon box clips overflow`);
    assert.equal(boxStyle.width, "30px", `${label} icon box is 30px wide`);
    assert.equal(boxStyle.height, "30px", `${label} icon box is 30px tall`);
    const imgStyle = await img.evaluate(node => {
      const cs = getComputedStyle(node);
      return { position: cs.position, objectFit: cs.objectFit };
    });
    assert.equal(imgStyle.position, "absolute", `${label} pack img is absolutely positioned in its box`);
    assert.equal(imgStyle.objectFit, "contain", `${label} pack img uses object-fit:contain`);
    assert.equal(await img.evaluate(node => node.naturalWidth > 0), true, `${label} pack img loaded real artwork`);
    assert.equal(await iconBox.locator(".target-icon-letter").evaluate(node => getComputedStyle(node).opacity), "0",
      `${label} letter fallback is hidden behind the loaded pack icon`);
  }
  assert.equal(await codeEditorRow.locator(".target-icon-letter").evaluate(node => getComputedStyle(node).opacity), "1",
    "Pack-miss app row keeps its letter fallback visible");
  assert.ok(await page.locator('.boundary-column[data-kind="apps"] .boundary-row .target-icon').count() >= 1, "App rows render a target icon (letter fallback for fixture apps)");
  assert.ok(await page.locator('.boundary-column[data-kind="groups"] .boundary-row .target-icon').count() >= 1, "Group rows render a target icon (letter fallback)");
  assert.match(await page.locator('.boundary-column[data-kind="apps"] .boundary-row-usage').first().innerText(), /\S+/, "App row shows right-side usage");
  assert.match(await page.locator('.boundary-column[data-kind="sites"] .boundary-row-usage').first().innerText(), /\S+/, "Site row shows right-side usage");
  assert.match(await page.locator('.boundary-column[data-kind="groups"] .boundary-row-usage').first().innerText(), /\S+/, "Group row shows right-side usage");

  const youtubeSwitch = page.getByRole("button", { name: /Allow youtube\.com|Block youtube\.com/ });
  await youtubeSwitch.scrollIntoViewIfNeeded();
  await youtubeSwitch.click();
  await page.getByText(/^(Allowed|Blocked) youtube\.com\.$/).waitFor();
  // Blocked-first ordering: youtube.com starts blocked, so toggling turns it
  // OFF — it re-sorts below the still-blocked reddit.com and its switch
  // flips back to "Block".
  await page.getByRole("button", { name: "Block youtube.com" }).waitFor();
  const siteRowTexts = await page.locator('.boundary-column[data-kind="sites"] .boundary-row').allInnerTexts();
  assert.match(siteRowTexts[0] || "", /reddit\.com/, "Blocked website sorts first after youtube.com toggled off");
  assert.ok(siteRowTexts.findIndex(text => text.includes("youtube.com")) > 0, "Toggled-off website re-sorts below blocked websites");
  await page.getByRole("button", { name: "Add Website" }).click();
  const siteDialog = page.getByRole("dialog", { name: "Add website" });
  await siteDialog.getByLabel("Website domain").fill("https://sample.example/path");
  await siteDialog.getByRole("button", { name: "Add Website" }).click();
  await page.getByText("sample.example", { exact: true }).waitFor();

  // Auto-merge panel detects YouTube + youtube.com and allows clean merging.
  await page.getByText(/1 similar app\/website match found/).waitFor();
  await page.getByRole("button", { name: /^Auto-merge/ }).click();
  await page.getByText("Auto-merged YouTube.").waitFor();
  // Auto-merged group row is plain (name + Includes); delete lives in detail.
  const youtubeRow = page.locator(".boundary-group-row", { hasText: "YouTube" });
  assert.equal(await youtubeRow.locator("img.target-icon-img").getAttribute("src"), "/target-icons/youtube.svg", "Auto-merged group row shows pack icon matched by group name");
  assert.equal(await youtubeRow.locator(".member-chip").count(), 0, "Group row shows no member chips");
  assert.match(await youtubeRow.innerText(), /Includes \d+/, "Group row subtitle shows member count");
  await page.getByRole("button", { name: "Open YouTube details" }).click();
  const youtubeDetail = page.getByRole("dialog", { name: "Group details" });
  await youtubeDetail.waitFor();
  assert.equal(await youtubeDetail.locator(".group-detail-member").count(), 2, "Group detail lists both merged members");
  assert.match(await youtubeDetail.innerText(), /Website/, "Group detail labels the website member");
  await youtubeDetail.getByRole("button", { name: "Delete YouTube" }).click();
  await page.getByText("Deleted YouTube.").waitFor();

  // Group create/edit forms. Only the in-memory Convex fixture is updated.
  await page.getByRole("button", { name: /New group/ }).click();
  const createGroup = page.getByRole("dialog", { name: "Create group" });
  await createGroup.getByLabel("Name").fill("Fixture group");
  const candidate = createGroup.locator(".picker-row:not(:disabled)");
  for (let i = 0; i < Math.min(2, await candidate.count()); i++) await candidate.nth(i).click();
  await createGroup.getByRole("button", { name: "Create group", exact: true }).click();
  await page.getByText("Created Fixture group.").waitFor();
  await page.getByRole("button", { name: "Open Fixture group details" }).click();
  const fixtureDetail = page.getByRole("dialog", { name: "Group details" });
  await fixtureDetail.getByRole("button", { name: "Edit", exact: true }).click();
  const editGroup = page.getByRole("dialog", { name: "Edit group" });
  await editGroup.getByLabel("Name").fill("Fixture group edited");
  await editGroup.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await editGroup.count(), 0, "Edit dialog cancels cleanly");

  // Merged-group shared toggles. Study group starts unblocked with a 60m limit
  // on (Code Editor app + docs.google.com site, both currently allowed).
  const studyRow = page.locator(".boundary-group-row", { hasText: "Study group" });
  assert.match(await studyRow.innerText(), /Includes 2/, "Study group row subtitle is just the member count");
  assert.equal(await page.locator(".boundary-group-list .member-chip").count(), 0, "Group rows show no member chips");
  assert.equal(await studyRow.getByRole("switch").count(), 1, "Group row has exactly one switch (Block)");
  const studyBlock = page.getByRole("switch", { name: "Block all in Study group" });
  await studyBlock.waitFor();
  assert.equal(await studyBlock.getAttribute("aria-checked"), "false", "Study group Block switch starts off");
  assert.doesNotMatch(await studyBlock.getAttribute("class") || "", /\b(on|mixed)\b/, "Study group Block switch starts neither on nor mixed");
  await studyBlock.click();
  await page.getByText(/Blocked merged group "Study group"\./).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Block all in Study group"]')?.getAttribute("aria-checked") === "true");
  assert.match(await studyBlock.getAttribute("class") || "", /\bon\b/, "Study group Block switch turns on after blocking all members");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("saveBlockedApps") && (x.args?.apps || []).some(a => a.packageName === "com.code.editor" && a.isBlocked === true))), "Group Block switch blocks member apps via saveBlockedApps");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("setBlockedWebsite") && x.args?.domain === "docs.google.com" && x.args?.isBlocked === true)), "Group Block switch blocks member websites via setBlockedWebsite");
  await studyBlock.click();
  await page.getByText(/Allowed merged group "Study group"\./).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Block all in Study group"]')?.getAttribute("aria-checked") === "false");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("saveBlockedApps") && (x.args?.apps || []).some(a => a.packageName === "com.code.editor" && a.isBlocked === false))), "Group Block switch unblocks member apps via saveBlockedApps");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("setBlockedWebsite") && x.args?.domain === "docs.google.com" && x.args?.isBlocked === false)), "Group Block switch unblocks member websites via setBlockedWebsite");

  // Limit switch lives in the group detail dialog and persists limitEnabled
  // immediately via saveGroups, minutes kept.
  await page.getByRole("button", { name: "Open Study group details" }).click();
  const studyDetail = page.getByRole("dialog", { name: "Group details" });
  await studyDetail.waitFor();
  const studyDetailText = await studyDetail.innerText();
  assert.match(studyDetailText, /Code Editor/, "Group detail lists the app member");
  assert.match(studyDetailText, /Google Docs/, "Group detail lists the website member");
  assert.match(studyDetailText, /Allowed/, "Group detail shows member blocked state");
  assert.match(studyDetailText, /60m\/day/, "Group detail shows the limit minutes");
  const studyLimit = studyDetail.getByRole("switch", { name: "Daily limit for Study group" });
  assert.equal(await studyLimit.getAttribute("aria-checked"), "true", "Study group Limit switch starts on");
  await studyLimit.click();
  await page.getByText(/Daily limit paused for "Study group"\./).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Daily limit for Study group"]')?.getAttribute("aria-checked") === "false");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("saveGroups") && (x.args?.groups || []).some(g => g.groupId === "study" && g.limitEnabled === false && g.dailyLimitMinutes === 60))), "Limit switch persists parked limit via saveGroups");
  await studyLimit.click();
  await page.getByText(/Daily limit resumed for "Study group"\./).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Daily limit for Study group"]')?.getAttribute("aria-checked") === "true");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("saveGroups") && (x.args?.groups || []).some(g => g.groupId === "study" && g.limitEnabled === true && g.dailyLimitMinutes === 60))), "Limit switch resumes limit via saveGroups");

  await studyDetail.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await studyDetail.count(), 0, "Group detail dialog closes");

  // Member delegation: the Code Editor row switch belongs to Study group, so
  // one click blocks the whole group (its switch reaching all-blocked proves
  // docs.google.com flipped too, not just the clicked member).
  await page.getByRole("button", { name: "Block Code Editor" }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Block all in Study group"]')?.getAttribute("aria-checked") === "true");
  assert.ok(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.ref.includes("setBlockedWebsite") && x.args?.domain === "docs.google.com" && x.args?.isBlocked === true)), "Member row toggle delegates to the whole merged group");
  await studyBlock.click();
  await page.getByText(/Allowed merged group "Study group"\./).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Block all in Study group"]')?.getAttribute("aria-checked") === "false");

  // Narrow viewport: segmented control switches between single columns.
  await page.setViewportSize({ width: 390, height: 720 });
  await page.getByRole("button", { name: /Groups/ }).click();
  assert.ok(await page.locator('.boundary-column[data-kind="groups"]').isVisible(), "Narrow Boundaries shows Groups column when Groups tab is active");
  assert.equal(await page.locator('.boundary-column[data-kind="apps"]').isVisible(), false, "Narrow Boundaries hides Applications column on Groups tab");
  assert.equal(await page.locator('.boundary-column[data-kind="sites"]').isVisible(), false, "Narrow Boundaries hides Websites column on Groups tab");
  await page.screenshot({ path: path.join(out, "desktop-ui-boundaries-groups-390.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: /Websites/ }).click();
  assert.ok(await page.locator('.boundary-column[data-kind="sites"]').isVisible(), "Narrow Boundaries shows Websites column when Websites tab is active");
  assert.equal(await page.locator('.boundary-column[data-kind="groups"]').isVisible(), false, "Narrow Boundaries hides Groups column on Websites tab");
  await page.setViewportSize({ width: 1280, height: 900 });

  // Permalock confirmation cancellation avoids even fixture persistence.
  await page.getByRole("button", { name: "Permalock", exact: true }).click();
  const select = page.getByRole("button", { name: /Select .* for permanent blocking/ }).first();
  await select.click();
  await page.getByRole("button", { name: "Block permanently" }).click();
  const permanentDialog = page.getByRole("dialog", { name: "Confirm permanent block" });
  await permanentDialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await permanentDialog.count(), 0, "Permalock confirmation cancels");
  assert.equal(await page.evaluate(() => window.__calls.some(x => x.command === "add_permanent_targets")), false, "Cancel makes no native policy call");

  // Settings overview routes to each category; account navigation returns to Settings.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  for (const label of ["Account & devices", "Connections", "Daily priority routine", "Permissions & protection", "Preferences"]) {
    await page.getByRole("button", { name: new RegExp(label) }).waitFor();
  }
  assert.equal(await page.getByLabel("Strict mode timing").count(), 0, "Settings overview keeps category controls nested");
  await page.setViewportSize({ width: 390, height: 720 });
  const largeTextStyle = await page.addStyleTag({ content: ".settings-page h1,.settings-page h2,.settings-page .settings-back,.settings-page .setting-copy strong,.settings-page .settings-group p,.settings-page .setting-value,.settings-page .settings-field{font-size:150%!important;line-height:1.5!important}.settings-page .settings-destination strong{font-size:150%!important}.settings-page .settings-destination small{font-size:130%!important;line-height:1.5!important}" });
  const connectionsDestination = page.locator('[data-settings-section="connections"]');
  await connectionsDestination.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Connections", level: 1 }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.tagName === "H1"), true, "Category navigation moves keyboard focus to its heading");
  await page.getByRole("button", { name: /Sync Now/ }).waitFor();
  await page.getByRole("link", { name: "Open TickTick" }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "Connections fit narrow viewport with enlarged text");
  await page.screenshot({ path: path.join(out, "desktop-ui-settings-connections-390-large-text.png"), fullPage: true, animations: "disabled" });
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.getByRole("button", { name: "Back to Settings" }).evaluate(node => node === document.activeElement), true, "Back action is reachable from the focused category heading");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Settings", level: 1 }).waitFor();
  assert.equal(await connectionsDestination.evaluate(node => node === document.activeElement), true, "Back returns keyboard focus to the originating category row");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Connections", level: 1 }).waitFor();
  await page.getByLabel("TickTick Personal API Token").fill("tp_fixture_token");
  await page.getByRole("button", { name: "Verify & Connect" }).click();
  await page.getByText(/Review User \(2 projects\)/).waitFor();
  await page.screenshot({ path: path.join(out, "desktop-ui-ticktick-connected.png"), fullPage: true });
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByRole("button", { name: /Daily priority routine/ }).click();
  await page.getByRole("heading", { name: "Daily priority routine" }).waitFor();
  assert.equal(await page.getByRole("switch", { name: "Toggle Eat the Frog" }).count(), 1, "Enabled desktop Frog settings remain available in their category");
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByRole("button", { name: /Permissions & protection/ }).click();
  await page.getByRole("heading", { name: "Permissions & protection" }).waitFor();
  await page.getByRole("switch", { name: "App activity tracking" }).waitFor();
  await page.getByRole("switch", { name: "Boundaries lock" }).waitFor();
  const boundariesLock = page.getByRole("switch", { name: "Boundaries lock" });
  const lockBefore = await boundariesLock.getAttribute("aria-checked");
  await boundariesLock.click();
  assert.notEqual(await boundariesLock.getAttribute("aria-checked"), lockBefore, "Boundaries Lock control still updates its setting");
  await boundariesLock.click();
  assert.equal(await boundariesLock.getAttribute("aria-checked"), lockBefore, "Boundaries Lock can return to its fixture value");
  await page.getByRole("heading", { name: "Restricted browsing" }).waitFor();
  await page.getByRole("heading", { name: "System Protection Status" }).waitFor();
  await page.locator(".nuke-action").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "Protection category fits narrow viewport with enlarged text");
  await page.screenshot({ path: path.join(out, "desktop-ui-settings-protection-390-large-text.png"), fullPage: true, animations: "disabled" });
  await largeTextStyle.evaluate(node => node.remove());
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByRole("button", { name: /Preferences/ }).click();
  await page.getByRole("heading", { name: "Preferences" }).waitFor();
  await page.getByLabel("Work to leisure ratio").waitFor();
  await page.getByLabel("Task completion bonus minutes").waitFor();
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByRole("button", { name: /Account & devices/ }).click();
  await page.getByRole("heading", { name: "Account" }).waitFor();
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();

  // Strict until-time fields and protection guards are exercised with an in-memory save.
  await page.getByRole("button", { name: /Permissions & protection/ }).click();
  await page.getByLabel("Strict mode timing").selectOption("until");
  const untilInTwoDays = await page.evaluate(() => {
    const date = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const pad = value => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  });
  await page.getByLabel("Strict mode end time").fill(untilInTwoDays);
  assert.equal(await page.locator(".strict-plan-fields .settings-field").count(), 3, "Until-time form exposes preset, timing, and end time");
  const tooFarAhead = await page.evaluate(() => {
    const date = new Date(Date.now() + 31 * 24 * 60 * 60_000);
    const pad = value => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  });
  await page.getByLabel("Strict mode end time").fill(tooFarAhead);
  await page.getByRole("button", { name: "Start commitment" }).click();
  await page.locator(".strict-plan-actions [role=alert]").filter({ hasText: "up to 30 days" }).waitFor();
  assert.equal(await page.evaluate(() => window.__calls.some(x => x.kind === "mutation" && x.args?.strictMode === true)), false, "Invalid Strict end time makes no fixture mutation");
  await page.getByLabel("Strict mode end time").fill(untilInTwoDays);
  await page.getByRole("button", { name: "Start commitment" }).click();
  await page.waitForFunction(() => window.__calls.some(x => x.kind === "mutation" && x.args?.strictMode === true));
  const strictPlan = await page.evaluate(() => window.__calls.find(x => x.kind === "mutation" && x.args?.strictMode === true)?.args);
  assert.ok(strictPlan.strictEndsAt > Date.now() && strictPlan.strictEndsAt <= Date.now() + 30 * 24 * 60 * 60_000, "Valid Strict end time saves within 30-day limit");

  // Nuke confirmation can be canceled; separate fixtures cover active timer and check-in.
  const nukeAction = page.locator(".nuke-action");
  await nukeAction.getByRole("button", { name: "Start reset" }).click();
  await nukeAction.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await page.getByRole("dialog", { name: "Reset active" }).count(), 0, "Nuke confirmation cancels without activation");
  await context.close();

  for (const [name, state, expected] of [
    ["nuke-active", { nuke: { isActive: true, startedAt: Date.now() } }, /Nuke active/],
    ["nuke-checkin", { nuke: { isActive: true, startedAt: Date.now() - 11 * 60_000, meditationCompletedAt: Date.now() } }, /Check in to unlock/],
  ]) {
    const scenario = await openPage(state);
    await scenario.page.locator(".app-frame").waitFor();
    const dialog = scenario.page.getByRole("dialog");
    await dialog.waitFor();
    assert.match(await dialog.innerText(), expected);
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 480 }]) {
      await scenario.page.setViewportSize(viewport);
      await assertInsideViewport(scenario.page, scenario.page.locator(".nuke-card"), `${name} card`);
      if (name === "nuke-checkin") {
        await assertInsideViewport(scenario.page, scenario.page.getByLabel("Your next-action plan"), "Nuke check-in field");
        await assertInsideViewport(scenario.page, scenario.page.getByRole("button", { name: "Send" }), "Nuke check-in action");
      }
      await scenario.page.screenshot({ path: path.join(out, `desktop-ui-${name}-${viewport.width}x${viewport.height}.png`), fullPage: false });
    }
    if (name === "nuke-checkin") {
      await scenario.page.getByLabel("Your next-action plan").fill("Read chapter 5 for 25 minutes; phone away");
      await scenario.page.getByRole("button", { name: "Send" }).click();
      await scenario.page.getByText("Fixture check-in response").waitFor();
    }
    await scenario.context.close();
  }

  // Real main.tsx hash routes for native blocker and draggable browser repair.
  for (const [reason, state, expected] of [
    ["boundary", { blocker: { visible: true, reason: "boundary", target: "youtube.com" } }, /Boundary/],
    ["limit", { blocker: { visible: true, reason: "limit", target: "reddit.com" } }, /Daily limit reached/],
    ["permanent", { blocker: { visible: true, reason: "permanent", target: "com.example.app" } }, /Permanently blocked/],
    ["frog", { blocker: { visible: true, reason: "frog", target: "youtube.com" } }, /Eat the frog first/],
    ["browser_protection", { blocker: { visible: true, reason: "browser_protection", target: "Google Chrome" } }, /Reconnect FocusLock/],
    ["browser_unsupported", { blocker: { visible: true, reason: "browser_unsupported", target: "Mozilla Firefox" } }, /Use a supported browser/],
  ]) {
    const scenario = await openPage(state, "#/blocked");
    await scenario.page.getByRole("dialog").waitFor();
    assert.match(await scenario.page.locator(".blocker-card").innerText(), expected);
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 480 }]) {
      await scenario.page.setViewportSize(viewport);
      await assertInsideViewport(scenario.page, scenario.page.locator(".blocker-card"), `${reason} blocker card`);
      const actions = scenario.page.locator(".blocker-actions button");
      for (let i = 0; i < await actions.count(); i++) await assertInsideViewport(scenario.page, actions.nth(i), `${reason} blocker action ${i + 1}`);
      await scenario.page.screenshot({ path: path.join(out, `desktop-ui-blocker-${reason}-${viewport.width}x${viewport.height}.png`), fullPage: false });
    }
    await scenario.context.close();
  }
  {
    const scenario = await openPage({}, "#/browser-repair");
    await scenario.page.getByRole("heading", { name: "Reconnect FocusLock" }).waitFor();
    await scenario.page.setViewportSize({ width: 360, height: 220 });
    for (const locator of [
      scenario.page.getByRole("heading", { name: "Reconnect FocusLock" }),
      scenario.page.locator(".browser-repair-copy"),
      scenario.page.locator(".browser-repair-countdown"),
      scenario.page.getByRole("button", { name: "Open extension settings" }),
    ]) await assertInsideViewport(scenario.page, locator, "Browser repair field");
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-browser-repair-360x220.png"), fullPage: false });
    await scenario.page.setViewportSize({ width: 1280, height: 900 });
    await scenario.page.getByRole("button", { name: "Open extension settings" }).click();
    assert.ok(await scenario.page.evaluate(() => window.__calls.some(x => x.command === "open_browser_extension_settings")), "Browser repair action reaches native fixture");
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-browser-repair.png"), fullPage: true });
    await scenario.context.close();
  }
  {
    const scenario = await openPage({ repair: { browser: "firefox.exe", appId: "firefox.exe", graceRemainingSeconds: 20, reason: "browser_unsupported" } }, "#/browser-repair");
    await scenario.page.getByRole("heading", { name: "Use a supported browser" }).waitFor();
    await scenario.page.setViewportSize({ width: 360, height: 220 });
    await assertInsideViewport(scenario.page, scenario.page.getByRole("heading", { name: "Use a supported browser" }), "Unsupported-browser heading");
    assert.equal(await scenario.page.getByRole("button", { name: "Open extension settings" }).count(), 0, "Unsupported browsers do not expose extension settings");
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-browser-unsupported-360x220.png"), fullPage: false });
    await scenario.context.close();
  }
  {
    const scenario = await openPage({ repair: { browser: "Google Chrome", appId: "chrome.exe", graceRemainingSeconds: 0, reason: "window_unattested", closed: true } }, "#/browser-repair");
    await scenario.page.getByRole("heading", { name: "FocusLock closed Google Chrome" }).waitFor();
    await scenario.page.setViewportSize({ width: 360, height: 220 });
    for (const locator of [
      scenario.page.getByRole("heading", { name: "FocusLock closed Google Chrome" }),
      scenario.page.locator(".browser-repair-copy"),
      scenario.page.getByRole("button", { name: "Open extension settings" }),
      scenario.page.getByRole("button", { name: "Dismiss" }),
    ]) await assertInsideViewport(scenario.page, locator, "Browser closed notice");
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-browser-closed-360x220.png"), fullPage: false });
    await scenario.page.getByRole("button", { name: "Dismiss" }).click();
    assert.ok(await scenario.page.evaluate(() => window.__calls.some(x => x.command === "dismiss_browser_repair_notice")), "Dismiss reaches native fixture");
    await scenario.context.close();
  }

  // Signed-out and signed-in auth route states through the real App component.
  {
    const scenario = await openPage({ signedIn: false });
    await scenario.page.getByRole("heading", { name: "Make room for one thing." }).waitFor();
    await scenario.page.getByRole("button", { name: "Continue in browser" }).click();
    await scenario.page.getByRole("button", { name: "Reopen browser" }).click();
    assert.ok(await scenario.page.evaluate(() => window.__calls.some(x => x.kind === "auth" && x.action === "signInInBrowser")));
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-signed-out.png"), fullPage: true });
    await scenario.context.close();
  }
  {
    const scenario = await openPage({ loading: true });
    await scenario.page.getByText("Connecting FocusLock…").waitFor();
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-auth-loading.png"), fullPage: false });
    await scenario.context.close();
  }
  {
    const scenario = await openPage({ environment: { VITE_CONVEX_URL: "", VITE_CLERK_PUBLISHABLE_KEY: "" } });
    await scenario.page.getByRole("heading", { name: "FocusLock can’t connect yet" }).waitFor();
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-configuration-error.png"), fullPage: false });
    await scenario.context.close();
  }
  {
    const scenario = await openPage({ crash: true });
    await scenario.page.getByRole("heading", { name: "FocusLock hit an unexpected error" }).waitFor();
    assert.equal(await scenario.page.locator(".bootstrap-error-detail").innerText(), "Fixture render failure", "ErrorBoundary shows the fixture error detail");
    assert.equal(await scenario.page.getByRole("button", { name: "Retry" }).getAttribute("class"), "bootstrap-retry", "ErrorBoundary uses the styled retry control");
    await scenario.page.screenshot({ path: path.join(out, "desktop-ui-error-boundary.png"), fullPage: false });
    await scenario.context.close();
  }

  const widths = [1000, 1280, 840, 600, 390];
  const layout = await openPage();
  await layout.page.locator(".app-frame").waitFor();
  const overflowChecks = [];
  for (const width of widths) {
    await layout.page.setViewportSize({ width, height: 900 });
    for (const tab of tabs) {
      await layout.page.getByRole("button", { name: tab, exact: true }).click();
      const overflow = await layout.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `No horizontal overflow at ${width}px on ${tab}`);
      overflowChecks.push({ width, tab, horizontalOverflow: overflow });
    }
  }
  await layout.context.close();

  // Dialogs remain scrollable and their actions can be reached at short heights.
  const short = await openPage();
  await short.page.locator(".app-frame").waitFor();
  await short.page.getByRole("button", { name: "Boundaries", exact: true }).click();
  await short.page.setViewportSize({ width: 600, height: 480 });
  await short.page.getByRole("button", { name: /Websites/ }).click();
  await short.page.getByRole("button", { name: "Add Website" }).click();
  const shortDialog = short.page.getByRole("dialog", { name: "Add website" });
  for (const height of [720, 480]) {
    await short.page.setViewportSize({ width: 600, height });
    await shortDialog.scrollIntoViewIfNeeded();
    await assertInsideViewport(short.page, shortDialog.getByRole("button", { name: "Cancel" }), `Add-site cancel action at ${height}px`);
    await short.page.screenshot({ path: path.join(out, `desktop-ui-add-site-${height}.png`), fullPage: true });
  }
  await shortDialog.getByRole("button", { name: "Cancel" }).click();
  await short.page.getByRole("button", { name: /Groups/ }).click();
  await short.page.getByRole("button", { name: /New group/ }).click();
  const groupDialog = short.page.getByRole("dialog", { name: "Create group" });
  for (const height of [720, 480]) {
    await short.page.setViewportSize({ width: 600, height });
    await assertInsideViewport(short.page, groupDialog.getByRole("button", { name: "Cancel" }), `Group cancel action at ${height}px`);
    await short.page.screenshot({ path: path.join(out, `desktop-ui-group-${height}.png`), fullPage: true });
  }
  await groupDialog.getByRole("button", { name: "Cancel" }).click();
  await short.page.getByRole("button", { name: "Permalock", exact: true }).click();
  await short.page.getByRole("button", { name: /Select .* for permanent blocking/ }).first().click();
  await short.page.getByRole("button", { name: "Block permanently" }).click();
  const permalockDialog = short.page.getByRole("dialog", { name: "Confirm permanent block" });
  for (const height of [720, 480]) {
    await short.page.setViewportSize({ width: 600, height });
    await assertInsideViewport(short.page, permalockDialog.getByRole("button", { name: "Cancel" }), `Permalock cancel action at ${height}px`);
    await short.page.screenshot({ path: path.join(out, `desktop-ui-permalock-${height}.png`), fullPage: true });
  }
  await permalockDialog.getByRole("button", { name: "Cancel" }).click();
  await short.context.close();
  assert.deepEqual(errors, [], "No browser runtime errors");
  const report = {
    fixtureData: true,
    routes: ["five main tabs", "auth loading/signed-out", "configuration error", "ErrorBoundary", "Nuke confirm/active/check-in", "blocker boundary/limit/permanent/Frog", "browser repair supported/unsupported"],
    interactions: ["first-run setup, confirmation, replay, partial failure", "Frog host picker, return and explicit completion", "loading recovery", "timer start, pause, reset, restart recovery, focus and break completion", "quiet view and local notes", "manual work log", "app/site switch", "add website", "create/edit group", "merged-group row/detail Block/Limit switches and member delegation", "Boundaries wide columns and narrow segmented tabs", "Permalock confirmation cancel", "Settings category navigation", "Account back to Settings", "Boundaries Lock control", "Strict until-time form", "Nuke confirmation cancel", "check-in send", "browser repair extension action"],
    widths, overflowChecks, shortDialogHeights: [720, 480], screenshots: true, runtimeErrors: errors,
  };
  await writeFile(path.join(out, "desktop-ui-results.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
