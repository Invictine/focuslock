package com.focuslock.app.ui.apps

import android.widget.Toast
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.focuslock.app.FocusLockApplication
import com.focuslock.app.data.model.BlockedApp
import com.focuslock.app.data.model.BlockedWebsite
import com.focuslock.app.data.repository.AppLimit
import com.focuslock.app.data.repository.SettingsRepository
import com.focuslock.app.data.repository.PermanentBlocksRepository
import com.focuslock.app.data.repository.TargetGroup
import com.focuslock.app.data.repository.TargetGroupMember
import com.focuslock.app.data.repository.UpsertResult
import com.focuslock.app.service.InstalledApp
import com.focuslock.app.service.InstalledAppsRepository
import com.focuslock.app.service.UsageStatsRepository
import com.focuslock.app.ui.components.AppIconTileForPackage
import com.focuslock.app.ui.components.IconBadge
import com.focuslock.app.ui.components.MotionTokens
import com.focuslock.app.ui.components.PendingMergeTarget
import com.focuslock.app.ui.components.AdaptiveContentFrame
import com.focuslock.app.ui.components.StaggeredFadeSlide
import com.focuslock.app.ui.components.UiTokens
import com.focuslock.app.ui.components.formatUsageSeconds
import com.focuslock.app.ui.components.pressScaleModifier
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

enum class PickerTab {
    APPLICATIONS,
    WEBSITES
}

private data class AppRowItem(
    val packageName: String,
    val appName: String,
    val category: String,
    val isBlocked: Boolean,
    val isInstalled: Boolean,
    val todayMinutes: Long = 0L,
    val isPermanent: Boolean = false
)

/** A category section in the picker: its visible rows plus pre-filter totals for the header. */
private data class CategoryGroup(
    val category: String,
    val apps: List<AppRowItem>,
    val totalCount: Int,
    val blockedCount: Int
)

/** Max rows in the "Recommended" section (top apps by today's usage minutes). */
private const val RECOMMENDED_APP_LIMIT = 5

/**
 * True for the catch-all buckets that must always sort last regardless of usage:
 * the derived "Other" fallback plus legacy/defensive aliases. Case-insensitive so a
 * stored "other" or "Uncategorized" can't jump the queue either.
 */
private fun isUncategorizedLast(category: String): Boolean {
    val normalized = category.trim().lowercase()
    return normalized == "other" || normalized == "unknown" || normalized == "uncategorized"
}

/**
 * Category -> leading header glyph. Covers every value the code actually derives
 * (InstalledAppsRepository.categorize: Social, Entertainment, Messaging, Browser,
 * Games, Shopping, News, Other) plus the legacy stored "Social Media" alias from
 * BlockedApp defaults. Anything else falls back to Apps. All glyphs are
 * Icons.Rounded (filled/rounded only, no outlines) from material-icons-extended.
 */
private fun categoryIcon(category: String): ImageVector = when (category.trim().lowercase()) {
    "social", "social media" -> Icons.Rounded.Group
    "entertainment" -> Icons.Rounded.PlayArrow
    "messaging" -> Icons.Rounded.Chat
    "browser" -> Icons.Rounded.Language
    "games" -> Icons.Rounded.SportsEsports
    "shopping" -> Icons.Rounded.ShoppingCart
    "news" -> Icons.Rounded.Newspaper
    else -> Icons.Rounded.Apps
}

/** Load lifecycle for the PackageManager query — distinct from "loaded but empty". */
private sealed interface AppsLoadState {
    data object Loading : AppsLoadState
    data object Ready : AppsLoadState
    data class Error(val message: String) : AppsLoadState
}

/** A bulk preset awaiting confirmation. */
private data class BulkAction(
    val title: String,
    val message: String,
    val confirmLabel: String,
    val isDestructive: Boolean = false,
    val onConfirm: () -> Unit
)

/** One selectable member in the merge dialog (an app package or a website domain). */
private data class GroupMemberChoice(
    val kind: String,
    val key: String,
    val label: String,
    /** Human provenance labels ("Pixel · Android") from the all-device catalog; empty for local-only sources. */
    val deviceLabels: List<String> = emptyList(),
) {
    val selectionKey: String get() = "$kind:$key"

    /** Search matches label, raw key and contributing device names. */
    fun matches(query: String): Boolean =
        label.contains(query, ignoreCase = true) ||
            key.contains(query, ignoreCase = true) ||
            deviceLabels.any { it.contains(query, ignoreCase = true) }
}

/**
 * Repository/server member-key normalization: lowercase, and website keys drop a leading
 * `www.` (mirrors `TargetGroupsRepository` and convex/groups.ts `normalizeMemberKey`).
 * Returns null when nothing usable remains.
 */
private fun normalizedMemberKey(kind: String, rawKey: String): String? {
    val normalizedKind = kind.trim().lowercase()
    val key = rawKey.trim().lowercase()
    if (normalizedKind.isEmpty() || key.isEmpty()) return null
    val normalized = if (normalizedKind == "website") key.removePrefix("www.") else key
    return normalized.ifEmpty { null }
}

/** Permanent targets stay in PermaLock's durable store and are omitted from boundaries. */
internal fun isPermanentPackage(packageName: String, permanentPackages: Set<String>): Boolean {
    val normalized = packageName.trim().lowercase()
    return permanentPackages.any { it.trim().lowercase() == normalized }
}

/** A PermaLock domain covers its subdomains, matching browser enforcement semantics. */
internal fun isPermanentDomain(domain: String, permanentDomains: Set<String>): Boolean {
    val candidate = domain.trim().lowercase().removePrefix("www.")
    return permanentDomains.any { raw ->
        val permanent = raw.trim().lowercase().removePrefix("www.")
        permanent.isNotEmpty() && (candidate == permanent || candidate.endsWith(".$permanent"))
    }
}

/** "Pixel · Android" provenance label; unknown platforms keep just the device name. */
private fun deviceLabel(name: String, platform: String): String {
    val cleanName = name.trim().ifEmpty { "Unknown device" }
    val suffix = when (platform.trim().lowercase()) {
        "android" -> "Android"
        "windows" -> "Windows"
        "browser" -> "Browser"
        else -> null
    }
    return if (suffix == null) cleanName else "$cleanName · $suffix"
}

/**
 * Merge-editor request. [groupId] null = create (fresh UUID on save); non-null = edit,
 * preserving the existing id and [updatedAt] stamp.
 */
private data class GroupEditorRequest(
    val groupId: String? = null,
    val updatedAt: Long = 0L,
    val initialName: String = "",
    val initialLimitMinutes: Int? = null,
    val initialLimitEnabled: Boolean = true,
    val initialMembers: List<GroupMemberChoice> = emptyList(),
)

private val DOMAIN_REGEX =
    Regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")

/** Trim a pasted URL down to a bare hostname, or null when it can't be a domain. */
private fun normalizeDomainInput(raw: String): String? {
    var value = raw.trim().lowercase()
    if (value.isBlank()) return null
    value = value.substringAfter("://", value)
    value = value.substringBefore('/')
    value = value.substringBefore('?')
    value = value.substringBefore('#')
    value = value.substringAfter('@')
    value = value.substringBefore(':')
    value = value.removePrefix("www.").removePrefix("m.")
    value = value.trim('.', '-', '_', ' ')
    return if (DOMAIN_REGEX.matches(value)) value else null
}

private fun summarizeNames(names: List<String>): String {
    if (names.isEmpty()) return ""
    val shown = names.take(5)
    val suffix = if (names.size > shown.size) " and ${names.size - shown.size} more" else ""
    return shown.joinToString(", ") + suffix
}

/** Package -> default doomscroll entry, built once instead of rescanning defaults per app per merge. */
private val DEFAULT_DOOMSCROLL_BY_PACKAGE: Map<String, BlockedApp> =
    BlockedApp.DEFAULT_DOOMSCROLL_APPS.associateBy { it.packageName }

/**
 * Search relevance tier for one row:
 * 0 = exact app-name match, 1 = app name starts with the query, 2 = a word inside the
 * app name starts with the query, 3 = query appears anywhere in the name or package,
 * -1 = no match. The old pure `contains` filter returned an app named "X" in the middle
 * of the alphabet; tiers make exact matches rank first.
 */
private fun matchTier(row: AppRowItem, rawQuery: String): Int {
    val query = rawQuery.trim()
    if (query.isEmpty()) return 0
    val name = row.appName
    return when {
        name.equals(query, ignoreCase = true) -> 0
        name.startsWith(query, ignoreCase = true) -> 1
        hasWordStartMatch(name, query) -> 2
        name.contains(query, ignoreCase = true) ||
            row.packageName.contains(query, ignoreCase = true) -> 3
        else -> -1
    }
}

/** True when [query] occurs in [text] at a word boundary (start of string or after a non-letter/digit). */
private fun hasWordStartMatch(text: String, query: String): Boolean {
    var index = text.indexOf(query, ignoreCase = true)
    while (index >= 0) {
        val startsWord = index == 0 || !text[index - 1].isLetterOrDigit()
        if (startsWord) return true
        index = text.indexOf(query, startIndex = index + 1, ignoreCase = true)
    }
    return false
}

/**
 * Persists per-category expand/collapse across config changes for the session.
 * Saved as "category|true/false" strings because Bundle can't hold a Map directly.
 */
private val CategoryExpansionSaver = listSaver<MutableState<Map<String, Boolean>>, String>(
    save = { state -> state.value.map { entry -> "${entry.key}|${entry.value}" } },
    restore = { saved ->
        mutableStateOf(
            saved.mapNotNull { entry ->
                val separator = entry.lastIndexOf('|')
                if (separator <= 0 || separator == entry.lastIndex) {
                    null
                } else {
                    entry.substring(0, separator) to (entry.substring(separator + 1) == "true")
                }
            }.toMap()
        )
    }
)

/**
 * Back-compat entry point. [BoundariesScreen] calls [AppPickerScreen] directly with the
 * selected tab; this no-arg overload keeps any older caller compiling (back is a no-op).
 */
@Composable
fun AppSelectorScreen() {
    AppPickerScreen(
        selectedTab = PickerTab.APPLICATIONS,
        onTabChange = {},
        onBack = {}
    )
}

@Composable
internal fun AppPickerScreen(
    selectedTab: PickerTab,
    onTabChange: (PickerTab) -> Unit,
    onBack: () -> Unit,
    pendingMerge: PendingMergeTarget? = null,
    onPendingMergeConsumed: () -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val app = FocusLockApplication.instance
    val settings = app.settingsRepository
    val permanentBlocks = FocusLockApplication.instance.permanentBlocksRepository
    val appLimits = (context.applicationContext as FocusLockApplication).appLimitsRepository

    // null initial = DataStore has not emitted yet: never flash DEFAULT_DOOMSCROLL_APPS
    // as if it were the user's saved state.
    val storedApps by settings.blockedAppsFlow.collectAsStateWithLifecycle(initialValue = null)
    val storedWebsites by settings.blockedWebsitesFlow.collectAsStateWithLifecycle(initialValue = null)
    // Strict manual and automatic activations freeze boundary configuration only.
    val boundariesFrozenBase by settings.boundariesFrozenFlow.collectAsStateWithLifecycle(initialValue = false)
    val strictAutomationActive by app.strictModeAutomationRepository.activationActiveFlow.collectAsStateWithLifecycle(initialValue = false)
    val boundariesFrozen = boundariesFrozenBase || strictAutomationActive
    val lockdownMode by settings.lockdownModeFlow.collectAsStateWithLifecycle(initialValue = false)
    val strictBoundaryConfigLocked = lockdownMode || strictAutomationActive
    val limits by appLimits.limitsFlow.collectAsStateWithLifecycle(initialValue = emptyMap())
    val permanentPackagesState by permanentBlocks.packagesFlow.collectAsStateWithLifecycle(initialValue = null)
    val permanentDomainsState by permanentBlocks.domainsFlow.collectAsStateWithLifecycle(initialValue = null)
    val permanentStoreLoaded = permanentPackagesState != null && permanentDomainsState != null
    val permanentPackages = permanentPackagesState.orEmpty()
    val permanentDomains = permanentDomainsState.orEmpty()

    // Live Strict Mode cooldown for accurate refusal copy; polls only while it is active.
    var lockdownRemainingMs by remember { mutableStateOf(0L) }
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(lockdownMode, lifecycleOwner) {
        if (!lockdownMode) {
            lockdownRemainingMs = 0L
        } else {
            lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    val remainingMs = try {
                        settings.lockdownCooldownRemainingMs()
                    } catch (_: Exception) {
                        null
                    }
                    lockdownRemainingMs = remainingMs ?: 0L
                    if (remainingMs == 0L) break
                    delay(minOf(remainingMs ?: 30_000L, 30_000L))
                }
            }
        }
    }
    val removalLockedMessage = boundariesFrozenMessage(
        lockdownActive = lockdownMode,
        strictAutomationActive = strictAutomationActive,
        lockdownRemainingMs = lockdownRemainingMs,
        boundariesLockSuffix = "turn it off in Settings to remove"
    )
    val limitLockedMessage = boundariesFrozenMessage(
        lockdownActive = lockdownMode,
        strictAutomationActive = strictAutomationActive,
        lockdownRemainingMs = lockdownRemainingMs,
        boundariesLockSuffix = "turn it off in Settings to change limits."
    )
    val deleteLockedMessage = boundariesFrozenMessage(
        lockdownActive = lockdownMode,
        strictAutomationActive = strictAutomationActive,
        lockdownRemainingMs = lockdownRemainingMs,
        boundariesLockSuffix = "turn it off in Settings to remove websites."
    )

    val blockedApps = storedApps.orEmpty()
    val blockedWebsites = storedWebsites.orEmpty()
    val effectivePermanentPackages = remember(blockedApps, permanentPackages) {
        permanentPackages + blockedApps.filter { it.isPermanent }.map { it.packageName }
    }
    val effectivePermanentDomains = remember(blockedWebsites, permanentDomains) {
        permanentDomains + blockedWebsites.filter { it.isPermanent }.map { it.domain }
    }
    val appsStorageLoaded = storedApps != null
    val websitesStorageLoaded = storedWebsites != null
    val permanentFilterReady = permanentStoreLoaded && appsStorageLoaded && websitesStorageLoaded

    // State object handed to SearchField: the text is only read inside that composable,
    // so keystrokes never invalidate this screen or the 300+ item list.
    val searchQuery = rememberSaveable { mutableStateOf("") }
    // Debounced query drives filtering so typing doesn't recompose lists per keystroke.
    var debouncedQuery by remember { mutableStateOf("") }
    var searchActive by rememberSaveable { mutableStateOf(false) }
    var showSystemApps by rememberSaveable { mutableStateOf(false) }
    var showAppOptions by rememberSaveable { mutableStateOf(false) }
    var showAddWebsiteDialog by remember { mutableStateOf(false) }
    var newWebsiteInput by remember { mutableStateOf("") }
    var websiteInputError by remember { mutableStateOf<String?>(null) }
    var addingWebsites by remember { mutableStateOf(false) }
    var pendingDeleteSite by remember { mutableStateOf<BlockedWebsite?>(null) }
    var pendingBulk by remember { mutableStateOf<BulkAction?>(null) }
    var limitTarget by remember { mutableStateOf<AppRowItem?>(null) }
    var pendingPermanentApp by remember { mutableStateOf<AppRowItem?>(null) }

    // ---- Merged groups (apps + websites into one bucket with one combined limit) ----
    val targetGroupsRepository = FocusLockApplication.instance.targetGroupsRepository
    val syncManager = FocusLockApplication.instance.syncManager
    val targetGroups by targetGroupsRepository.groups.collectAsStateWithLifecycle(initialValue = emptyList())
    val boundaryTargetGroups = remember(
        targetGroups, effectivePermanentPackages, effectivePermanentDomains, permanentFilterReady
    ) {
        if (!permanentFilterReady) emptyList() else targetGroups.mapNotNull { group ->
            val visibleMembers = group.members.filterNot { member ->
                if (member.targetKind.trim().equals("website", ignoreCase = true)) {
                    isPermanentDomain(member.targetKey, effectivePermanentDomains)
                } else {
                    isPermanentPackage(member.targetKey, effectivePermanentPackages)
                }
            }
            group.copy(members = visibleMembers).takeIf { visibleMembers.isNotEmpty() }
        }
    }
    // Latest-value mirrors for the hoisted toggle lambdas below: reading `.value` inside
    // them keeps every lambda stable (no stale captures) without extra remember keys.
    val boundaryTargetGroupsState = rememberUpdatedState(boundaryTargetGroups)
    val blockedAppsState = rememberUpdatedState(blockedApps)
    val blockedWebsitesState = rememberUpdatedState(blockedWebsites)
    val effectivePermanentPackagesState = rememberUpdatedState(effectivePermanentPackages)
    val effectivePermanentDomainsState = rememberUpdatedState(effectivePermanentDomains)
    val strictBoundaryConfigLockedState = rememberUpdatedState(strictBoundaryConfigLocked)
    val groupUsageToday by syncManager.groupUsageTodaySeconds
        .collectAsStateWithLifecycle(initialValue = emptyMap())
    // All-time, all-device catalog: adds targets that exist only on the Windows PC or
    // the browser extension to the merge picker (empty until the first successful sync).
    val knownTargets by syncManager.knownTargets
        .collectAsStateWithLifecycle(initialValue = emptyList())
    var selectionMode by rememberSaveable { mutableStateOf(false) }
    val selectedKeys = remember { mutableStateOf<Set<String>>(emptySet()) }
    var groupEditor by remember { mutableStateOf<GroupEditorRequest?>(null) }

    // Cross-device "New bucket…" hand-off from a usage row: open the editor with that
    // single target pre-selected. Consumed immediately, so closing/cancelling the
    // editor (or backing out of the picker) can never reopen it.
    LaunchedEffect(pendingMerge, permanentStoreLoaded, appsStorageLoaded, websitesStorageLoaded, effectivePermanentPackages, effectivePermanentDomains) {
        val target = pendingMerge ?: return@LaunchedEffect
        if (!permanentFilterReady) return@LaunchedEffect
        val kind = if (target.targetKind.trim().lowercase() == "website") "website" else "app"
        val key = normalizedMemberKey(kind, target.targetKey)
        val permanent = key != null && if (kind == "app") {
            isPermanentPackage(key, effectivePermanentPackages) ||
                blockedApps.any { it.packageName.equals(key, ignoreCase = true) && it.isPermanent }
        } else {
            isPermanentDomain(key, effectivePermanentDomains)
        }
        if (key != null && !permanent) {
            groupEditor = GroupEditorRequest(
                initialMembers = listOf(
                    GroupMemberChoice(
                        kind = kind,
                        key = key,
                        label = target.targetLabel.trim().ifEmpty { key },
                    ),
                ),
            )
        }
        onPendingMergeConsumed()
    }

    val snackbarHostState = remember { SnackbarHostState() }
    // One-shot entrance cascade for the persistent chrome (top bar -> tabs -> presets);
    // remembered so it runs on first composition only. Tab bodies switch instantly
    // (direct when, no AnimatedContent) with animateItem, so tab switches never
    // replay the cascade.
    var entered by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { entered = true }
    val appOverrides = remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }
    val websiteOverrides = remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }
    val appPermanentOverrides = remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }
    val websitePermanentOverrides = remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }

    // Per-category expand/collapse. Absent = default (expanded when the category has a blocked app).
    val categoryExpansion = rememberSaveable(saver = CategoryExpansionSaver) {
        mutableStateOf<Map<String, Boolean>>(emptyMap())
    }

    // Hoisted list states — never recreated, so toggles preserve scroll position.
    val appsListState = rememberLazyListState()
    val websitesListState = rememberLazyListState()

    val searchFocusRequester = remember { FocusRequester() }
    LaunchedEffect(searchActive) {
        if (searchActive) searchFocusRequester.requestFocus()
    }

    // Same behavior as the old pill selector: switching tabs clears the search.
    LaunchedEffect(selectedTab) {
        searchQuery.value = ""
        debouncedQuery = ""
    }

    // snapshotFlow keeps the read out of composition: only debouncedQuery updates below
    // trigger a screen recomposition, and only after the typing pause.
    LaunchedEffect(Unit) {
        snapshotFlow { searchQuery.value }
            .collectLatest {
                delay(250)
                debouncedQuery = it
            }
    }

    // Real installed apps from PackageManager, with explicit loading/ready/error states.
    var installedApps by remember { mutableStateOf<List<InstalledApp>>(emptyList()) }
    var appsLoadState by remember { mutableStateOf<AppsLoadState>(AppsLoadState.Loading) }
    var usageMinutes by remember { mutableStateOf<Map<String, Long>>(emptyMap()) }
    var loadAttempt by rememberSaveable { mutableIntStateOf(0) }

    LaunchedEffect(loadAttempt) {
        appsLoadState = AppsLoadState.Loading
        val loaded = try {
            withContext(Dispatchers.IO) {
                // First load may use the memory cache; Retry forces a fresh PM query so a
                // cached empty/partial result doesn't stick for the 30s TTL.
                InstalledAppsRepository.getInstalledLaunchableApps(
                    context,
                    forceRefresh = loadAttempt > 0
                )
            }
        } catch (e: Exception) {
            installedApps = emptyList()
            appsLoadState = AppsLoadState.Error(e.message ?: "Could not read the installed-app list")
            return@LaunchedEffect
        }
        installedApps = loaded
        appsLoadState = AppsLoadState.Ready
        // Usage stats are best-effort: missing usage access must not fail the app list.
        usageMinutes = try {
            withContext(Dispatchers.IO) {
                UsageStatsRepository.getTodaySummary(context, maxApps = 200).topApps
                    .associate { it.packageName to it.foregroundMinutes }
            }
        } catch (_: Exception) {
            emptyMap()
        }
    }

    // Warm the shared icon LRU for the first screenfuls so badges render without a per-row
    // PM/toBitmap fetch on first scroll. Bounded (64) so the shared cache doesn't thrash.
    LaunchedEffect(installedApps) {
        installedApps.take(64).forEach { app ->
            if (InstalledAppsRepository.getCachedIconBitmap(app.packageName) == null) {
                InstalledAppsRepository.getAppIconBitmap(context, app.packageName)
            }
        }
    }

    // Shared whole-group block flip, used by the merged-group card switch and by the
    // individual member toggles (a grouped member's switch flips its whole group).
    // Blocking is always allowed; unblocking is refused under Strict Mode, mirroring
    // onAppToggle/onWebsiteToggle. Permanent members are never touched: the boundary
    // groups already hide them and the effective permanent sets are re-checked here.
    // Reads go through the rememberUpdatedState mirrors above, so this lambda (and the
    // remembered toggles capturing it) never sees stale group/block state.
    val applyMergedGroupBlock: (TargetGroup, Boolean) -> Unit = { group, next ->
        if (!next && strictBoundaryConfigLockedState.value) {
            scope.launch {
                snackbarHostState.showSnackbar("Strict Mode lets you add blocks, but existing blocks stay locked until it ends.")
            }
        } else {
            val storedApps = blockedAppsState.value
            val storedWebsites = blockedWebsitesState.value
            val permanentPackagesNow = effectivePermanentPackagesState.value
            val permanentDomainsNow = effectivePermanentDomainsState.value
            val appUpdates = mutableListOf<SettingsRepository.AppBlockUpdate>()
            // Stored domain (exact case) -> next state; the batch API only rewrites
            // existing rows, so website members without a local row are skipped.
            val websiteUpdates = LinkedHashMap<String, Boolean>()
            for (member in group.members) {
                val key = normalizedMemberKey(member.targetKind, member.targetKey) ?: continue
                if (member.targetKind.trim().equals("website", ignoreCase = true)) {
                    if (isPermanentDomain(key, permanentDomainsNow)) continue
                    val stored = storedWebsites.firstOrNull { site ->
                        normalizedMemberKey("website", site.domain) == key
                    } ?: continue
                    if (stored.isPermanent || stored.isBlocked == next) continue
                    websiteUpdates[stored.domain] = next
                } else if (member.targetKind.trim().equals("app", ignoreCase = true)) {
                    if (isPermanentPackage(key, permanentPackagesNow)) continue
                    val stored = storedApps.firstOrNull { storedApp ->
                        storedApp.packageName.trim().lowercase() == key
                    }
                    if (stored?.isPermanent == true) continue
                    // An unstored app is already unblocked; only blocking creates its row.
                    if (stored == null && !next) continue
                    if (stored?.isBlocked == next) continue
                    appUpdates += SettingsRepository.AppBlockUpdate(
                        packageName = stored?.packageName ?: key,
                        appName = stored?.appName ?: member.targetLabel.trim().ifEmpty { key },
                        category = stored?.category ?: "Other",
                        isBlocked = next,
                    )
                }
            }
            val distinctAppUpdates = appUpdates.distinctBy { it.packageName.lowercase() }
            // Optimistic flips (same maps the single toggles use), cleared once the
            // persisted state lands; on failure the rows fall back to stored state.
            distinctAppUpdates.forEach { update ->
                appOverrides.value = appOverrides.value + (update.packageName to next)
            }
            websiteUpdates.forEach { (domain, _) ->
                websiteOverrides.value = websiteOverrides.value + (domain to next)
            }
            scope.launch {
                val ok = try {
                    if (distinctAppUpdates.isNotEmpty()) {
                        settings.setAppsBlockedFullBatch(distinctAppUpdates)
                    }
                    if (websiteUpdates.isNotEmpty()) {
                        settings.setWebsitesBlockedBatch(websiteUpdates)
                    }
                    true
                } catch (_: Exception) {
                    false
                }
                distinctAppUpdates.forEach { update ->
                    appOverrides.value = appOverrides.value - update.packageName
                }
                websiteUpdates.keys.forEach { domain ->
                    websiteOverrides.value = websiteOverrides.value - domain
                }
                if (!ok) {
                    snackbarHostState.showSnackbar("Couldn't update \"${group.name}\". Change reverted.")
                }
            }
        }
    }

    // Hoisted stable toggle lambdas — same instance for every row, keeps rows skippable.
    // Optimistic: the row state flips immediately; on persistence failure the override is
    // dropped (revert) and a snackbar explains why.
    val onAppToggle: (AppRowItem, Boolean) -> Unit = remember(settings, scope, snackbarHostState, strictBoundaryConfigLocked) {
        { app, checked ->
            if (strictBoundaryConfigLocked && !checked) {
                scope.launch { snackbarHostState.showSnackbar("Strict Mode lets you add blocks, but existing blocks stay locked until it ends.") }
            } else if (app.isPermanent) {
                // A permanent block is enforced regardless of the legacy isBlocked flag
                // (the service ORs the dedicated store with the legacy mirror), and
                // setAppBlockedFull preserves isPermanent. Refuse the flip so the switch
                // can never show "off" while the app stays blocked.
                scope.launch {
                    snackbarHostState.showSnackbar("Permanent blocks cannot be removed in FocusLock.")
                }
            } else {
                // Grouped member: the switch flips the whole merged group to the
                // opposite of this member's current (override-aware) result.
                val memberKey = normalizedMemberKey("app", app.packageName)
                val grouped = boundaryTargetGroupsState.value.firstOrNull { group ->
                    group.members.any { member ->
                        member.targetKind.trim().equals("app", ignoreCase = true) &&
                            normalizedMemberKey(member.targetKind, member.targetKey) == memberKey
                    }
                }
                if (grouped != null) {
                    val currentBlocked = appOverrides.value[app.packageName] ?: app.isBlocked
                    applyMergedGroupBlock(grouped, !currentBlocked)
                } else {
                    appOverrides.value = appOverrides.value + (app.packageName to checked)
                    scope.launch {
                        val ok = try {
                            settings.setAppBlockedFull(app.packageName, app.appName, app.category, checked)
                            true
                        } catch (_: Exception) {
                            false
                        }
                        appOverrides.value = appOverrides.value - app.packageName
                        if (!ok) {
                            snackbarHostState.showSnackbar("Couldn't update ${app.appName}. Change reverted.")
                        }
                    }
                }
            }
        }
    }
    val onWebsiteToggle: (String, Boolean) -> Unit = remember(settings, scope, snackbarHostState, strictBoundaryConfigLocked) {
        toggle@{ domain, checked ->
            if (strictBoundaryConfigLocked && !checked) {
                scope.launch { snackbarHostState.showSnackbar("Strict Mode lets you add blocks, but existing blocks stay locked until it ends.") }
                return@toggle
            }
            // Permanent sites are filtered out of the picker, so this is defense in
            // depth mirroring the app permanent refusal: never flip one individually.
            val domainKey = normalizedMemberKey("website", domain)
            val storedSite = blockedWebsitesState.value.firstOrNull { site ->
                normalizedMemberKey("website", site.domain) == domainKey
            }
            if (storedSite?.isPermanent == true ||
                (domainKey != null && isPermanentDomain(domainKey, effectivePermanentDomainsState.value))
            ) {
                scope.launch { snackbarHostState.showSnackbar("Permanent blocks cannot be removed in FocusLock.") }
                return@toggle
            }
            // Grouped member: the switch flips the whole merged group to the opposite
            // of this member's current (override-aware) result.
            val grouped = boundaryTargetGroupsState.value.firstOrNull { group ->
                group.members.any { member ->
                    member.targetKind.trim().equals("website", ignoreCase = true) &&
                        normalizedMemberKey(member.targetKind, member.targetKey) == domainKey
                }
            }
            if (grouped != null) {
                val currentBlocked = websiteOverrides.value[domain] ?: storedSite?.isBlocked ?: false
                applyMergedGroupBlock(grouped, !currentBlocked)
                return@toggle
            }
            websiteOverrides.value = websiteOverrides.value + (domain to checked)
            scope.launch {
                val ok = try {
                    settings.setWebsiteBlocked(domain, checked)
                    true
                } catch (_: Exception) {
                    false
                }
                websiteOverrides.value = websiteOverrides.value - domain
                if (!ok) {
                    snackbarHostState.showSnackbar("Couldn't update $domain. Change reverted.")
                }
            }
        }
    }
    // Optimistic permanent-block toggles — mirror the block overrides above.
    val onAppPermanentToggle: (AppRowItem, Boolean) -> Unit = remember(settings, permanentBlocks, scope, snackbarHostState, strictBoundaryConfigLocked) {
        { app, permanent ->
            if (strictBoundaryConfigLocked && !permanent) {
                scope.launch { snackbarHostState.showSnackbar("Strict Mode lets you add permanent blocks, but they cannot be removed in FocusLock.") }
            } else if (!permanent) {
                scope.launch { snackbarHostState.showSnackbar("Permanent blocks cannot be removed in FocusLock.") }
            } else if (PermanentBlocksRepository.isProtectedPackage(context, app.packageName)) {
                scope.launch { snackbarHostState.showSnackbar("That app is protected so you can always recover your phone.") }
            } else {
                pendingPermanentApp = app
            }
        }
    }
    val onWebsitePermanentToggle: (String, Boolean) -> Unit = remember(settings, scope, snackbarHostState, strictBoundaryConfigLocked) {
        toggle@{ domain, permanent ->
            if (strictBoundaryConfigLocked && !permanent) {
                scope.launch { snackbarHostState.showSnackbar("Strict Mode lets you add permanent blocks, but they cannot be removed in FocusLock.") }
                return@toggle
            }
            websitePermanentOverrides.value = websitePermanentOverrides.value + (domain to permanent)
            scope.launch {
                val ok = try {
                    settings.setWebsitePermanent(domain, permanent)
                    true
                } catch (_: Exception) {
                    false
                }
                websitePermanentOverrides.value = websitePermanentOverrides.value - domain
                if (!ok) {
                    snackbarHostState.showSnackbar("Couldn't update $domain. Change reverted.")
                }
            }
        }
    }
    val onWebsiteDeleteRequest: (BlockedWebsite) -> Unit = remember(
        boundariesFrozen, strictBoundaryConfigLocked, deleteLockedMessage, scope, snackbarHostState
    ) {
        { site ->
            if (strictBoundaryConfigLocked || boundariesFrozen) {
                scope.launch { snackbarHostState.showSnackbar(deleteLockedMessage) }
            } else {
                pendingDeleteSite = site
            }
        }
    }
    val onLimitClick: (AppRowItem) -> Unit = remember(
        boundariesFrozen, strictBoundaryConfigLocked, limitLockedMessage, scope, snackbarHostState
    ) {
        { app ->
            if (strictBoundaryConfigLocked || (boundariesFrozen && app.isBlocked)) {
                scope.launch {
                    snackbarHostState.showSnackbar(limitLockedMessage)
                }
            } else {
                limitTarget = app
            }
        }
    }

    // ---- Multi-select merge mode: Select is visible in the toolbar; long-press is a shortcut. ----
    // One shared key space so a selection can span both kinds: "app:<pkg>" / "website:<domain>".
    val enterSelection: (String) -> Unit = { selKey ->
        selectionMode = true
        selectedKeys.value = selectedKeys.value + selKey
    }
    val toggleSelection: (String) -> Unit = { selKey ->
        val current = selectedKeys.value
        selectedKeys.value = if (selKey in current) current - selKey else current + selKey
    }
    val exitSelection: () -> Unit = {
        selectionMode = false
        selectedKeys.value = emptySet()
    }

    // Merge stored block-state with installed apps + defaults for not-yet-installed known apps.
    // Stable order: installed first (alphabetical), uninstalled at the bottom (alphabetical).
    // Optimistic overrides are deliberately NOT merged here: toggling one switch must not
    // rebuild all 300+ rows. They are applied per item in the LazyColumn lambda below instead.
    val mergedAppRows: List<AppRowItem> = remember(
        blockedApps, installedApps, usageMinutes, appsStorageLoaded, appsLoadState, effectivePermanentPackages
    ) {
        val blockedByPkg = blockedApps.associateBy { it.packageName }
        val installedByPkg = installedApps.associateBy { it.packageName }
        val appsReady = appsLoadState is AppsLoadState.Ready
        val rows = mutableListOf<AppRowItem>()

        // 1. All installed apps (the real picker)
        for (inst in installedApps) {
            val stored = blockedByPkg[inst.packageName]
            val defaultBlocked = DEFAULT_DOOMSCROLL_BY_PACKAGE[inst.packageName]?.isBlocked ?: false
            rows.add(
                AppRowItem(
                    packageName = inst.packageName,
                    appName = inst.appName,
                    category = stored?.category ?: inst.category,
                    isBlocked = stored?.isBlocked
                        ?: (if (appsStorageLoaded) defaultBlocked else false),
                    isInstalled = true,
                    todayMinutes = usageMinutes[inst.packageName] ?: 0L,
                    isPermanent = isPermanentPackage(inst.packageName, effectivePermanentPackages) || stored?.isPermanent == true
                )
            )
        }
        // 2. Known doomscroll apps not installed (so user sees what's missing) at the bottom.
        // Only after storage + PackageManager have both reported, so nothing flickers.
        if (appsStorageLoaded && appsReady) {
            for (def in BlockedApp.DEFAULT_DOOMSCROLL_APPS) {
                if (!installedByPkg.containsKey(def.packageName)) {
                    val stored = blockedByPkg[def.packageName]
                    rows.add(
                        AppRowItem(
                            packageName = def.packageName,
                            appName = def.appName,
                            category = stored?.category ?: def.category,
                            isBlocked = stored?.isBlocked ?: def.isBlocked,
                            isInstalled = false,
                            todayMinutes = 0L,
                            isPermanent = isPermanentPackage(def.packageName, effectivePermanentPackages) || stored?.isPermanent == true
                        )
                    )
                }
            }
        }
        // Stable alphabetical sort only: installed first, then label. Blocked/usage
        // must NOT affect order so toggles never reshuffle or reset scroll.
        rows.sortedWith(
            compareBy<AppRowItem> { !it.isInstalled }
                .thenBy { it.appName.lowercase() }
        )
    }

    // Stale blocked entries (uninstalled, not in defaults) are hidden from the main
    // list — surfaced only as a count note so they never show as installed.
    val staleUninstalledBlockedCount = remember(blockedApps, installedApps, appsLoadState, appsStorageLoaded, effectivePermanentPackages) {
        if (!appsStorageLoaded || appsLoadState !is AppsLoadState.Ready) 0 else {
            val installedSet = installedApps.map { it.packageName }.toSet()
            val defaultPkgs = DEFAULT_DOOMSCROLL_BY_PACKAGE.keys
            blockedApps.count {
                it.isBlocked && !it.isPermanent && !isPermanentPackage(it.packageName, effectivePermanentPackages) &&
                    it.packageName !in installedSet && it.packageName !in defaultPkgs
            }
        }
    }

    // Installed/system sets derived once per load — reused by filters and rows.
    val systemSet = remember(installedApps) {
        installedApps.filter { it.isSystem }.map { it.packageName }.toSet()
    }
    val boundaryAppCount = remember(mergedAppRows, effectivePermanentPackages, permanentFilterReady) {
        if (!permanentFilterReady) 0 else mergedAppRows.count {
            !it.isPermanent && !isPermanentPackage(it.packageName, effectivePermanentPackages)
        }
    }

    // Search ranking: exact > startsWith > word-start > contains, then installed-first,
    // then alphabetical. derivedStateOf so the list recomputes only when inputs change.
    val rankedApps: List<AppRowItem> by remember(
        mergedAppRows, debouncedQuery, showSystemApps, systemSet, effectivePermanentPackages, permanentFilterReady
    ) {
        derivedStateOf {
            val query = debouncedQuery.trim()
            if (!permanentFilterReady) emptyList() else mergedAppRows.asSequence()
                .filterNot { it.isPermanent || isPermanentPackage(it.packageName, effectivePermanentPackages) }
                .filter { row ->
                    showSystemApps || row.packageName !in systemSet || row.isBlocked
                }
                .mapNotNull { row ->
                    val tier = matchTier(row, query)
                    if (tier < 0) null else row to tier
                }
                .sortedWith(
                    compareBy<Pair<AppRowItem, Int>>(
                        { it.second },
                        { !it.first.isInstalled },
                        { it.first.appName.lowercase() }
                    )
                )
                .map { it.first }
                .toList()
        }
    }

    // Per-category totals ignoring the search query (so headers can say "12 of 34").
    val totalByCategory = remember(mergedAppRows, showSystemApps, systemSet, effectivePermanentPackages, permanentFilterReady) {
        mergedAppRows
            .takeIf { permanentFilterReady }.orEmpty()
            .filterNot { it.isPermanent || isPermanentPackage(it.packageName, effectivePermanentPackages) }
            .filter { showSystemApps || it.packageName !in systemSet || it.isBlocked }
            .groupingBy { it.category }
            .eachCount()
    }

    // Visible categories only: empty groups disappear during search, "Other" sorts last.
    val groups: List<CategoryGroup> = remember(rankedApps, totalByCategory, debouncedQuery) {
        val built = rankedApps
            .groupBy { it.category } // LinkedHashMap: preserves first-encounter order
            .map { (category, apps) ->
                CategoryGroup(
                    category = category,
                    apps = apps,
                    totalCount = totalByCategory[category] ?: apps.size,
                    blockedCount = apps.count { it.isBlocked }
                )
            }
        if (debouncedQuery.isBlank()) {
            // Usage-ordered, not alphabetical: groups with the most-used apps first.
            // "Other"/unknown buckets always trail, whatever their usage.
            built.sortedWith(
                compareBy<CategoryGroup> { isUncategorizedLast(it.category) }
                    .thenByDescending { group -> group.apps.sumOf { it.todayMinutes } }
                    .thenByDescending { it.blockedCount }
                    .thenBy { it.category.lowercase() }
            )
        } else {
            // While searching, keep first-encounter order: the category holding the
            // best-ranked match (e.g. an app literally named "X") renders first
            // instead of being buried under alphabetically earlier categories.
            built
        }
    }

    // "Recommended": top installed apps by today's usage minutes (limit 5), from the
    // same merged rows and system-app filter as the category list — no new plumbing.
    // Rendered only when idle (never while searching) and hidden entirely when there
    // is no usage data (permission missing or every row at 0m): no placeholders.
    val recommendedApps: List<AppRowItem> = remember(mergedAppRows, showSystemApps, systemSet, effectivePermanentPackages, permanentFilterReady) {
        mergedAppRows
            .takeIf { permanentFilterReady }.orEmpty()
            .asSequence()
            .filterNot { it.isPermanent || isPermanentPackage(it.packageName, effectivePermanentPackages) }
            .filter { row ->
                row.isInstalled &&
                    (showSystemApps || row.packageName !in systemSet) &&
                    row.todayMinutes > 0
            }
            .sortedWith(
                compareByDescending<AppRowItem> { it.todayMinutes }
                    .thenBy { it.appName.lowercase() }
            )
            .take(RECOMMENDED_APP_LIMIT)
            .toList()
    }

    // Apply optimistic website overrides before filtering so the switch/lock flips instantly.
    val websiteOverrideMap = websiteOverrides.value
    val websitePermanentOverrideMap = websitePermanentOverrides.value
    val visibleWebsites: List<BlockedWebsite> = remember(
        blockedWebsites, websiteOverrideMap, websitePermanentOverrideMap, effectivePermanentDomains
    ) {
        val withOverrides = if (websiteOverrideMap.isEmpty() && websitePermanentOverrideMap.isEmpty()) blockedWebsites
        else blockedWebsites.map { site ->
            val override = websiteOverrideMap[site.domain]
            val permanentOverride = websitePermanentOverrideMap[site.domain]
            val blockChanged = override != null && override != site.isBlocked
            val permanentChanged = permanentOverride != null && permanentOverride != site.isPermanent
            if (blockChanged || permanentChanged) {
                site.copy(
                    isBlocked = override ?: site.isBlocked,
                    isPermanent = permanentOverride ?: site.isPermanent
                )
            } else site
        }
        if (!permanentFilterReady) emptyList()
        else withOverrides.filterNot { it.isPermanent || isPermanentDomain(it.domain, effectivePermanentDomains) }
    }
    val filteredWebsites: List<BlockedWebsite> by remember(visibleWebsites, debouncedQuery) {
        derivedStateOf {
            if (debouncedQuery.isBlank()) visibleWebsites
            else visibleWebsites.filter {
                it.domain.contains(debouncedQuery, ignoreCase = true) ||
                    it.displayName.contains(debouncedQuery, ignoreCase = true)
            }
        }
    }

    val clearAppSearch: () -> Unit = {
        searchQuery.value = ""
        debouncedQuery = ""
    }

    // ---- Merged groups: create/edit/delete + the merge-selected shortcut ----

    /** Resolve a selection key to a dialog choice using the loaded app/website lists. */
    val resolveMemberChoice: (String) -> GroupMemberChoice? = { selectionKey ->
        val separator = selectionKey.indexOf(':')
        if (separator <= 0 || separator == selectionKey.lastIndex) {
            null
        } else {
            val kind = selectionKey.substring(0, separator)
            val rawKey = selectionKey.substring(separator + 1)
            when (kind) {
                "app" -> normalizedMemberKey("app", rawKey)?.let { key ->
                    val local = mergedAppRows
                        .firstOrNull { it.packageName.equals(rawKey, ignoreCase = true) }
                    if (local?.isPermanent == true || isPermanentPackage(key, effectivePermanentPackages)) {
                        return@let null
                    }
                    GroupMemberChoice("app", key, local?.appName ?: rawKey)
                }
                "website" -> normalizedMemberKey("website", rawKey)?.let { key ->
                    if (isPermanentDomain(key, effectivePermanentDomains)) return@let null
                    val local = visibleWebsites
                        .firstOrNull { it.domain.equals(rawKey, ignoreCase = true) }
                    GroupMemberChoice("website", key, local?.displayName ?: rawKey)
                }
                else -> null
            }
        }
    }

    val mergeSelected: () -> Unit = {
        val choices = selectedKeys.value
            .mapNotNull { resolveMemberChoice(it) }
            .distinctBy { it.selectionKey }
        val alreadyGrouped = choices.firstOrNull { choice ->
            targetGroups.any { group -> group.members.any { member ->
                member.targetKind == choice.kind && member.targetKey == choice.key
            } }
        }
        when {
            choices.size < 2 -> scope.launch {
                snackbarHostState.showSnackbar("Pick at least 2 apps or websites to merge.")
            }
            alreadyGrouped != null -> scope.launch {
                snackbarHostState.showSnackbar("${alreadyGrouped.label} is already in a merged group. Edit that group to change it.")
            }
            else -> groupEditor = GroupEditorRequest(initialMembers = choices)
        }
    }
    val openNewGroup: () -> Unit = {
        if (strictBoundaryConfigLocked) {
            scope.launch { snackbarHostState.showSnackbar("Strict Mode locks boundary changes until it ends.") }
        } else {
            val choices = selectedKeys.value.mapNotNull { resolveMemberChoice(it) }
                .distinctBy { it.selectionKey }
            groupEditor = GroupEditorRequest(initialMembers = choices)
        }
    }
    val openEditGroup: (TargetGroup) -> Unit = { group ->
        if (strictBoundaryConfigLocked) {
            scope.launch { snackbarHostState.showSnackbar("Strict Mode locks boundary changes until it ends.") }
        } else {
            groupEditor = GroupEditorRequest(
                groupId = group.groupId,
                updatedAt = group.updatedAt,
                initialName = group.name,
                initialLimitMinutes = group.dailyLimitMinutes,
                initialLimitEnabled = group.limitEnabled,
                initialMembers = group.members.map {
                    GroupMemberChoice(it.targetKind, it.targetKey, it.targetLabel)
                },
            )
        }
    }
    val requestDeleteGroup: (TargetGroup) -> Unit = { group ->
        if (strictBoundaryConfigLocked) {
            scope.launch { snackbarHostState.showSnackbar("Strict Mode locks boundary changes until it ends.") }
        } else pendingBulk = BulkAction(
            title = "Delete \"${group.name}\"?",
            message = "The merged bucket is removed. Its apps and websites keep their own blocking and limits.",
            confirmLabel = "Delete",
            isDestructive = true,
            onConfirm = {
                scope.launch {
                    val ok = try {
                        targetGroupsRepository.removeGroup(group.groupId)
                    } catch (_: Exception) {
                        false
                    }
                    snackbarHostState.showSnackbar(
                        if (ok) "Deleted \"${group.name}\"" else "Couldn't delete \"${group.name}\"."
                    )
                }
            }
        )
    }

    // Merged-group card switches. Block flips every non-permanent member at once
    // (shared with the individual member toggles above). Limit flips limitEnabled
    // in place, preserving the minutes; the full stored group is upserted (not the
    // permanent-filtered card copy) so hidden permanent members survive the save.
    val onGroupBlockToggle: (TargetGroup, Boolean) -> Unit = { group, next ->
        applyMergedGroupBlock(group, next)
    }
    val onGroupLimitToggle: (TargetGroup, Boolean) -> Unit = { group, next ->
        if (strictBoundaryConfigLocked) {
            scope.launch { snackbarHostState.showSnackbar("Strict Mode locks boundary changes until it ends.") }
        } else if (group.dailyLimitMinutes != null) {
            scope.launch {
                val fullGroup = targetGroups.firstOrNull { it.groupId == group.groupId } ?: group
                val ok = try {
                    targetGroupsRepository.upsertGroup(fullGroup.copy(limitEnabled = next)).saved
                } catch (_: Exception) {
                    false
                }
                if (!ok) {
                    snackbarHostState.showSnackbar("Couldn't update \"${group.name}\" limit.")
                }
            }
        }
    }

    // ---- Bulk presets (confirmation required; 0 matches = explanatory message) ----

    val blockAllSocialApps: () -> Unit = {
        val inCategory = mergedAppRows.filter {
            it.isInstalled && (it.category == "Social" || it.category == "Social Media")
        }
        val targets = inCategory.filter { !it.isBlocked }
        when {
            inCategory.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("No Social apps installed on this device.")
            }
            targets.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("All ${inCategory.size} Social app(s) are already blocked.")
            }
            else -> pendingBulk = BulkAction(
                title = "Block Social apps?",
                message = "This blocks ${targets.size} app(s): ${summarizeNames(targets.map { it.appName })}.",
                confirmLabel = "Block ${targets.size}",
                onConfirm = {
                    scope.launch {
                        val ok = try {
                            settings.setAppsBlockedFullBatch(
                                targets.map {
                                    SettingsRepository.AppBlockUpdate(
                                        it.packageName, it.appName, it.category, true
                                    )
                                }
                            )
                            true
                        } catch (_: Exception) {
                            false
                        }
                        snackbarHostState.showSnackbar(
                            if (ok) "Blocked ${targets.size} Social app(s)."
                            else "Couldn't block those apps. Nothing changed."
                        )
                    }
                }
            )
        }
    }

    val blockAllVideoApps: () -> Unit = {
        val inCategory = mergedAppRows.filter { it.isInstalled && it.category == "Entertainment" }
        val targets = inCategory.filter { !it.isBlocked }
        when {
            inCategory.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("No video/entertainment apps installed on this device.")
            }
            targets.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("All ${inCategory.size} entertainment app(s) are already blocked.")
            }
            else -> pendingBulk = BulkAction(
                title = "Block Video apps?",
                message = "This blocks ${targets.size} app(s): ${summarizeNames(targets.map { it.appName })}.",
                confirmLabel = "Block ${targets.size}",
                onConfirm = {
                    scope.launch {
                        val ok = try {
                            settings.setAppsBlockedFullBatch(
                                targets.map {
                                    SettingsRepository.AppBlockUpdate(
                                        it.packageName, it.appName, it.category, true
                                    )
                                }
                            )
                            true
                        } catch (_: Exception) {
                            false
                        }
                        snackbarHostState.showSnackbar(
                            if (ok) "Blocked ${targets.size} entertainment app(s)."
                            else "Couldn't block those apps. Nothing changed."
                        )
                    }
                }
            )
        }
    }

    val unblockAllApps: () -> Unit = {
        if (boundariesFrozen) {
            // Chip is disabled while frozen; this is defense-in-depth for programmatic calls.
            scope.launch { snackbarHostState.showSnackbar(removalLockedMessage) }
        } else {
            val targets = blockedApps.filter { it.isBlocked }
            if (targets.isEmpty()) {
                scope.launch { snackbarHostState.showSnackbar("No blocked apps to unblock.") }
            } else {
                pendingBulk = BulkAction(
                    title = "Unblock all apps?",
                    message = "This unblocks ${targets.size} app(s): ${summarizeNames(targets.map { it.appName })}. They will be usable immediately.",
                    confirmLabel = "Unblock ${targets.size}",
                    isDestructive = true,
                    onConfirm = {
                        scope.launch {
                            val ok = try {
                                settings.setAppsBlockedBatch(
                                    targets.associate { it.packageName to false }
                                )
                                true
                            } catch (_: Exception) {
                                false
                            }
                            snackbarHostState.showSnackbar(
                                if (ok) "Unblocked ${targets.size} app(s)."
                                else "Couldn't unblock those apps. Nothing changed."
                            )
                        }
                    }
                )
            }
        }
    }

    val blockSocialSites: () -> Unit = {
        val inCategory = blockedWebsites.filter {
            it.category == "Social" || it.category == "Social Media"
        }
        val targets = inCategory.filter { !it.isBlocked }
        when {
            inCategory.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("No Social websites in your list.")
            }
            targets.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("All ${inCategory.size} Social site(s) are already blocked.")
            }
            else -> pendingBulk = BulkAction(
                title = "Block Social sites?",
                message = "This blocks ${targets.size} site(s): ${summarizeNames(targets.map { it.domain })}.",
                confirmLabel = "Block ${targets.size}",
                onConfirm = {
                    scope.launch {
                        val ok = try {
                            settings.setWebsitesBlockedBatch(targets.associate { it.domain to true })
                            true
                        } catch (_: Exception) {
                            false
                        }
                        snackbarHostState.showSnackbar(
                            if (ok) "Blocked ${targets.size} Social site(s)."
                            else "Couldn't block those sites. Nothing changed."
                        )
                    }
                }
            )
        }
    }

    val blockVideoSites: () -> Unit = {
        val inCategory = blockedWebsites.filter { it.category == "Entertainment" }
        val targets = inCategory.filter { !it.isBlocked }
        when {
            inCategory.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("No entertainment websites in your list.")
            }
            targets.isEmpty() -> scope.launch {
                snackbarHostState.showSnackbar("All ${inCategory.size} entertainment site(s) are already blocked.")
            }
            else -> pendingBulk = BulkAction(
                title = "Block Video sites?",
                message = "This blocks ${targets.size} site(s): ${summarizeNames(targets.map { it.domain })}.",
                confirmLabel = "Block ${targets.size}",
                onConfirm = {
                    scope.launch {
                        val ok = try {
                            settings.setWebsitesBlockedBatch(targets.associate { it.domain to true })
                            true
                        } catch (_: Exception) {
                            false
                        }
                        snackbarHostState.showSnackbar(
                            if (ok) "Blocked ${targets.size} video site(s)."
                            else "Couldn't block those sites. Nothing changed."
                        )
                    }
                }
            )
        }
    }

    val unblockAllSites: () -> Unit = {
        if (boundariesFrozen) {
            // Chip is disabled while frozen; this is defense-in-depth for programmatic calls.
            scope.launch { snackbarHostState.showSnackbar(removalLockedMessage) }
        } else {
            val targets = blockedWebsites.filter { it.isBlocked }
            if (targets.isEmpty()) {
                scope.launch { snackbarHostState.showSnackbar("No blocked websites to unblock.") }
            } else {
                pendingBulk = BulkAction(
                    title = "Unblock all websites?",
                    message = "This unblocks ${targets.size} site(s): ${summarizeNames(targets.map { it.domain })}.",
                    confirmLabel = "Unblock ${targets.size}",
                    isDestructive = true,
                    onConfirm = {
                        scope.launch {
                            val ok = try {
                                settings.setWebsitesBlockedBatch(targets.associate { it.domain to false })
                                true
                            } catch (_: Exception) {
                                false
                            }
                            snackbarHostState.showSnackbar(
                                if (ok) "Unblocked ${targets.size} site(s)."
                                else "Couldn't unblock those sites. Nothing changed."
                            )
                        }
                    }
                )
            }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
    ) {
        AdaptiveContentFrame(modifier = Modifier.fillMaxSize(), maxContentWidth = 960.dp) {
          Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = UiTokens.ScreenPadding)
          ) {
            Spacer(Modifier.height(4.dp))

            // TopAppBar-style header: back arrow + title + search action.
            StaggeredFadeSlide(visible = entered, index = 0, screenKey = "app_picker") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    IconButton(onClick = onBack) {
                        Icon(
                            Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = "Back to boundaries",
                            tint = MaterialTheme.colorScheme.onSurface
                        )
                    }
                    Text(
                        text = "Manage blocks",
                        style = MaterialTheme.typography.titleLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        modifier = Modifier.weight(1f)
                    )
                    if (!selectionMode) {
                        TextButton(onClick = { selectionMode = true }) {
                            Text("Merge")
                        }
                    }
                    IconButton(
                        onClick = {
                            searchActive = !searchActive
                            if (!searchActive) clearAppSearch()
                        }
                    ) {
                        Icon(
                            imageVector = if (searchActive) Icons.Rounded.Close else Icons.Rounded.Search,
                            contentDescription = if (searchActive) "Close search" else "Search",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
            }

            if (searchActive) {
                // Search field owns its state read so typing doesn't recompose the list.
                SearchField(
                    query = searchQuery,
                    onQueryChange = { searchQuery.value = it },
                    placeholder = if (selectedTab == PickerTab.APPLICATIONS) {
                        "Search installed apps…"
                    } else {
                        "Search websites…"
                    },
                    focusRequester = searchFocusRequester
                )
                Spacer(Modifier.height(8.dp))
            }

            // Selection mode bar: one shared selection across apps AND websites.
            if (selectionMode) {
                StaggeredFadeSlide(visible = entered, index = 2, screenKey = "app_picker") {
                    SelectionActionBar(
                        count = selectedKeys.value.count { resolveMemberChoice(it) != null },
                        onCancel = exitSelection,
                        onMerge = mergeSelected,
                    )
                }
                Spacer(Modifier.height(8.dp))
                Text(
                    text = "Choose apps and websites below. Your selection stays when you switch tabs.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
            }

            Text(
                text = if (selectedTab == PickerTab.APPLICATIONS) {
                    "Use credits or set a daily limit for each app."
                } else {
                    "Choose which websites need scroll-time credits."
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(bottom = 8.dp)
            )

            // Merged groups: every existing bucket with today's combined total + limit,
            // plus the entry point for a new merge. Shared by both tabs.
            if (!selectionMode) {
                StaggeredFadeSlide(visible = entered, index = 2, screenKey = "app_picker") {
                    MergedGroupsSection(
                        groups = boundaryTargetGroups,
                        usageByGroup = groupUsageToday,
                        localAppMinutes = usageMinutes,
                        blockStateForGroup = { shown ->
                            mergedGroupBlockState(
                                members = shown.members,
                                blockedApps = blockedApps,
                                blockedWebsites = blockedWebsites,
                                permanentPackages = effectivePermanentPackages,
                                permanentDomains = effectivePermanentDomains,
                            )
                        },
                        onBlockToggle = onGroupBlockToggle,
                        onLimitToggle = onGroupLimitToggle,
                        onNew = openNewGroup,
                        onEdit = { shown -> targetGroups.firstOrNull { it.groupId == shown.groupId }?.let(openEditGroup) },
                        onDelete = { shown -> targetGroups.firstOrNull { it.groupId == shown.groupId }?.let(requestDeleteGroup) },
                    )
                }
                Spacer(Modifier.height(4.dp))
            }

            // Seamless M3 tabs (no segmented pills, no divider line).
            StaggeredFadeSlide(visible = entered, index = 1, screenKey = "app_picker") {
                PrimaryTabRow(
                    selectedTabIndex = if (selectedTab == PickerTab.APPLICATIONS) 0 else 1,
                    containerColor = Color.Transparent,
                    divider = {}
                ) {
                    Tab(
                        selected = selectedTab == PickerTab.APPLICATIONS,
                        onClick = { onTabChange(PickerTab.APPLICATIONS) },
                        text = { Text("Applications") }
                    )
                    Tab(
                        selected = selectedTab == PickerTab.WEBSITES,
                        onClick = { onTabChange(PickerTab.WEBSITES) },
                        text = {
                            Text(
                                if (websitesStorageLoaded) "Websites (${visibleWebsites.count { it.isBlocked }})"
                                else "Websites"
                            )
                        }
                    )
                }
            }

            // Tab bodies switch instantly (direct when, no AnimatedContent crossfade);
            // hoisted list states survive, so scroll position is preserved.
            when (selectedTab) {
                PickerTab.APPLICATIONS -> {
                    // Single Column child per tab body so presets + count + list share
                    // one Column. The chips strip stays pinned above the list with an
                    // opaque background.
                    Column(modifier = Modifier.fillMaxSize()) {
                    // Keep bulk operations behind Options so the app list starts in view.
                    // The parent owns the 16dp start alignment; the end padding lets the last
                    // chip scroll fully into view instead of vanishing under the parent edge.
                    // Opaque background so scrolling content never shows through the strip.
                    if (showAppOptions) LazyRow(
                        modifier = Modifier.fillMaxWidth()
                            .background(MaterialTheme.colorScheme.background),
                        contentPadding = PaddingValues(end = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        item {
                            TonalActionChip(
                                label = "Block social",
                                icon = Icons.Rounded.Share,
                                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                                onClick = blockAllSocialApps,
                                modifier = Modifier.animateItem()
                            )
                        }
                        item {
                            TonalActionChip(
                                label = "Block video",
                                icon = Icons.Rounded.PlayArrow,
                                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                                onClick = blockAllVideoApps,
                                modifier = Modifier.animateItem()
                            )
                        }
                        item {
                            TonalActionChip(
                                label = "Unblock all",
                                icon = Icons.Rounded.LockOpen,
                                containerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                                contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                                enabled = !boundariesFrozen,
                                onClick = unblockAllApps,
                                modifier = Modifier.animateItem()
                            )
                        }
                    }

                    if (showAppOptions) Spacer(Modifier.height(8.dp))

                    val loadState = appsLoadState
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .animateContentSize(animationSpec = MotionTokens.SpatialIntSize),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = when {
                                loadState is AppsLoadState.Loading -> "Loading installed apps…"
                                loadState is AppsLoadState.Error -> "Couldn't load installed apps"
                                appsStorageLoaded -> if (rankedApps.size == boundaryAppCount) {
                                    "Showing $boundaryAppCount apps"
                                } else {
                                    "Showing ${rankedApps.size} of $boundaryAppCount apps"
                                }
                                else -> "Loading boundaries…"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(onClick = { showAppOptions = !showAppOptions }) {
                            Text(if (showAppOptions) "Hide options" else "Options")
                            Icon(Icons.Rounded.ExpandMore, contentDescription = null)
                        }
                    }

                    if (showAppOptions) Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Show system apps", style = MaterialTheme.typography.bodyMedium)
                        Spacer(Modifier.width(8.dp))
                        Switch(
                            checked = showSystemApps,
                            onCheckedChange = { showSystemApps = it },
                            modifier = Modifier.semantics { contentDescription = "Show system apps" }
                        )
                    }

                    Spacer(Modifier.height(4.dp))

                    if (websitesStorageLoaded && visibleWebsites.any { it.isBlocked }) {
                        TextButton(
                            onClick = { onTabChange(PickerTab.WEBSITES) },
                            contentPadding = PaddingValues(horizontal = 4.dp),
                        ) {
                            Icon(Icons.Rounded.Language, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("${visibleWebsites.count { it.isBlocked }} blocked websites · View and edit")
                        }
                    }

                    // Weighted box owns the remaining space: loading/error/empty states and
                    // the list all fill exactly this region, never the chips strip above.
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                    ) {
                    when {
                        loadState is AppsLoadState.Loading -> {
                            LoadingState("Loading installed apps…")
                        }
                        loadState is AppsLoadState.Error -> {
                            AppsErrorState(message = loadState.message, onRetry = { loadAttempt++ })
                        }
                        installedApps.isEmpty() -> {
                            ListStateMessage(
                                message = "No launchable apps found on this device. If apps just finished installing, retry to refresh the list.",
                                actionLabel = "Retry",
                                onAction = { loadAttempt++ }
                            )
                        }
                        else -> {
                            Column(modifier = Modifier.fillMaxSize()) {
                            if (rankedApps.isEmpty()) {
                                ListStateMessage(
                                    message = "No apps match. Try a different search.",
                                    actionLabel = "Clear search",
                                    onAction = clearAppSearch
                                )
                            } else {
                                val isSearching = debouncedQuery.isNotBlank()
                                LazyColumn(
                                    state = appsListState,
                                    verticalArrangement = Arrangement.spacedBy(UiTokens.ItemGap),
                                    contentPadding = PaddingValues(bottom = 24.dp),
                                    modifier = Modifier.weight(1f).fillMaxWidth()
                                ) {
                                    // "Recommended" leads the idle list: top used apps with the
                                    // exact same row behavior as category rows (distinct keys so
                                    // the two sections never collide). Hidden while searching
                                    // and hidden entirely when there is no usage data.
                                    if (!isSearching && recommendedApps.isNotEmpty()) {
                                        item(
                                            key = "recommended-header",
                                            contentType = "recommendedHeader"
                                        ) {
                                            RecommendedHeader(
                                                modifier = Modifier.animateItem()
                                            )
                                        }
                                        items(
                                            items = recommendedApps,
                                            key = { "recommended-${it.packageName}" },
                                            contentType = { "app" }
                                        ) { app ->
                                            AppRowWithOverrides(
                                                app = app,
                                                limits = limits,
                                                appOverrides = appOverrides,
                                                appPermanentOverrides = appPermanentOverrides,
                                                onAppToggle = onAppToggle,
                                                onAppPermanentToggle = onAppPermanentToggle,
                                                onLimitClick = onLimitClick,
                                                boundariesFrozen = boundariesFrozen,
                                                strictBoundaryConfigLocked = strictBoundaryConfigLocked,
                                                lockedMessage = removalLockedMessage,
                                                selectionMode = selectionMode,
                                                selected = selectedKeys.value.contains("app:${app.packageName.lowercase()}"),
                                                onSelectionToggle = { toggleSelection("app:${app.packageName.lowercase()}") },
                                                onLongPress = { enterSelection("app:${app.packageName.lowercase()}") },
                                                modifier = Modifier.animateItem()
                                            )
                                        }
                                    }
                                    groups.forEach { group ->
                                        // During search every matching category is expanded;
                                        // otherwise the remembered override wins, defaulting to
                                        // expanded when the category holds a blocked app.
                                        val expanded = isSearching || selectionMode ||
                                            (categoryExpansion.value[group.category]
                                                ?: (group.blockedCount > 0 || group.apps.any { it.isPermanent }))
                                        item(
                                            key = "category-${group.category}",
                                            contentType = "categoryHeader"
                                        ) {
                                            CategoryHeader(
                                                group = group,
                                                expanded = expanded,
                                                isSearching = isSearching,
                                                modifier = Modifier.animateItem(),
                                                onToggle = {
                                                    categoryExpansion.value =
                                                        categoryExpansion.value +
                                                            (group.category to !expanded)
                                                }
                                            )
                                        }
                                        if (expanded) {
                                            items(
                                                items = group.apps,
                                                key = { it.packageName },
                                                contentType = { "app" }
                                            ) { app ->
                                                AppRowWithOverrides(
                                                    app = app,
                                                    limits = limits,
                                                    appOverrides = appOverrides,
                                                    appPermanentOverrides = appPermanentOverrides,
                                                    onAppToggle = onAppToggle,
                                                    onAppPermanentToggle = onAppPermanentToggle,
                                                    onLimitClick = onLimitClick,
                                                    boundariesFrozen = boundariesFrozen,
                                                    strictBoundaryConfigLocked = strictBoundaryConfigLocked,
                                                    lockedMessage = removalLockedMessage,
                                                    selectionMode = selectionMode,
                                                    selected = selectedKeys.value.contains("app:${app.packageName.lowercase()}"),
                                                    onSelectionToggle = { toggleSelection("app:${app.packageName.lowercase()}") },
                                                    onLongPress = { enterSelection("app:${app.packageName.lowercase()}") },
                                                    modifier = Modifier.animateItem()
                                                )
                                            }
                                        }
                                    }
                                }
                            } // else (list)
                            } // Column (stale note + list)
                        } // else -> (content ready)
                    } // when (load state)
                    } // Box (weighted content region)
                    } // Column (tab body)
                }

                PickerTab.WEBSITES -> {
                    // Same single-Column treatment as APPLICATIONS: the header/presets/list
                    // share one Column here too.
                    Column(modifier = Modifier.fillMaxSize()) {
                    Spacer(Modifier.height(12.dp))

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .animateContentSize(animationSpec = MotionTokens.SpatialIntSize),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = if (websitesStorageLoaded) {
                                if (filteredWebsites.size == visibleWebsites.size) {
                                    "Showing ${visibleWebsites.size} sites"
                                } else {
                                    "Showing ${filteredWebsites.size} of ${visibleWebsites.size} sites"
                                }
                            } else {
                                "Loading website boundaries…"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        TonalActionChip(
                            label = "Add website",
                            icon = Icons.Rounded.Add,
                            containerColor = MaterialTheme.colorScheme.secondaryContainer,
                            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                            onClick = {
                                websiteInputError = null
                                showAddWebsiteDialog = true
                            }
                        )
                    }

                    Spacer(Modifier.height(12.dp))

                    // Website presets (filled tonal, no borders). Same end padding as the
                    // apps preset row so the trailing chip scrolls fully into view.
                    // Opaque background so scrolling content never shows through the strip.
                    LazyRow(
                        modifier = Modifier.fillMaxWidth()
                            .background(MaterialTheme.colorScheme.background),
                        contentPadding = PaddingValues(end = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        item {
                            TonalActionChip(
                                label = "Block social",
                                icon = Icons.Rounded.Share,
                                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                                onClick = blockSocialSites,
                                modifier = Modifier.animateItem()
                            )
                        }
                        item {
                            TonalActionChip(
                                label = "Block video",
                                icon = Icons.Rounded.PlayArrow,
                                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                                onClick = blockVideoSites,
                                modifier = Modifier.animateItem()
                            )
                        }
                        item {
                            TonalActionChip(
                                label = "Unblock all",
                                icon = Icons.Rounded.LockOpen,
                                containerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                                contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                                enabled = !boundariesFrozen,
                                onClick = unblockAllSites,
                                modifier = Modifier.animateItem()
                            )
                        }
                    }

                    Spacer(Modifier.height(12.dp))

                    // Weighted box owns the remaining space (same as APPLICATIONS above).
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                    ) {
                    when {
                        !websitesStorageLoaded -> LoadingState("Loading website boundaries…")
                        visibleWebsites.isEmpty() -> ListStateMessage(
                            message = "No websites yet. Add a domain or use a preset above.",
                            actionLabel = "Add Website",
                            onAction = {
                                websiteInputError = null
                                showAddWebsiteDialog = true
                            }
                        )
                        filteredWebsites.isEmpty() -> ListStateMessage(
                            message = "No websites match \"$debouncedQuery\".",
                            actionLabel = "Clear search",
                            onAction = clearAppSearch
                        )
                        else -> LazyColumn(
                            state = websitesListState,
                            verticalArrangement = Arrangement.spacedBy(UiTokens.ItemGap),
                            contentPadding = PaddingValues(bottom = 24.dp),
                            modifier = Modifier.fillMaxSize()
                        ) {
                            items(filteredWebsites, key = { it.domain }) { site ->
                                WebsiteRow(
                                    site = site,
                                    onToggle = onWebsiteToggle,
                                    onPermanentToggle = {
                                        onWebsitePermanentToggle(site.domain, !site.isPermanent)
                                    },
                                    onDeleteRequest = onWebsiteDeleteRequest,
                                    modifier = Modifier.animateItem(),
                                    boundariesFrozen = boundariesFrozen,
                                    strictBoundaryConfigLocked = strictBoundaryConfigLocked,
                                    lockedMessage = removalLockedMessage,
                                    selectionMode = selectionMode,
                                    selected = selectedKeys.value.contains("website:${site.domain.lowercase()}"),
                                    onSelectionToggle = { toggleSelection("website:${site.domain.lowercase()}") },
                                    onLongPress = { enterSelection("website:${site.domain.lowercase()}") }
                                )
                            }
                        }
                    } // when (websites load state)
                    } // Box (weighted content region)
                    } // Column (tab body)
                }
            } // when(selectedTab)
          }
        }

        SnackbarHost(
            hostState = snackbarHostState,
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(16.dp)
        )
    }

    pendingPermanentApp?.let { app ->
        AlertDialog(
            onDismissRequest = { pendingPermanentApp = null },
            title = { Text("Permanently block ${app.appName}") },
            text = {
                Text("This app will stay blocked indefinitely. FocusLock will not offer credits, emergency passes, grace time, or an in-app removal control for it.")
            },
            confirmButton = {
                Button(onClick = {
                    pendingPermanentApp = null
                    appPermanentOverrides.value = appPermanentOverrides.value + (app.packageName to true)
                    scope.launch {
                        // The dedicated write is the durable operation. Legacy Settings
                        // metadata is only a display mirror; its failure must not claim
                        // that a permanent block failed after it was already persisted.
                        val ok = try { permanentBlocks.add(app.packageName, app.appName) } catch (_: Exception) { false }
                        if (ok) {
                            try { settings.setAppPermanent(app.packageName, true) } catch (_: Exception) { }
                        }
                        appPermanentOverrides.value = appPermanentOverrides.value - app.packageName
                        if (!ok) snackbarHostState.showSnackbar("Couldn't permanently block ${app.appName}.")
                    }
                }) { Text("Block permanently") }
            },
            dismissButton = { TextButton(onClick = { pendingPermanentApp = null }) { Text("Cancel") } }
        )
    }

    // Dialog: Add one or several custom websites. Keep invalid entries in the field
    // after a partial save so the user can correct them without retyping.
    if (showAddWebsiteDialog) {
        AlertDialog(
            onDismissRequest = {
                showAddWebsiteDialog = false
                websiteInputError = null
            },
            title = {
                Text(
                    "Add websites",
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "Paste websites separated by a new line, comma, or space. They will be blocked in your browsers.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    OutlinedTextField(
                        value = newWebsiteInput,
                        onValueChange = {
                            newWebsiteInput = it
                            websiteInputError = null
                        },
                        placeholder = { Text("youtube.com\nreddit.com\nexample.org") },
                        minLines = 3,
                        maxLines = 6,
                        isError = websiteInputError != null,
                        supportingText = {
                            websiteInputError?.let {
                                Text(it, style = MaterialTheme.typography.bodyMedium)
                            }
                        },
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Text(
                        "URLs are reduced to domains. Duplicates already in your list are skipped.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val entries = newWebsiteInput.split(Regex("[,;\\s]+"))
                            .map(String::trim).filter(String::isNotEmpty)
                        val invalid = entries.filter { normalizeDomainInput(it) == null }
                        val existing = blockedWebsites.map { it.domain.lowercase() }.toSet()
                        val toAdd = entries.mapNotNull(::normalizeDomainInput)
                            .distinct().filterNot { it in existing }
                        when {
                            entries.isEmpty() -> websiteInputError = "Enter at least one website"
                            toAdd.isEmpty() && invalid.isNotEmpty() ->
                                websiteInputError = "Check these websites: ${invalid.take(3).joinToString(", ")}"
                            toAdd.isEmpty() -> websiteInputError = "These websites are already in your list"
                            else -> scope.launch {
                                addingWebsites = true
                                val failed = mutableListOf<String>()
                                var added = 0
                                for (domain in toAdd) {
                                    val ok = try { settings.addCustomWebsite(domain) } catch (_: Exception) { false }
                                    if (ok) added++ else failed += domain
                                }
                                addingWebsites = false
                                val remaining = invalid + failed
                                if (remaining.isEmpty()) {
                                    newWebsiteInput = ""
                                    websiteInputError = null
                                    showAddWebsiteDialog = false
                                } else {
                                    newWebsiteInput = remaining.joinToString("\n")
                                    websiteInputError = "Check the remaining websites and try again"
                                }
                                if (added > 0) snackbarHostState.showSnackbar(
                                    "Added $added ${if (added == 1) "website" else "websites"} to your blocks"
                                )
                            }
                        }
                    },
                    enabled = !addingWebsites,
                    shape = MaterialTheme.shapes.medium
                ) {
                    Text(if (addingWebsites) "Adding…" else "Add websites")
                }
            },
            dismissButton = {
                TextButton(onClick = {
                    showAddWebsiteDialog = false
                    websiteInputError = null
                }) {
                    Text("Cancel")
                }
            },
            shape = MaterialTheme.shapes.large
        )
    }

    // Dialog: confirm custom website delete (destructive action)
    pendingDeleteSite?.let { site ->
        AlertDialog(
            onDismissRequest = { pendingDeleteSite = null },
            title = {
                Text(
                    "Remove ${site.domain}?",
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                )
            },
            text = { Text("This removes it from your website boundaries. You can add it again anytime.") },
            confirmButton = {
                TextButton(onClick = {
                    val domain = site.domain
                    pendingDeleteSite = null
                    scope.launch {
                        val ok = try {
                            settings.removeCustomWebsite(domain)
                            true
                        } catch (_: Exception) {
                            false
                        }
                        snackbarHostState.showSnackbar(
                            if (ok) "Removed $domain" else "Couldn't remove $domain."
                        )
                    }
                }) {
                    Text("Remove", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteSite = null }) { Text("Cancel") }
            },
            shape = MaterialTheme.shapes.large
        )
    }

    // Dialog: bulk preset confirmation (shows exactly how many rows are affected)
    pendingBulk?.let { action ->
        AlertDialog(
            onDismissRequest = { pendingBulk = null },
            title = {
                Text(
                    action.title,
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                )
            },
            text = { Text(action.message) },
            confirmButton = {
                TextButton(onClick = {
                    pendingBulk = null
                    action.onConfirm()
                }) {
                    Text(
                        action.confirmLabel,
                        color = if (action.isDestructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingBulk = null }) { Text("Cancel") }
            },
            shape = MaterialTheme.shapes.large
        )
    }

    // Dialog: per-app daily limit
    limitTarget?.let { app ->
        AppLimitDialog(
            app = app,
            existingLimit = limits[app.packageName],
            onDismiss = { limitTarget = null },
            onSave = { minutes ->
                limitTarget = null
                scope.launch {
                    val ok = try {
                        appLimits.setLimit(app.packageName, minutes)
                    } catch (_: Exception) {
                        false
                    }
                    snackbarHostState.showSnackbar(
                        if (ok) "Daily limit set: ${minutes}m for ${app.appName}"
                        else "Couldn't save the limit for ${app.appName}."
                    )
                }
            },
            onRemove = {
                limitTarget = null
                scope.launch {
                    val ok = try {
                        appLimits.removeLimit(app.packageName)
                    } catch (_: Exception) {
                        false
                    }
                    snackbarHostState.showSnackbar(
                        if (ok) "Daily limit removed for ${app.appName}"
                        else "Couldn't remove the limit for ${app.appName}."
                    )
                }
            }
        )
    }

    // Dialog: create/edit a merged group (name + combined daily limit + member picker).
    groupEditor?.let { request ->
        // All-device catalog folded into the local candidate lists, deduped by the same
        // "kind:key" identity the dialog uses. Remote-only targets (a Windows exe, an
        // extension-only domain) become selectable with their label and provenance;
        // local rows that also appear remotely inherit the device provenance.
        val knownChoices: List<GroupMemberChoice> = remember(knownTargets, effectivePermanentPackages, effectivePermanentDomains, permanentFilterReady) {
            if (!permanentFilterReady) return@remember emptyList()
            knownTargets.mapNotNull { target ->
                val kind = if (target.targetKind.trim().lowercase() == "website") "website" else "app"
                val key = normalizedMemberKey(kind, target.targetKey) ?: return@mapNotNull null
                val labels = target.devices
                    .map { deviceLabel(it.name, it.platform) }
                    .distinct()
                GroupMemberChoice(
                    kind = kind,
                    key = key,
                    label = target.targetLabel.trim().ifEmpty { key },
                    deviceLabels = if (labels.size > 3) labels.take(3) + "+${labels.size - 3} more" else labels,
                )
            }.filterNot { choice ->
                if (choice.kind == "app") isPermanentPackage(choice.key, effectivePermanentPackages)
                else isPermanentDomain(choice.key, effectivePermanentDomains)
            }.distinctBy { it.selectionKey }
        }
        val knownByKey = remember(knownChoices) { knownChoices.associateBy { it.selectionKey } }
        val appChoices = remember(mergedAppRows, knownByKey, effectivePermanentPackages, permanentFilterReady) {
            if (!permanentFilterReady) return@remember emptyList()
            val local = mergedAppRows.mapNotNull { row ->
                if (row.isPermanent || isPermanentPackage(row.packageName, effectivePermanentPackages)) return@mapNotNull null
                normalizedMemberKey("app", row.packageName)?.let { key ->
                    GroupMemberChoice(
                        "app",
                        key,
                        row.appName,
                        knownByKey["app:$key"]?.deviceLabels.orEmpty(),
                    )
                }
            }
            (local + knownByKey.values.filter { it.kind == "app" }).distinctBy { it.selectionKey }
        }
        val websiteChoices = remember(visibleWebsites, knownByKey, effectivePermanentDomains, permanentFilterReady) {
            if (!permanentFilterReady) return@remember emptyList()
            val local = visibleWebsites.mapNotNull { site ->
                if (site.isPermanent || isPermanentDomain(site.domain, effectivePermanentDomains)) return@mapNotNull null
                normalizedMemberKey("website", site.domain)?.let { key ->
                    GroupMemberChoice(
                        "website",
                        key,
                        site.displayName,
                        knownByKey["website:$key"]?.deviceLabels.orEmpty(),
                    )
                }
            }
            (local + knownByKey.values.filter { it.kind == "website" }).distinctBy { it.selectionKey }
        }
        // Targets already merged elsewhere are shown disabled: the repository (like the
        // server) keeps the first group per target, so offering them would silently
        // shrink the new group below its two-member minimum.
        val claimedBy = remember(targetGroups, request.groupId) {
            buildMap {
                for (group in targetGroups) {
                    if (group.groupId == request.groupId) continue
                    for (member in group.members) {
                        put("${member.targetKind}:${member.targetKey}", group.name)
                    }
                }
            }
        }
        GroupEditorDialog(
            request = request,
            appChoices = appChoices,
            websiteChoices = websiteChoices,
            permanentPackages = effectivePermanentPackages,
            permanentDomains = effectivePermanentDomains,
            claimedBy = claimedBy,
            onDismiss = { groupEditor = null },
            onSave = { name, limitMinutes, limitEnabled, members ->
                scope.launch {
                    val result = try {
                        targetGroupsRepository.upsertGroup(
                            TargetGroup(
                                groupId = request.groupId ?: UUID.randomUUID().toString(),
                                name = name,
                                members = members.map {
                                    TargetGroupMember(it.kind, it.key, it.label)
                                },
                                dailyLimitMinutes = limitMinutes,
                                limitEnabled = limitEnabled,
                                updatedAt = request.updatedAt,
                            )
                        )
                    } catch (_: Exception) {
                        UpsertResult(saved = false)
                    }
                    when {
                        !result.saved -> {
                            // Keep the editor open so the input is not lost; nothing was
                            // written and the sync clock was not stamped.
                            snackbarHostState.showSnackbar("Couldn't save — try again")
                        }
                        result.groupDiscarded -> {
                            groupEditor = null
                            exitSelection()
                            snackbarHostState.showSnackbar(
                                "A group needs at least 2 members — \"$name\" wasn't created."
                            )
                        }
                        result.droppedMemberLabels.isNotEmpty() -> {
                            groupEditor = null
                            exitSelection()
                            snackbarHostState.showSnackbar(
                                "Saved \"$name\" — already merged elsewhere: " +
                                    result.droppedMemberLabels.joinToString(", ") + "."
                            )
                        }
                        else -> {
                            groupEditor = null
                            exitSelection()
                            snackbarHostState.showSnackbar("Saved \"$name\"")
                        }
                    }
                }
            }
        )
    }
}

/**
 * Search input extracted from [AppPickerScreen]. [query] is passed as a state object
 * rather than a String so the value read happens here — only this field recomposes per
 * keystroke, not the screen root or the filtered app list. Filled container, no outline.
 */
@Composable
private fun SearchField(
    query: MutableState<String>,
    onQueryChange: (String) -> Unit,
    placeholder: String,
    focusRequester: FocusRequester
) {
    TextField(
        value = query.value,
        onValueChange = onQueryChange,
        placeholder = {
            Text(placeholder, color = MaterialTheme.colorScheme.onSurfaceVariant)
        },
        leadingIcon = {
            Icon(
                Icons.Rounded.Search,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant
            )
        },
        trailingIcon = {
            if (query.value.isNotEmpty()) {
                IconButton(onClick = { onQueryChange("") }) {
                    Icon(
                        Icons.Rounded.Close,
                        contentDescription = "Clear search",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        },
        singleLine = true,
        shape = RoundedCornerShape(12.dp),
        colors = TextFieldDefaults.colors(
            focusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            focusedIndicatorColor = Color.Transparent,
            unfocusedIndicatorColor = Color.Transparent,
            disabledIndicatorColor = Color.Transparent
        ),
        modifier = Modifier
            .fillMaxWidth()
            .focusRequester(focusRequester)
    )
}

@Composable
private fun LoadingState(message: String) {
    Box(
        modifier = Modifier.fillMaxSize(),
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            CircularProgressIndicator(color = MaterialTheme.colorScheme.primary)
            Text(
                message,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

@Composable
private fun AppsErrorState(message: String, onRetry: () -> Unit) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(top = 24.dp),
        contentAlignment = Alignment.TopCenter
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.padding(horizontal = 16.dp)
        ) {
            Icon(
                Icons.Rounded.ErrorOutline,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.error,
                modifier = Modifier.size(32.dp)
            )
            Text(
                "Couldn't load installed apps",
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface
            )
            Text(
                message,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center
            )
            Button(onClick = onRetry, shape = MaterialTheme.shapes.medium) {
                Text("Retry")
            }
        }
    }
}

@Composable
private fun ListStateMessage(
    message: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(top = 32.dp),
        contentAlignment = Alignment.TopCenter
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.padding(horizontal = 16.dp)
        ) {
            Text(
                message,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center
            )
            if (actionLabel != null && onAction != null) {
                TextButton(onClick = onAction) { Text(actionLabel) }
            }
        }
    }
}

/**
 * Collapsible category section header. Styled like the shared SectionHeader (small
 * semibold onSurfaceVariant label) but it owns a 48dp tap target, a leading 32dp
 * tonal category [IconBadge], a rotating trailing chevron and the count that shows
 * "X of Y" while searching or "N blocked" when the category has blocked apps.
 * The extra 16dp top padding spaces groups apart without inflating the 10dp gap
 * between rows inside a group.
 */
@Composable
private fun CategoryHeader(
    group: CategoryGroup,
    expanded: Boolean,
    isSearching: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier
) {
    val chevronRotation by animateFloatAsState(
        targetValue = if (expanded) 0f else -90f,
        animationSpec = MotionTokens.ChevronFloat,
        label = "categoryChevron"
    )
    val pressInteraction = remember { MutableInteractionSource() }
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 16.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(pressScaleModifier(pressInteraction))
                .clip(RoundedCornerShape(10.dp))
                .clickable(
                    interactionSource = pressInteraction,
                    indication = LocalIndication.current,
                    role = Role.Button,
                    onClick = onToggle
                )
                .heightIn(min = 48.dp)
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconBadge(
                icon = categoryIcon(group.category),
                contentDescription = null,
                size = 32.dp
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = group.category,
                style = MaterialTheme.typography.titleSmall.copy(
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 0.1.sp
                ),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = when {
                    isSearching -> "${group.apps.size} of ${group.totalCount}"
                    group.blockedCount == 1 -> "1 blocked"
                    group.blockedCount > 1 -> "${group.blockedCount} blocked"
                    group.totalCount == 1 -> "1 app"
                    else -> "${group.totalCount} apps"
                },
                style = MaterialTheme.typography.bodyMedium,
                color = if (group.blockedCount > 0) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
                maxLines = 1
            )
            Spacer(Modifier.width(4.dp))
            Icon(
                imageVector = Icons.Rounded.ExpandMore,
                contentDescription = if (expanded) {
                    "Collapse ${group.category}"
                } else {
                    "Expand ${group.category}"
                },
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .size(20.dp)
                    .graphicsLayer { rotationZ = chevronRotation }
            )
        }
    }
}

/**
 * Non-collapsible header for the "Recommended" section: same row rhythm as
 * [CategoryHeader] (32dp tonal badge + semibold label) with a quiet "Most used"
 * trailing label instead of a chevron/count, since the section is a fixed
 * top-5 with no collapse behavior.
 */
@Composable
private fun RecommendedHeader(
    modifier: Modifier = Modifier
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 16.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconBadge(
                icon = Icons.Rounded.Star,
                contentDescription = null,
                size = 32.dp
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = "Recommended",
                style = MaterialTheme.typography.titleSmall.copy(
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 0.1.sp
                ),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = "Most used",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1
            )
        }
    }
}

/**
 * One app row with optimistic block/permanent overrides applied per item (and
 * remembered), so a single toggle invalidates only that row. Shared verbatim by
 * the "Recommended" section and the category groups, so both behave identically
 * (toggle, limit dialog, always-block lock, freeze gating).
 */
@Composable
private fun AppRowWithOverrides(
    app: AppRowItem,
    limits: Map<String, AppLimit>,
    appOverrides: MutableState<Map<String, Boolean>>,
    appPermanentOverrides: MutableState<Map<String, Boolean>>,
    onAppToggle: (AppRowItem, Boolean) -> Unit,
    onAppPermanentToggle: (AppRowItem, Boolean) -> Unit,
    onLimitClick: (AppRowItem) -> Unit,
    boundariesFrozen: Boolean,
    strictBoundaryConfigLocked: Boolean,
    lockedMessage: String,
    selectionMode: Boolean = false,
    selected: Boolean = false,
    onSelectionToggle: (() -> Unit)? = null,
    onLongPress: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val override = appOverrides.value[app.packageName]
    val permanentOverride = appPermanentOverrides.value[app.packageName]
    val effectiveApp = remember(app, override, permanentOverride) {
        app.copy(
            isBlocked = override ?: app.isBlocked,
            isPermanent = permanentOverride ?: app.isPermanent
        )
    }
    InstalledAppRow(
        app = effectiveApp,
        limitMinutes = limits[app.packageName]?.dailyMinutes?.takeIf { it > 0 },
        onToggle = onAppToggle,
        onPermanentToggle = {
            onAppPermanentToggle(effectiveApp, !effectiveApp.isPermanent)
        },
        onLimitClick = onLimitClick,
        modifier = modifier,
        boundariesFrozen = boundariesFrozen,
        strictBoundaryConfigLocked = strictBoundaryConfigLocked,
        lockedMessage = lockedMessage,
        selectionMode = selectionMode,
        selected = selected,
        onSelectionToggle = onSelectionToggle,
        onLongPress = onLongPress
    )
}

/**
 * Website row: same treatment as app rows — toggleable tonal card, [IconBadge] squircle
 * for the domain glyph, single-line ellipsized metadata, a quiet middle cluster (delete
 * for customs, permanent lock) and one strong trailing control (the Switch). A long-press
 * enters merge selection mode; in selection mode taps toggle the checkbox and the other
 * controls are hidden. The switch sits in a plain Box while unfrozen so taps fall through
 * to the row handler exactly once; the Box only becomes clickable while frozen, to
 * surface the refusal message. Inner icon buttons keep their own onClick and consume the
 * tap without toggling.
 */
@Composable
private fun WebsiteRow(
    site: BlockedWebsite,
    onToggle: (String, Boolean) -> Unit,
    onPermanentToggle: () -> Unit,
    onDeleteRequest: (BlockedWebsite) -> Unit,
    modifier: Modifier = Modifier,
    boundariesFrozen: Boolean = false,
    strictBoundaryConfigLocked: Boolean = false,
    lockedMessage: String = "",
    selectionMode: Boolean = false,
    selected: Boolean = false,
    onSelectionToggle: (() -> Unit)? = null,
    onLongPress: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val configuration = LocalConfiguration.current
    val compactActions = configuration.screenWidthDp < 400 || configuration.fontScale >= 1.2f
    val switchEnabled = !((boundariesFrozen || strictBoundaryConfigLocked) && site.isBlocked)
    val rowEnabled = true
    val interactionSource = remember { MutableInteractionSource() }
    Card(
        colors = CardDefaults.cardColors(
            containerColor = when {
                selectionMode && selected -> MaterialTheme.colorScheme.secondaryContainer
                site.isBlocked -> MaterialTheme.colorScheme.surfaceContainerHighest
                else -> MaterialTheme.colorScheme.surfaceContainer
            }
        ),
        shape = RoundedCornerShape(16.dp),
        modifier = modifier
            .fillMaxWidth()
            .combinedClickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                enabled = rowEnabled,
                role = if (selectionMode) Role.Checkbox else Role.Switch,
                onLongClick = onLongPress,
                onClick = {
                    when {
                        selectionMode -> onSelectionToggle?.invoke()
                        switchEnabled -> onToggle(site.domain, !site.isBlocked)
                        else -> Toast.makeText(context, lockedMessage, Toast.LENGTH_SHORT).show()
                    }
                }
            )
    ) {
        Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 64.dp)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconBadge(
                icon = Icons.Rounded.Language,
                size = UiTokens.IconTileSize,
                containerColor = if (site.isBlocked) {
                    MaterialTheme.colorScheme.secondaryContainer
                } else {
                    MaterialTheme.colorScheme.surfaceContainerHighest
                },
                contentColor = if (site.isBlocked) {
                    MaterialTheme.colorScheme.onSecondaryContainer
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                }
            )

            Spacer(Modifier.width(12.dp))

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = site.displayName,
                    style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = if (compactActions) 2 else 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = if (compactActions) site.domain else buildString {
                        if (site.isPermanent) append("Always blocked · ")
                        append(site.domain)
                        append(" · ")
                        append(if (site.isBlocked) "Blocked" else "Allowed")
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = if (compactActions) 2 else 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            if (site.isCustom && !selectionMode && !compactActions) {
                IconButton(onClick = { onDeleteRequest(site) }) {
                    Icon(
                        Icons.Rounded.Delete,
                        contentDescription = "Remove ${site.domain}",
                        // Quiet row affordance; the confirmation dialog carries the
                        // destructive weight. Strict-mode gating is unchanged.
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(20.dp)
                    )
                }
            }

            if (selectionMode) {
                Checkbox(
                    checked = selected,
                    onCheckedChange = { onSelectionToggle?.invoke() },
                    modifier = Modifier.semantics {
                        contentDescription = "Select ${site.displayName}"
                    }
                )
            } else {
                // Plain Box while unfrozen so switch-area taps fall through to the row
                // handler exactly once (a disabled clickable would still swallow them).
                // Only while frozen does the Box become clickable, to surface the refusal.
                Box(
                    modifier = if (switchEnabled) {
                        Modifier
                    } else {
                        Modifier.clickable {
                            Toast.makeText(
                                context,
                                lockedMessage,
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                ) {
                    Switch(
                        checked = site.isBlocked,
                        onCheckedChange = null,
                        enabled = switchEnabled,
                        thumbContent = if (site.isBlocked) {
                            {
                                Icon(
                                    imageVector = Icons.Rounded.Check,
                                    contentDescription = null,
                                    modifier = Modifier.size(SwitchDefaults.IconSize)
                                )
                            }
                        } else null,
                        colors = SwitchDefaults.colors(
                            checkedThumbColor = MaterialTheme.colorScheme.onPrimary,
                            checkedTrackColor = MaterialTheme.colorScheme.primary
                        ),
                        modifier = Modifier.semantics {
                            contentDescription = "${site.displayName} website block toggle"
                        }
                    )
                }
            }
        }
        if (compactActions && !selectionMode) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 66.dp, end = 10.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.End
            ) {
                Text(
                    text = if (site.isBlocked) "Blocked" else "Allowed",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                if (site.isCustom) IconButton(onClick = { onDeleteRequest(site) }) {
                    Icon(Icons.Rounded.Delete, contentDescription = "Remove ${site.domain}")
                }
            }
        }
        }
    }
}

/**
 * Compact always-block lock toggle used by both app and website rows. Deliberately
 * low-emphasis: no container, just an onSurfaceVariant 20dp glyph inside a 48dp touch
 * target (primary tint only when the lock is active). Disabled while boundaries are
 * frozen (Boundaries Lock or Strict Mode).
 */
@Composable
private fun PermanentLockButton(
    isPermanent: Boolean,
    label: String,
    onClick: () -> Unit,
    enabled: Boolean,
    supportsRemoval: Boolean = true
) {
    val contentColor = when {
        !enabled -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.38f)
        isPermanent -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    IconButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier
            .size(48.dp)
            .semantics {
                contentDescription = if (isPermanent && supportsRemoval) {
                    "Stop always blocking $label"
                } else if (isPermanent) {
                    "Always blocked: $label"
                } else {
                    "Always block $label"
                }
            }
    ) {
        Icon(
            imageVector = Icons.Rounded.Lock,
            contentDescription = null,
            tint = contentColor,
            modifier = Modifier.size(20.dp)
        )
    }
}

/**
 * App row: the whole card is a switch ([combinedClickable] with [Role.Switch]) so a tap
 * anywhere toggles blocking and a long-press enters merge selection mode; the trailing
 * [Switch] is the row's one strong control. In selection mode the card taps toggle the
 * merge checkbox instead and the blocking/limit/lock controls are hidden. The switch
 * sits in a plain Box while unfrozen so taps on the track/thumb fall through to the row
 * handler exactly once; the Box only becomes clickable while frozen, to surface the
 * refusal message. Leading [AppIconTileForPackage] is a seamless 40dp squircle (no
 * container/ring); the middle cluster ("+ Limit" text action and the always-block lock)
 * stays quiet and aligned so it never competes with the switch. Inner icon buttons keep
 * their own onClick and consume the tap without toggling. Metadata is a single
 * ellipsized line.
 */
@Composable
private fun InstalledAppRow(
    app: AppRowItem,
    limitMinutes: Int?,
    onToggle: (AppRowItem, Boolean) -> Unit,
    onPermanentToggle: () -> Unit,
    onLimitClick: (AppRowItem) -> Unit,
    modifier: Modifier = Modifier,
    boundariesFrozen: Boolean = false,
    strictBoundaryConfigLocked: Boolean = false,
    lockedMessage: String = "",
    selectionMode: Boolean = false,
    selected: Boolean = false,
    onSelectionToggle: (() -> Unit)? = null,
    onLongPress: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val configuration = LocalConfiguration.current
    val compactActions = configuration.screenWidthDp < 400 || configuration.fontScale >= 1.2f
    // Permanent rows are never flippable: the switch renders on/locked and every tap
    // routes through the toggle handler, which refuses with the permanent-block
    // snackbar. Frozen boundaries keep their toast refusal for other blocked rows.
    val switchEnabled = !((boundariesFrozen || strictBoundaryConfigLocked) && app.isBlocked) && !app.isPermanent
    val rowEnabled = true
    val interactionSource = remember { MutableInteractionSource() }
    Card(
        colors = CardDefaults.cardColors(
            containerColor = when {
                selectionMode && selected -> MaterialTheme.colorScheme.secondaryContainer
                app.isBlocked -> MaterialTheme.colorScheme.surfaceContainerHighest
                else -> MaterialTheme.colorScheme.surfaceContainer
            }
        ),
        shape = RoundedCornerShape(16.dp),
        modifier = modifier
            .fillMaxWidth()
            .combinedClickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                enabled = rowEnabled,
                role = if (selectionMode) Role.Checkbox else Role.Switch,
                onLongClick = onLongPress,
                onClick = {
                    when {
                        selectionMode -> onSelectionToggle?.invoke()
                        // Permanent rows go through the handler too, which refuses the
                        // flip with the permanent-block snackbar instead of allowing it.
                        app.isPermanent || switchEnabled -> onToggle(app, !app.isBlocked)
                        else -> Toast.makeText(context, lockedMessage, Toast.LENGTH_SHORT).show()
                    }
                }
            )
    ) {
        Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 64.dp)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            AppIconTileForPackage(
                packageName = app.packageName,
                name = app.appName,
                size = UiTokens.IconTileSize
            )

            Spacer(Modifier.width(12.dp))

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = app.appName,
                    style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    // Status beats category: an uninstalled row shows "Not installed"
                    // alone so the status word can never be elided mid-word.
                    text = if (!app.isInstalled) {
                        "Not installed"
                    } else buildString {
                        if (app.isPermanent) append("Always blocked · ")
                        append(app.category)
                        if (app.todayMinutes > 0) append(" · ${app.todayMinutes}m today")
                        if (limitMinutes != null) append(" · ${limitMinutes}m limit")
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            if (!selectionMode && !compactActions) {
                LimitTextButton(
                    appName = app.appName,
                    limitMinutes = limitMinutes,
                    usedMinutes = app.todayMinutes,
                    onClick = { onLimitClick(app) }
                )

            }

            if (selectionMode) {
                Checkbox(
                    checked = selected,
                    onCheckedChange = { onSelectionToggle?.invoke() },
                    modifier = Modifier.semantics {
                        contentDescription = "Select ${app.appName}"
                    }
                )
            } else {
                // Plain Box while the switch is flippable so switch-area taps fall
                // through to the row handler exactly once (a disabled clickable would
                // still swallow them). Frozen non-permanent rows get the clickable
                // refusal overlay; permanent rows fall through so the row handler can
                // surface the permanent-block snackbar instead of the frozen toast.
                Box(
                    modifier = if (switchEnabled || app.isPermanent) {
                        Modifier
                    } else {
                        Modifier.clickable {
                            Toast.makeText(
                                context,
                                lockedMessage,
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                ) {
                    Switch(
                        // Permanent is enforced no matter what the legacy isBlocked flag
                        // says (the service ORs both stores), so it always renders on.
                        checked = app.isBlocked || app.isPermanent,
                        onCheckedChange = null,
                        enabled = switchEnabled,
                        thumbContent = if (app.isBlocked || app.isPermanent) {
                            {
                                Icon(
                                    imageVector = Icons.Rounded.Check,
                                    contentDescription = null,
                                    modifier = Modifier.size(SwitchDefaults.IconSize)
                                )
                            }
                        } else null,
                        colors = SwitchDefaults.colors(
                            checkedThumbColor = MaterialTheme.colorScheme.onPrimary,
                            checkedTrackColor = MaterialTheme.colorScheme.primary
                        ),
                        modifier = Modifier.semantics {
                            contentDescription = buildString {
                                append(app.appName)
                                append(if (app.isPermanent) " permanently blocked" else " block toggle")
                                if (!app.isInstalled) append(", app not installed")
                            }
                        }
                    )
                }
            }
        }
        if (!selectionMode && compactActions) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 58.dp, end = 10.dp),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                LimitTextButton(
                    appName = app.appName,
                    limitMinutes = limitMinutes,
                    usedMinutes = app.todayMinutes,
                    onClick = { onLimitClick(app) }
                )
            }
        }
        }
    }
}

/**
 * Quiet daily-limit action in the row's middle cluster: a borderless text button
 * (onSurfaceVariant, 14sp) that reads "+ Limit" when unset, "30m" when set, and turns
 * error-tinted once the limit is reached. 48dp touch target, aligned with the lock
 * toggle next to it.
 */
@Composable
private fun LimitTextButton(
    appName: String,
    limitMinutes: Int?,
    usedMinutes: Long,
    onClick: () -> Unit
) {
    val overLimit = limitMinutes != null && usedMinutes >= limitMinutes
    TextButton(
        onClick = onClick,
        colors = ButtonDefaults.textButtonColors(
            contentColor = if (overLimit) {
                MaterialTheme.colorScheme.error
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            }
        ),
        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
        modifier = Modifier
            .heightIn(min = 48.dp)
            .semantics {
                contentDescription = when {
                    limitMinutes == null -> "Set a daily limit for $appName"
                    overLimit -> "$appName daily limit ${limitMinutes}m, limit reached"
                    else -> "$appName daily limit ${limitMinutes}m"
                }
            }
    ) {
        Text(
            text = if (limitMinutes == null) "+ Limit" else "${limitMinutes}m",
            style = MaterialTheme.typography.labelLarge,
            maxLines = 1
        )
    }
}

/**
 * Preset action chip: AssistChip with an explicitly null border and tonal colors so it
 * never picks up the default outlined FilterChip/SuggestionChip border.
 */
@Composable
private fun TonalActionChip(
    label: String,
    icon: ImageVector,
    containerColor: Color,
    contentColor: Color,
    onClick: () -> Unit,
    enabled: Boolean = true,
    modifier: Modifier = Modifier
) {
    AssistChip(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier,
        label = {
            Text(
                text = label,
                style = MaterialTheme.typography.labelLarge,
                maxLines = 1
            )
        },
        leadingIcon = {
            Icon(
                imageVector = icon,
                contentDescription = null,
                modifier = Modifier.size(16.dp)
            )
        },
        colors = AssistChipDefaults.assistChipColors(
            containerColor = containerColor,
            labelColor = contentColor,
            leadingIconContentColor = contentColor
        ),
        border = null,
        shape = RoundedCornerShape(50)
    )
}

/** Filled tonal choice chip used by the limit dialog presets (replaces bordered FilterChip). */
@Composable
private fun TonalChoiceChip(
    selected: Boolean,
    label: String,
    onClick: () -> Unit
) {
    AssistChip(
        onClick = onClick,
        label = { Text(label) },
        colors = if (selected) {
            AssistChipDefaults.assistChipColors(
                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                labelColor = MaterialTheme.colorScheme.onSecondaryContainer
            )
        } else {
            AssistChipDefaults.assistChipColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                labelColor = MaterialTheme.colorScheme.onSurfaceVariant
            )
        },
        border = null,
        shape = RoundedCornerShape(50)
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AppLimitDialog(
    app: AppRowItem,
    existingLimit: AppLimit?,
    onDismiss: () -> Unit,
    onSave: (Int) -> Unit,
    onRemove: () -> Unit
) {
    var input by remember(app.packageName) {
        mutableStateOf(existingLimit?.dailyMinutes?.takeIf { it > 0 }?.toString() ?: "")
    }
    val parsed = input.trim().toIntOrNull()
    val isValid = parsed != null && parsed in 1..1440

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                "Daily limit — ${app.appName}",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    buildString {
                        append(
                            if (app.isInstalled) {
                                "FocusLock blocks ${app.appName} after this much use each day."
                            } else {
                                "${app.appName} isn't installed right now — the limit applies when you reinstall it."
                            }
                        )
                        append(" Used today: ${app.todayMinutes}m.")
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    listOf(15, 30, 60, 120).forEach { preset ->
                        TonalChoiceChip(
                            selected = parsed == preset,
                            label = "${preset}m",
                            onClick = { input = preset.toString() }
                        )
                    }
                }
                OutlinedTextField(
                    value = input,
                    onValueChange = { new -> input = new.filter(Char::isDigit).take(4) },
                    label = { Text("Daily minutes") },
                    singleLine = true,
                    isError = input.isNotBlank() && !isValid,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    supportingText = {
                        if (input.isNotBlank() && !isValid) {
                            Text(
                                "Enter a number from 1 to 1440",
                                style = MaterialTheme.typography.bodyMedium
                            )
                        }
                    },
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                )
                Text(
                    "Once the limit is reached the app is blocked for the rest of the day.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        },
        confirmButton = {
            Button(
                onClick = { parsed?.let(onSave) },
                enabled = isValid,
                shape = MaterialTheme.shapes.medium
            ) {
                Text(if (existingLimit != null) "Update limit" else "Set limit")
            }
        },
        dismissButton = {
            Row {
                if (existingLimit != null) {
                    TextButton(onClick = onRemove) {
                        Text("Remove", color = MaterialTheme.colorScheme.error)
                    }
                }
                TextButton(onClick = onDismiss) { Text("Cancel") }
            }
        },
        shape = MaterialTheme.shapes.large
    )
}

/**
 * Selection-mode action bar shown while merging: "N selected" + Cancel + Merge. Merge
 * stays disabled below two selected targets (the repository/server minimum for a group),
 * and a selection can span both apps and websites.
 */
@Composable
private fun SelectionActionBar(
    count: Int,
    onCancel: () -> Unit,
    onMerge: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        color = MaterialTheme.colorScheme.secondaryContainer,
        shape = RoundedCornerShape(16.dp),
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "$count selected",
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSecondaryContainer,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = onCancel) { Text("Cancel") }
            Button(
                onClick = onMerge,
                enabled = count >= 2,
                shape = RoundedCornerShape(50),
                contentPadding = PaddingValues(horizontal = 16.dp),
            ) {
                Text("Merge")
            }
        }
    }
}

/**
 * Merged-groups section shared by both picker tabs: header with a "New" action plus one
 * row per group (name, member count, member chips, today's combined cross-device time
 * and the combined `used / limit` line). The list is height-capped and scrolls
 * internally so it can never squeeze the tab body away.
 */
@Composable
private fun MergedGroupsSection(
    groups: List<TargetGroup>,
    usageByGroup: Map<String, Long>,
    localAppMinutes: Map<String, Long>,
    blockStateForGroup: (TargetGroup) -> GroupBlockState,
    onBlockToggle: (TargetGroup, Boolean) -> Unit,
    onLimitToggle: (TargetGroup, Boolean) -> Unit,
    onNew: () -> Unit,
    onEdit: (TargetGroup) -> Unit,
    onDelete: (TargetGroup) -> Unit,
    modifier: Modifier = Modifier,
) {
    var expanded by rememberSaveable { mutableStateOf(true) }
    Column(modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconBadge(
                icon = Icons.Rounded.Group,
                contentDescription = null,
                size = 32.dp,
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = "Merged limits",
                style = MaterialTheme.typography.titleSmall.copy(
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 0.1.sp,
                ),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            if (groups.isNotEmpty()) TextButton(
                onClick = { expanded = !expanded },
                modifier = Modifier.heightIn(min = 48.dp),
            ) { Text(if (expanded) "Hide ${groups.size}" else "Show ${groups.size}") }
            Spacer(Modifier.width(8.dp))
            TextButton(
                onClick = onNew,
                contentPadding = PaddingValues(horizontal = 10.dp),
                modifier = Modifier.heightIn(min = 44.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Add,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                )
                Spacer(Modifier.width(4.dp))
                Text("Create", style = MaterialTheme.typography.labelLarge)
            }
        }
        if (groups.isEmpty()) {
            Text(
                text = "Combine apps and websites under one daily limit.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 40.dp, bottom = 4.dp),
            )
        }
        if (expanded && groups.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 280.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                groups.forEach { group ->
                    // Synced totals can be absent while offline. Use the local UsageStats
                    // total as a floor; summing both would count this device twice.
                    val localSeconds = group.members
                        .filter { it.targetKind == "app" }
                        .sumOf { member ->
                            (localAppMinutes[member.targetKey]
                                ?: localAppMinutes.entries.firstOrNull {
                                    it.key.equals(member.targetKey, ignoreCase = true)
                                }?.value ?: 0L) * 60L
                        }
                    MergedGroupRow(
                        group = group,
                        usageSeconds = maxOf(usageByGroup[group.groupId] ?: 0L, localSeconds),
                        blockState = blockStateForGroup(group),
                        onBlockToggle = { next -> onBlockToggle(group, next) },
                        onLimitToggle = { next -> onLimitToggle(group, next) },
                        onEdit = { onEdit(group) },
                        onDelete = { onDelete(group) },
                    )
                }
            }
        }
    }
}

/** Aggregate block state of a merged group's non-permanent, locally resolvable members. */
internal enum class GroupBlockState {
    ALL_BLOCKED,
    NONE_BLOCKED,
    MIXED,
}

/**
 * Block state of [members] against the stored [blockedApps]/[blockedWebsites] rows.
 * Permanent members are excluded (stored `isPermanent` rows and the effective
 * permanent sets), as are members with no local row to resolve against (e.g.
 * remote-only targets); when nothing resolvable remains the result is
 * [GroupBlockState.NONE_BLOCKED]. Member keys match case-insensitively, and
 * website keys drop a leading `www.` via [normalizedMemberKey], mirroring
 * `TargetGroupsRepository` normalization.
 */
internal fun mergedGroupBlockState(
    members: List<TargetGroupMember>,
    blockedApps: List<BlockedApp>,
    blockedWebsites: List<BlockedWebsite>,
    permanentPackages: Set<String> = emptySet(),
    permanentDomains: Set<String> = emptySet(),
): GroupBlockState {
    var resolvable = 0
    var blocked = 0
    for (member in members) {
        val key = normalizedMemberKey(member.targetKind, member.targetKey) ?: continue
        when (member.targetKind.trim().lowercase()) {
            "app" -> {
                if (isPermanentPackage(key, permanentPackages)) continue
                val row = blockedApps.firstOrNull { stored ->
                    stored.packageName.trim().lowercase() == key
                } ?: continue
                if (row.isPermanent) continue
                resolvable++
                if (row.isBlocked) blocked++
            }
            "website" -> {
                if (isPermanentDomain(key, permanentDomains)) continue
                val row = blockedWebsites.firstOrNull { stored ->
                    normalizedMemberKey("website", stored.domain) == key
                } ?: continue
                if (row.isPermanent) continue
                resolvable++
                if (row.isBlocked) blocked++
            }
            else -> continue
        }
    }
    return when {
        resolvable == 0 -> GroupBlockState.NONE_BLOCKED
        blocked == 0 -> GroupBlockState.NONE_BLOCKED
        blocked == resolvable -> GroupBlockState.ALL_BLOCKED
        else -> GroupBlockState.MIXED
    }
}

/** One merged group: combined today total, member chips and the combined limit line. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MergedGroupRow(
    group: TargetGroup,
    usageSeconds: Long,
    blockState: GroupBlockState,
    onBlockToggle: (Boolean) -> Unit,
    onLimitToggle: (Boolean) -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val limitMinutes = group.dailyLimitMinutes?.takeIf { it > 0 }
    val limitActive = group.limitEnabled && limitMinutes != null
    val overLimit = limitActive && usageSeconds >= limitMinutes * 60L
    Card(
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
        ),
        shape = RoundedCornerShape(16.dp),
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                IconBadge(
                    icon = Icons.Rounded.Group,
                    contentDescription = null,
                    size = UiTokens.IconTileSize,
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = group.name,
                        style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = if (group.members.size == 1) "1 member" else "${group.members.size} members",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = if (usageSeconds > 0L) formatUsageSeconds(usageSeconds) else "—",
                        style = MaterialTheme.typography.titleSmall.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontFeatureSettings = "tnum",
                        ),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                    )
                    if (limitActive) {
                        Text(
                            text = "${formatUsageSeconds(usageSeconds)} / ${limitMinutes}m today",
                            style = MaterialTheme.typography.labelSmall,
                            color = if (overLimit) {
                                MaterialTheme.colorScheme.error
                            } else {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            },
                            maxLines = 1,
                        )
                    }
                }
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                group.members.take(4).forEach { member ->
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceContainerHighest,
                        shape = RoundedCornerShape(50),
                    ) {
                        Text(
                            text = member.targetLabel.take(22),
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (group.members.size > 4) {
                    Text(
                        text = "+${group.members.size - 4} more",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 2.dp),
                    )
                }
            }
            // Shared flips: Block all drives every non-permanent member (checked only
            // when all resolvables are blocked; Mixed renders unchecked + label),
            // Limit parks/unparks the combined limit without touching its minutes.
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = "Block all",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                    )
                    if (blockState == GroupBlockState.MIXED) {
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "Mixed",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Switch(
                        checked = blockState == GroupBlockState.ALL_BLOCKED,
                        onCheckedChange = onBlockToggle,
                        modifier = Modifier.semantics {
                            contentDescription = "Block all in ${group.name}"
                        },
                    )
                }
                if (limitMinutes != null) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = "Limit",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                        )
                        Spacer(Modifier.width(8.dp))
                        Switch(
                            checked = limitActive,
                            onCheckedChange = onLimitToggle,
                            modifier = Modifier.semantics {
                                contentDescription = "Limit for ${group.name}"
                            },
                        )
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onEdit) {
                    Icon(
                        imageVector = Icons.Rounded.Edit,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text("Edit")
                }
                TextButton(
                    onClick = onDelete,
                    colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Delete,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text("Delete")
                }
            }
        }
    }
}

/** Quiet label separating the app and website halves of the member picker. */
@Composable
private fun GroupMemberSectionLabel(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(start = 4.dp, top = 6.dp, bottom = 2.dp),
    )
}

/**
 * One member-picker row. Rows whose target already belongs to another group are shown
 * disabled with an explanatory note instead of being silently dropped on save.
 */
@Composable
private fun GroupMemberChoiceRow(
    choice: GroupMemberChoice,
    selected: Boolean,
    claimedByName: String?,
    onToggle: () -> Unit,
) {
    val enabled = claimedByName == null
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .toggleable(
                value = selected,
                enabled = enabled,
                role = Role.Checkbox,
                onValueChange = { onToggle() },
            )
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(
            checked = selected,
            onCheckedChange = null,
            enabled = enabled,
        )
        Spacer(Modifier.width(8.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = choice.label,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = if (enabled) choice.key else "Already in \"$claimedByName\"",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            // Provenance from the all-device catalog; local-only candidates show nothing.
            if (choice.deviceLabels.isNotEmpty()) {
                Text(
                    text = choice.deviceLabels.joinToString(", "),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Icon(
            imageVector = if (choice.kind == "website") Icons.Rounded.Language else Icons.Rounded.Apps,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(16.dp),
        )
    }
}

/**
 * Create/edit dialog for a merged group: name, combined daily limit (presets + custom +
 * Off) and a searchable member picker spanning installed apps and websites. Confirming
 * requires a name and at least two members, because a "group" with fewer is not a merge
 * (the repository and server both drop it).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GroupEditorDialog(
    request: GroupEditorRequest,
    appChoices: List<GroupMemberChoice>,
    websiteChoices: List<GroupMemberChoice>,
    permanentPackages: Set<String>,
    permanentDomains: Set<String>,
    claimedBy: Map<String, String>,
    onDismiss: () -> Unit,
    onSave: (name: String, limitMinutes: Int?, limitEnabled: Boolean, members: List<GroupMemberChoice>) -> Unit,
) {
    var name by remember(request) { mutableStateOf(request.initialName) }
    var limitInput by remember(request) {
        mutableStateOf(request.initialLimitMinutes?.takeIf { it > 0 }?.toString() ?: "")
    }
    var limitEnabled by remember(request) {
        mutableStateOf(request.initialLimitEnabled && request.initialLimitMinutes != null)
    }
    var memberQuery by remember(request) { mutableStateOf("") }
    val selected = remember(request) {
        mutableStateOf<Map<String, GroupMemberChoice>>(
            LinkedHashMap<String, GroupMemberChoice>().apply {
                request.initialMembers.forEach { choice ->
                    val permanent = if (choice.kind == "app") {
                        isPermanentPackage(choice.key, permanentPackages)
                    } else {
                        isPermanentDomain(choice.key, permanentDomains)
                    }
                    if (!permanent && claimedBy[choice.selectionKey] == null) put(choice.selectionKey, choice)
                }
            }
        )
    }
    LaunchedEffect(permanentPackages, permanentDomains) {
        selected.value = selected.value.filterValues { choice ->
            if (choice.kind == "app") !isPermanentPackage(choice.key, permanentPackages)
            else !isPermanentDomain(choice.key, permanentDomains)
        }
    }

    val parsedLimit = limitInput.trim().toIntOrNull()?.takeIf { it in 1..1440 }
    val limitTextInvalid = limitInput.isNotBlank() && parsedLimit == null
    val activeSelectedCount = selected.value.values.count { choice ->
        if (choice.kind == "app") !isPermanentPackage(choice.key, permanentPackages)
        else !isPermanentDomain(choice.key, permanentDomains)
    }
    val canSave = name.isNotBlank() && activeSelectedCount >= 2 && (!limitEnabled || parsedLimit != null)

    val trimmedQuery = memberQuery.trim()
    val filteredApps = remember(appChoices, trimmedQuery) {
        if (trimmedQuery.isEmpty()) appChoices
        else appChoices.filter { it.matches(trimmedQuery) }
    }
    val filteredWebsites = remember(websiteChoices, trimmedQuery) {
        if (trimmedQuery.isEmpty()) websiteChoices
        else websiteChoices.filter { it.matches(trimmedQuery) }
    }
    /** Add-only path shared by the candidate rows and the manual raw-key entry. */
    val addMember: (GroupMemberChoice) -> Unit = { choice ->
        selected.value = selected.value + (choice.selectionKey to choice)
    }
    val onToggleMember: (GroupMemberChoice) -> Unit = { choice ->
        if (choice.selectionKey in selected.value) {
            selected.value = selected.value - choice.selectionKey
        } else {
            addMember(choice)
        }
    }
    // Manual raw-key entry state: for a target whose exact key is not in the list
    // (typically an app/domain only ever seen on another device).
    var manualKind by remember(request) { mutableStateOf("app") }
    var manualKeyInput by remember(request) { mutableStateOf("") }
    var manualError by remember(request) { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = if (request.groupId == null) "Merge into a group" else "Edit merged group",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
            )
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 440.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(80) },
                    label = { Text("Group name") },
                    placeholder = { Text("e.g. YouTube") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )

                Text(
                    text = "Combined daily limit · Off tracks usage without blocking",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    listOf(15, 30, 60, 120).forEach { preset ->
                        TonalChoiceChip(
                            selected = limitEnabled && parsedLimit == preset,
                            label = "${preset}m",
                            onClick = {
                                limitEnabled = true
                                limitInput = preset.toString()
                            },
                        )
                    }
                    TonalChoiceChip(
                        selected = !limitEnabled,
                        label = "Off",
                        onClick = { limitEnabled = false },
                    )
                }
                OutlinedTextField(
                    value = limitInput,
                    onValueChange = { new ->
                        limitInput = new.filter(Char::isDigit).take(4)
                        if (limitInput.isNotBlank()) limitEnabled = true
                    },
                    label = { Text("Custom minutes") },
                    singleLine = true,
                    isError = limitTextInvalid,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    supportingText = {
                        if (limitTextInvalid) {
                            Text("Enter a number from 1 to 1440")
                        }
                    },
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )

                HorizontalDivider(
                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                )

                Text(
                    text = "Members ($activeSelectedCount)",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (selected.value.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        selected.value.values.forEach { choice ->
                            InputChip(
                                selected = true,
                                onClick = { selected.value = selected.value - choice.selectionKey },
                                label = {
                                    Text(
                                        text = choice.label.take(24),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                },
                                trailingIcon = {
                                    Icon(
                                        imageVector = Icons.Rounded.Close,
                                        contentDescription = "Remove ${choice.label}",
                                        modifier = Modifier.size(16.dp),
                                    )
                                },
                            )
                        }
                    }
                }
                OutlinedTextField(
                    value = memberQuery,
                    onValueChange = { memberQuery = it },
                    placeholder = { Text("Search apps & websites") },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                // Manual raw-key entry: a target whose exact key is not in the list above
                // (typically something only ever seen on another device). Websites are
                // normalized like the repository/server: lowercase, no leading "www.".
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = manualKind == "app",
                            onClick = {
                                manualKind = "app"
                                manualError = null
                            },
                            label = { Text("App") },
                        )
                        FilterChip(
                            selected = manualKind == "website",
                            onClick = {
                                manualKind = "website"
                                manualError = null
                            },
                            label = { Text("Website") },
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = manualKeyInput,
                            onValueChange = {
                                manualKeyInput = it
                                manualError = null
                            },
                            placeholder = {
                                Text(if (manualKind == "website") "e.g. youtube.com" else "e.g. chrome.exe")
                            },
                            singleLine = true,
                            isError = manualError != null,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        )
                        Button(
                            onClick = {
                                val normalized = normalizedMemberKey(manualKind, manualKeyInput)
                                when {
                                    normalized == null -> manualError = "Enter a key first"
                                    "$manualKind:$normalized" in selected.value -> manualError = "Already added"
                                    "$manualKind:$normalized" in claimedBy ->
                                        manualError = "Already in ${claimedBy["$manualKind:$normalized"]}"
                                    else -> {
                                        addMember(
                                            GroupMemberChoice(
                                                kind = manualKind,
                                                key = normalized,
                                                label = manualKeyInput.trim().ifEmpty { normalized },
                                            )
                                        )
                                        manualKeyInput = ""
                                        manualError = null
                                    }
                                }
                            },
                            enabled = manualKeyInput.isNotBlank(),
                            shape = MaterialTheme.shapes.medium,
                        ) {
                            Text("Add")
                        }
                    }
                    val manualErrorText = manualError
                    if (manualErrorText != null) {
                        Text(
                            text = manualErrorText,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    Text(
                        text = "Use this for a target whose exact key isn't listed — e.g. an app " +
                            "that runs on another device. It counts whenever any device's tracked " +
                            "key matches after normalization (lowercase; websites ignore a leading \u201Cwww.\u201D).",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 96.dp, max = 220.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (filteredApps.isNotEmpty()) {
                        item(key = "member-apps-label") { GroupMemberSectionLabel("Apps") }
                        items(filteredApps, key = { "member-app-${it.selectionKey}" }) { choice ->
                            GroupMemberChoiceRow(
                                choice = choice,
                                selected = choice.selectionKey in selected.value,
                                claimedByName = claimedBy[choice.selectionKey],
                                onToggle = { onToggleMember(choice) },
                            )
                        }
                    }
                    if (filteredWebsites.isNotEmpty()) {
                        item(key = "member-websites-label") { GroupMemberSectionLabel("Websites") }
                        items(filteredWebsites, key = { "member-site-${it.selectionKey}" }) { choice ->
                            GroupMemberChoiceRow(
                                choice = choice,
                                selected = choice.selectionKey in selected.value,
                                claimedByName = claimedBy[choice.selectionKey],
                                onToggle = { onToggleMember(choice) },
                            )
                        }
                    }
                    if (filteredApps.isEmpty() && filteredWebsites.isEmpty()) {
                        item(key = "member-none") {
                            Text(
                                text = "No matches",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(start = 4.dp, top = 8.dp),
                            )
                        }
                    }
                }
                if (activeSelectedCount < 2) {
                    Text(
                        text = "Pick at least 2 members to merge — you can mix apps and websites.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                if (limitEnabled && parsedLimit == null && !limitTextInvalid) {
                    Text(
                        text = "Choose a daily limit or turn it off.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                Text(
                    text = "The limit applies to the combined total of every member, across devices.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    onSave(
                        name.trim(),
                        parsedLimit,
                        limitEnabled && parsedLimit != null,
                        selected.value.values.filter { choice ->
                            if (choice.kind == "app") !isPermanentPackage(choice.key, permanentPackages)
                            else !isPermanentDomain(choice.key, permanentDomains)
                        },
                    )
                },
                enabled = canSave,
                shape = MaterialTheme.shapes.medium,
            ) {
                Text(if (request.groupId == null) "Create" else "Save")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
        shape = MaterialTheme.shapes.large,
    )
}
