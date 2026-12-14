package com.focuslock.app.sync

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.focuslock.app.data.model.TickTickConnection
import com.focuslock.app.location.HomePlace
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

@Serializable
data class RemoteApp(val packageName: String, val appName: String, val isBlocked: Boolean, val category: String, val specificShortsOnly: Boolean = false, val updatedAt: Long = 0L)
@Serializable
data class RemoteSite(val domain: String, val displayName: String, val isBlocked: Boolean, val category: String, val isCustom: Boolean = false, val updatedAt: Long = 0L)
data class RemotePermanentBlock(val targetKind: String, val targetKey: String, val targetLabel: String? = null)
@Serializable
data class RemoteRecord(val recordId: String, val title: String, val durationMinutes: Int, val timestamp: Long, val source: String, val earnedMinutesCredited: Int, val projectName: String? = null)

data class UsageBucket(
    val date: String,
    val targetKind: String,
    val targetKey: String,
    val targetLabel: String,
    val category: String? = null,
    val trackedSeconds: Long,
    val blockedSeconds: Long? = null,
    val launchCount: Int? = null,
    val updatedAt: Long,
)

/** Device presence fields optionally attached to a usage upload mutation. */
data class DeviceHeartbeat(
    val name: String,
    val appVersion: String,
    val trackingStatus: String,
    val statusDetail: String?,
    val lastSeen: Long,
)

data class UsageUploadResult(
    val success: Boolean,
    val expired: Int = 0,
    val oldestAcceptedDate: String? = null,
)

/** Per-device slice of `usage:getUsageSummary` (seconds are already aggregated server-side). */
data class UsageDeviceSummary(
    val deviceId: String,
    val deviceName: String,
    val trackedSeconds: Long,
    val blockedSeconds: Long,
)

/** One target row from `usage:getUsageSummary` (`targets[]`). */
data class UsageTarget(
    val targetKind: String,
    val targetKey: String,
    val targetLabel: String,
    val trackedSeconds: Long,
    val blockedSeconds: Long,
    val deviceIds: List<String>,
)

/** One target's tracked seconds on one device, used to add only the local unsynced delta. */
data class UsageDeviceTarget(
    val deviceId: String,
    val targetKind: String,
    val targetKey: String,
    val trackedSeconds: Long,
)

/** One day bucket from `usage:getUsageSummary` (`days[]`). */
data class UsageDay(
    val date: String,
    val trackedSeconds: Long,
    val blockedSeconds: Long,
)

/**
 * Merge-aware target row from `usage:getUsageSummary` (`groupedTargets[]`): merged
 * buckets appear as `targetKind = "group"` with [groupId]/[memberKeys] set, every
 * target outside a group keeps its real kind and a single-member key list.
 */
data class GroupedTarget(
    val targetKind: String,
    val targetKey: String,
    val targetLabel: String,
    val trackedSeconds: Long,
    val blockedSeconds: Long,
    val deviceIds: List<String>,
    val memberKeys: List<String>,
    val memberCount: Int,
    val groupId: String? = null,
    val dailyLimitMinutes: Int? = null,
    val limitEnabled: Boolean? = null,
    val category: String? = null,
)

/** One device that contributed usage for a [KnownTarget] (`usage:listKnownTargets`). */
data class KnownTargetDevice(
    val deviceId: String,
    val name: String,
    val platform: String,
)

/**
 * One all-time, all-device target from `usage:listKnownTargets`: every key the account
 * has ever been observed using, regardless of date range or which device produced it.
 * This is the enumeration the merge picker needs — a Windows app, an Android package
 * and an extension-only domain are all just candidate members. [groupId]/[groupName]
 * are set when the target already belongs to a bucket; [devices] is the provenance.
 */
data class KnownTarget(
    val targetKind: String,
    val targetKey: String,
    val targetLabel: String,
    val trackedSeconds: Long,
    val lastDate: String? = null,
    val devices: List<KnownTargetDevice> = emptyList(),
    val groupId: String? = null,
    val groupName: String? = null,
)

/** One member of a merged group (`groups:listGroups` / summary `groups[]`). */
data class TargetGroupMember(
    val targetKind: String,
    val targetKey: String,
    val targetLabel: String,
    val trackedSeconds: Long = 0L,
    val deviceIds: List<String> = emptyList(),
)

/** A merged group from `groups:listGroups` / the summary's `groups[]`. */
data class TargetGroup(
    val groupId: String,
    val name: String,
    val category: String? = null,
    val members: List<TargetGroupMember>,
    val trackedSeconds: Long = 0L,
    val blockedSeconds: Long = 0L,
    val deviceIds: List<String> = emptyList(),
    val dailyLimitMinutes: Int? = null,
    val limitEnabled: Boolean? = null,
    val updatedAt: Long = 0L,
)

/**
 * One pull of `groups:groupsState`: the group list plus the collection's authoritative
 * LWW clock. [updatedAt] is present even when [groups] is empty, which is what makes an
 * intentional "deleted on every device" distinguishable from "never synced".
 */
data class GroupsState(val groups: List<TargetGroup>, val updatedAt: Long)

/**
 * Outcome of [ConvexSyncClient.saveGroups]. `applied == false` means the server did not
 * accept the write — either it rejected a stale version or the request failed — so the
 * caller must not re-stamp its local clock and should re-read `groups:groupsState`.
 * [updatedAt] is the server's collection version when it returned one.
 */
data class SaveGroupsResult(val applied: Boolean, val updatedAt: Long = 0L)

/** Account-wide saved place; home-only consent remains local to each device. */
data class RemoteHomeLocation(val revision: Long, val place: HomePlace?, val updatedAt: Long)

data class RemovalReminderRemoteState(
    val revision: Long,
    val enabled: Boolean,
    val enabledUpdatedAt: Long,
    val mediaUpdatedAt: Long,
    val mediaSha256: String?,
    val mediaMimeType: String?,
    val mediaName: String?,
    val mediaBytes: Long,
)

/** Cross-device usage totals for the requested date window (see [ConvexSyncClient.getUsageSummary]). */
data class UsageSummary(
    val totalTrackedSeconds: Long,
    val devices: List<UsageDeviceSummary>,
    val targets: List<UsageTarget> = emptyList(),
    val days: List<UsageDay> = emptyList(),
    val groupedTargets: List<GroupedTarget> = emptyList(),
    val groups: List<TargetGroup> = emptyList(),
    /** Optional on older deployments. */
    val deviceTargets: List<UsageDeviceTarget>? = null,
)

/** A registered installation from `devices:listDevices`. */
data class DeviceInfo(
    val deviceId: String,
    val name: String,
    val platform: String,
    val appVersion: String,
    val trackingStatus: String,
    val statusDetail: String?,
    val lastSeen: Long,
)

/**
 * Minimal Convex HTTP client (no codegen). Uses the deployment URL from
 * BuildConfig CONVEX_URL, e.g. https://happy-otter-123.convex.cloud
 * Endpoints: POST /api/query and /api/mutation with {"path","args"}.
 */
class ConvexSyncClient(
    private val convexUrl: String,
    private val tokenProvider: suspend () -> String?,
    http: OkHttpClient? = null,
) : RemovalReminderSyncTransport {
    private val client = http ?: sharedHttpClient
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    val json = Json { ignoreUnknownKeys = true }
    @Volatile private var snapshotSupportsClockFilters = true

    private fun removalState(raw: JSONObject): RemovalReminderRemoteState {
        val media = raw.optJSONObject("media")
        return RemovalReminderRemoteState(
            revision = raw.getLong("revision"), enabled = raw.optBoolean("enabled", false),
            enabledUpdatedAt = raw.optLong("enabledUpdatedAt", 0L), mediaUpdatedAt = raw.optLong("mediaUpdatedAt", 0L),
            mediaSha256 = media?.optString("sha256")?.takeIf { it.isNotBlank() && it != "null" },
            mediaMimeType = media?.optString("mimeType")?.takeIf { it.isNotBlank() && it != "null" },
            mediaName = media?.optString("name")?.takeIf { it.isNotBlank() && it != "null" },
            mediaBytes = media?.optLong("bytes", 0L) ?: 0L,
        )
    }

    override suspend fun getRemovalReminderState(): RemovalReminderRemoteState = withContext(Dispatchers.IO) {
        val raw = post("/api/query", "removalReminder:getState", JSONObject())
            ?: throw IllegalStateException("Could not load reminder settings")
        removalState(raw)
    }

    override suspend fun saveRemovalReminderEnabled(expectedRevision: Long, enabled: Boolean, updatedAt: Long): Pair<Boolean, RemovalReminderRemoteState> =
        removalMutation("removalReminder:saveEnabled", JSONObject().put("expectedRevision", expectedRevision)
            .put("enabled", enabled).put("updatedAt", updatedAt))

    override suspend fun clearRemovalReminderMedia(expectedRevision: Long, updatedAt: Long): Pair<Boolean, RemovalReminderRemoteState> =
        removalMutation("removalReminder:clearMedia", JSONObject().put("expectedRevision", expectedRevision)
            .put("updatedAt", updatedAt))

    override suspend fun touchRemovalReminderMedia(expectedRevision: Long, sha256: String, updatedAt: Long): Pair<Boolean, RemovalReminderRemoteState> =
        removalMutation("removalReminder:touchMedia", JSONObject().put("expectedRevision", expectedRevision)
            .put("sha256", sha256).put("updatedAt", updatedAt))

    private suspend fun removalMutation(function: String, args: JSONObject): Pair<Boolean, RemovalReminderRemoteState> {
        val raw = post("/api/mutation", function, args) ?: throw IllegalStateException("Could not save reminder settings")
        val state = raw.optJSONObject("state") ?: throw IllegalStateException("Reminder service returned invalid state")
        return raw.optBoolean("applied", false) to removalState(state)
    }

    override suspend fun uploadRemovalReminderMedia(file: java.io.File, sha256: String, mimeType: String, name: String,
        expectedRevision: Long, updatedAt: Long): Pair<Boolean, RemovalReminderRemoteState> = withContext(Dispatchers.IO) {
        require(file.isFile && file.length() <= 12L * 1024L * 1024L) { "Reminder media must be 12 MB or smaller after optimization" }
        val token = tokenProvider() ?: throw IllegalStateException("Sign in to sync reminder media")
        val siteUrl = convexUrl.trimEnd('/').replace(Regex("\\.convex\\.cloud$"), ".convex.site")
        val body = file.asRequestBody(mimeType.toMediaType())
        val request = Request.Builder().url("$siteUrl/removal-reminder/media")
            .header("Authorization", "Bearer $token")
            .header("X-Media-Sha256", sha256)
            .header("X-Media-Name", java.net.URLEncoder.encode(name, "UTF-8").replace("+", "%20"))
            .header("X-Expected-Revision", expectedRevision.toString())
            .header("X-Updated-At", updatedAt.toString())
            .post(body).build()
        client.newCall(request).execute().use { response ->
            if (response.code == 409) return@withContext false to removalState(getRemovalReminderStateRaw())
            if (!response.isSuccessful) throw IllegalStateException("Reminder media upload failed (HTTP ${response.code})")
            val text = response.body?.string() ?: throw IllegalStateException("Empty reminder media response")
            val root = JSONObject(text)
            (root.optBoolean("applied", false) to removalState(root.getJSONObject("state")))
        }
    }

    override suspend fun downloadRemovalReminderMedia(sha256: String): ByteArray = withContext(Dispatchers.IO) {
        val token = tokenProvider() ?: throw IllegalStateException("Sign in to sync reminder media")
        val siteUrl = convexUrl.trimEnd('/').replace(Regex("\\.convex\\.cloud$"), ".convex.site")
        val request = Request.Builder().url("$siteUrl/removal-reminder/media?sha256=$sha256")
            .header("Authorization", "Bearer $token").get().build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IllegalStateException("Reminder media download failed (HTTP ${response.code})")
            val body = response.body ?: throw IllegalStateException("Empty reminder media response")
            if (body.contentLength() > 12L * 1024L * 1024L) throw IllegalStateException("Reminder media exceeds the transfer limit")
            val output = java.io.ByteArrayOutputStream(minOf(body.contentLength().coerceAtLeast(0L), 64L * 1024L).toInt())
            body.byteStream().use { input ->
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                var total = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > 12L * 1024L * 1024L) throw IllegalStateException("Reminder media exceeds the transfer limit")
                    output.write(buffer, 0, read)
                }
            }
            output.toByteArray()
        }
    }

    private suspend fun getRemovalReminderStateRaw(): JSONObject = post("/api/query", "removalReminder:getState", JSONObject())
        ?: throw IllegalStateException("Could not reload reminder settings after a conflict")

    private data class PostOutcome(val value: JSONObject?, val argumentValidationError: Boolean = false)

    private suspend fun post(path: String, function: String, args: JSONObject): JSONObject? =
        postWithOutcome(path, function, args).value

    private suspend fun postWithOutcome(path: String, function: String, args: JSONObject): PostOutcome = withContext(Dispatchers.IO) {
        val token = tokenProvider() ?: return@withContext PostOutcome(null)
        val body = JSONObject().put("path", function).put("args", args).toString()
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(convexUrl.trimEnd('/') + path)
            .addHeader("Authorization", "Bearer $token")
            .post(body)
            .build()
        try {
            client.newCall(req).execute().use { resp ->
                val text = resp.body?.string()
                if (!resp.isSuccessful) {
                    val isArgError = text?.contains("ArgumentValidationError", ignoreCase = true) == true ||
                        text?.contains("extra field", ignoreCase = true) == true
                    android.util.Log.w("ConvexSync", "$function → HTTP ${resp.code}")
                    return@withContext PostOutcome(null, argumentValidationError = isArgError)
                }
                if (text == null) return@withContext PostOutcome(null)
                val root = JSONObject(text)
                if (root.optString("status") != "success") {
                    val err = root.optString("errorMessage", "non-success")
                    val isArgError = err.contains("ArgumentValidationError", ignoreCase = true) ||
                        err.contains("extra field", ignoreCase = true)
                    android.util.Log.w("ConvexSync", "$function → $err")
                    return@withContext PostOutcome(null, argumentValidationError = isArgError)
                }
                // Query returns {"value":...}; mutation returns value directly or wrapped.
                val value = if (root.has("value")) root.optJSONObject("value") ?: JSONObject().put("_primitive", root.opt("value"))
                else root
                PostOutcome(value)
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            android.util.Log.w("ConvexSync", "$function network error: ${e.message}")
            PostOutcome(null)
        }
    }

    /** Credentials are fetched separately from dashboard/policy snapshots. */
    suspend fun getTickTickConnection(): Pair<Long, TickTickConnection?>? {
        val raw = post("/api/query", "ticktick:getConnection", JSONObject()) ?: return null
        val connection = raw.optJSONObject("connection")?.let {
            TickTickConnection(it.getString("accessToken"), it.optString("refreshToken", ""),
                it.optLong("expiresAt", 0L), it.optString("userName", ""))
        }
        return raw.getLong("revision") to connection
    }

    suspend fun saveTickTickConnection(revision: Long, connection: TickTickConnection?): Pair<Boolean, Long>? {
        val payload = connection?.let {
            JSONObject().put("accessToken", it.accessToken).apply {
                if (it.refreshToken.isNotBlank()) put("refreshToken", it.refreshToken)
                if (it.expiresAt > 0L) put("expiresAt", it.expiresAt)
                if (it.userName.isNotBlank()) put("userName", it.userName)
            }
        } ?: JSONObject.NULL
        val raw = post("/api/mutation", "ticktick:saveConnection", JSONObject()
            .put("expectedRevision", revision).put("connection", payload)) ?: return null
        return raw.getBoolean("applied") to raw.getLong("revision")
    }

    suspend fun getSavedHomeLocation(): RemoteHomeLocation? {
        val raw = post("/api/query", "homeLocation:getSaved", JSONObject()) ?: return null
        val place = raw.optJSONObject("place")?.let {
            HomePlace(
                label = it.optString("label", ""),
                latitude = it.optDouble("latitude", Double.NaN),
                longitude = it.optDouble("longitude", Double.NaN),
                radiusMeters = it.optDouble("radiusMeters", Double.NaN).toFloat(),
            )
        }
        return RemoteHomeLocation(raw.optLong("revision", -1L), place, raw.optLong("updatedAt", -1L))
            .takeIf { it.revision >= 0L && it.updatedAt >= 0L && (it.place == null || validHomePlace(it.place)) }
    }

    suspend fun saveHomeLocation(
        expectedRevision: Long,
        place: HomePlace?,
        updatedAt: Long,
    ): Pair<Boolean, Long>? {
        val encodedPlace = place?.let {
            JSONObject().put("label", it.label).put("latitude", it.latitude)
                .put("longitude", it.longitude).put("radiusMeters", it.radiusMeters.toDouble())
        } ?: JSONObject.NULL
        val raw = post("/api/mutation", "homeLocation:saveSaved", JSONObject()
            .put("expectedRevision", expectedRevision)
            .put("place", encodedPlace)
            .put("updatedAt", updatedAt)) ?: return null
        val revision = raw.optLong("revision", -1L).takeIf { it >= 0L } ?: return null
        return raw.optBoolean("applied", false) to revision
    }

    private fun validHomePlace(place: HomePlace): Boolean = place.label.isNotBlank() &&
        place.label.length <= 120 && place.latitude.isFinite() && place.latitude in -90.0..90.0 &&
        place.longitude.isFinite() && place.longitude in -180.0..180.0 &&
        place.radiusMeters.isFinite() && place.radiusMeters in 25f..5_000f

    suspend fun getSnapshot(
        cached: Snapshot? = null,
        usageDate: String? = null,
        includeKnownTargets: Boolean = false,
        canSkipUsageWhenUnchanged: Boolean = false,
        canSkipCatalogWhenUnchanged: Boolean = false,
    ): Snapshot? {
        fun buildArgs(includeExtendedClocks: Boolean): JSONObject = JSONObject().apply {
            cached?.version?.takeIf { it.isNotBlank() }?.let { put("knownVersion", it) }
            put("knownGroupsUpdatedAt", cached?.groupsState?.updatedAt ?: -1L)
            if (includeExtendedClocks) {
                cached?.permanentUpdatedAt?.takeIf { it > 0L }?.let { put("knownPermanentUpdatedAt", it) }
                if (canSkipUsageWhenUnchanged && cached != null && cached.usageUpdatedAt > 0L) {
                    put("knownUsageUpdatedAt", cached.usageUpdatedAt)
                }
                if (canSkipCatalogWhenUnchanged && cached != null && cached.catalogUpdatedAt > 0L) {
                    put("knownCatalogUpdatedAt", cached.catalogUpdatedAt)
                }
            }
            usageDate?.let { put("usageDate", it) }
            if (includeKnownTargets) put("includeKnownTargets", true)
        }

        val usedExtended = snapshotSupportsClockFilters
        var args = buildArgs(usedExtended)
        var outcome = postWithOutcome("/api/query", "focus:getSnapshot", args)
        if (outcome.value == null && outcome.argumentValidationError && usedExtended) {
            snapshotSupportsClockFilters = false
            args = buildArgs(false)
            outcome = postWithOutcome("/api/query", "focus:getSnapshot", args)
        }
        val raw = outcome.value ?: return null
        val permanentUpdatedAt = if (raw.has("permanentUpdatedAt")) raw.optLong("permanentUpdatedAt", 0L).coerceAtLeast(0L) else cached?.permanentUpdatedAt ?: 0L
        val usageUpdatedAt = if (raw.has("usageUpdatedAt")) raw.optLong("usageUpdatedAt", 0L).coerceAtLeast(0L) else cached?.usageUpdatedAt ?: 0L
        val catalogUpdatedAt = if (raw.has("catalogUpdatedAt")) raw.optLong("catalogUpdatedAt", 0L).coerceAtLeast(0L) else cached?.catalogUpdatedAt ?: 0L
        val usageUnchanged = usageDate != null && args.has("knownUsageUpdatedAt") &&
            !raw.has("usageSummary") && raw.has("usageUpdatedAt") && usageUpdatedAt == (cached?.usageUpdatedAt ?: -1L)
        val catalogUnchanged = includeKnownTargets && args.has("knownCatalogUpdatedAt") &&
            !raw.has("knownTargets") && raw.has("catalogUpdatedAt") && catalogUpdatedAt == (cached?.catalogUpdatedAt ?: -1L)
        if (raw.optBoolean("unchanged", false)) {
            val previous = cached?.takeIf { it.version == raw.optString("version") } ?: return null
            val groupsState = raw.optJSONObject("groupsState")?.let(::parseGroupsState)
            return previous.copy(
                groupsState = groupsState ?: previous.groupsState,
                usageSummary = raw.optJSONObject("usageSummary")?.let(::parseUsageSummary),
                usageSummaryIncluded = raw.has("usageSummary"),
                knownTargets = raw.optJSONArray("knownTargets")?.let(::parseKnownTargets),
                knownTargetsIncluded = raw.has("knownTargets"),
                nuke = if (raw.has("nuke")) raw.optJSONObject("nuke") else previous.nuke,
                permanentBlocks = if (raw.has("permanentBlocks")) parsePermanentBlocks(raw.optJSONArray("permanentBlocks")) else previous.permanentBlocks,
                nukeIncluded = raw.has("nuke") || previous.nukeIncluded,
                prefs = if (raw.has("prefs")) raw.optJSONObject("prefs")?.let(::parsePrefs) else previous.prefs,
                prefsIncluded = raw.has("prefs") || previous.prefsIncluded,
                permanentUpdatedAt = permanentUpdatedAt,
                usageUpdatedAt = usageUpdatedAt,
                catalogUpdatedAt = catalogUpdatedAt,
                usageSummaryUnchanged = usageUnchanged,
                knownTargetsUnchanged = catalogUnchanged,
            )
        }
        if (raw.optBoolean("partial", false) && cached == null) return null
        return try {
            parseSnapshot(raw, if (raw.optBoolean("partial", false)) cached else null).copy(
                permanentUpdatedAt = permanentUpdatedAt,
                usageUpdatedAt = usageUpdatedAt,
                catalogUpdatedAt = catalogUpdatedAt,
                usageSummaryUnchanged = usageUnchanged,
                knownTargetsUnchanged = catalogUnchanged,
            )
        }
            catch (e: Exception) { if (e is kotlinx.coroutines.CancellationException) throw e; null }
    }

    suspend fun getStrictGuardian(): JSONObject? =
        post("/api/query", "strictApproval:getGuardian", JSONObject())

    suspend fun getStrictAccessConfig(): JSONObject? =
        post("/api/query", "strictAccess:getConfig", JSONObject())

    suspend fun configureStrictAccess(config: JSONObject): JSONObject? =
        post("/api/action", "strictAccess:configure", config)

    suspend fun unlockStrictAccess(sessionId: String, endsAt: Long, pin: String? = null, charging: Boolean = false, requestedMethod: String? = null): JSONObject? {
        val args = JSONObject().put("strictSessionId", sessionId).put("strictEndsAt", endsAt).put("charging", charging)
        if (pin != null) args.put("pin", pin)
        if (requestedMethod != null) args.put("method", requestedMethod)
        return post("/api/action", "strictAccess:unlock", args)
    }

    suspend fun configureStrictGuardian(email: String): Boolean =
        post("/api/mutation", "strictApproval:configureGuardian", JSONObject().put("email", email)) != null

    suspend fun getStrictApprovalState(): JSONObject? =
        post("/api/query", "strictApproval:getApprovalState", JSONObject())

    suspend fun requestStrictApproval(sessionId: String, endsAt: Long): JSONObject? =
        post("/api/action", "strictApproval:requestApprovalEmail", JSONObject()
            .put("strictSessionId", sessionId).put("strictEndsAt", endsAt))

    suspend fun saveState(
        balanceSec: Long,
        workSec: Long,
        scrollSec: Long,
        tasks: Int,
        date: String,
        updatedAt: Long,
        expectedUpdatedAt: Long,
        acknowledgedExternalEarnedSeconds: Long,
        acknowledgedExternalSpentSeconds: Long,
    ): Boolean {
        val args = JSONObject()
            .put("creditBalanceSeconds", balanceSec)
            .put("totalWorkSecondsToday", workSec)
            .put("totalScrollSecondsToday", scrollSec)
            .put("tasksCompletedToday", tasks)
            .put("lastResetDate", date)
            .put("updatedAt", updatedAt)
            .put("expectedUpdatedAt", expectedUpdatedAt)
            .put("acknowledgedExternalEarnedSeconds", acknowledgedExternalEarnedSeconds.coerceAtLeast(0L))
            .put("acknowledgedExternalSpentSeconds", acknowledgedExternalSpentSeconds.coerceAtLeast(0L))
        return post("/api/mutation", "focus:saveState", args)?.optBoolean("applied", false) == true
    }

    suspend fun saveApps(apps: List<RemoteApp>, updatedAt: Long): Boolean {
        val arr = JSONArray()
        apps.forEach { arr.put(JSONObject()
            .put("packageName", it.packageName).put("appName", it.appName)
            .put("isBlocked", it.isBlocked).put("category", it.category)
            .put("specificShortsOnly", it.specificShortsOnly)) }
        return post("/api/mutation", "focus:saveBlockedApps", JSONObject().put("apps", arr).put("updatedAt", updatedAt))?.optBoolean("applied", false) == true
    }

    suspend fun saveSites(sites: List<RemoteSite>, updatedAt: Long): Boolean {
        val arr = JSONArray()
        sites.forEach { arr.put(JSONObject()
            .put("domain", it.domain).put("displayName", it.displayName)
            .put("isBlocked", it.isBlocked).put("category", it.category)
            .put("isCustom", it.isCustom)) }
        return post("/api/mutation", "focus:saveBlockedWebsites", JSONObject().put("sites", arr).put("updatedAt", updatedAt))?.optBoolean("applied", false) == true
    }

    suspend fun savePermanentBlocks(targets: List<RemotePermanentBlock>): Boolean {
        for (batch in targets.chunked(500)) {
            val arr = JSONArray()
            batch.forEach { target ->
                arr.put(JSONObject().put("targetKind", target.targetKind).put("targetKey", target.targetKey).apply {
                    target.targetLabel?.let { put("targetLabel", it) }
                })
            }
            if (post("/api/mutation", "focus:addPermanentBlocks", JSONObject().put("targets", arr))
                    ?.optBoolean("applied", false) != true) return false
        }
        return true
    }

    /**
     * User's merged target groups (`groups:listGroups`). An array query result is wrapped
     * by [post] as {"_primitive":[...]}. Returns **null** on auth/network/parse failure —
     * never a fake empty list, which is indistinguishable from "no groups" and used to
     * make callers push stale local state. Prefer [groupsState] for sync decisions; this
     * endpoint cannot report the collection version.
     */
    suspend fun listGroups(): List<TargetGroup>? {
        val raw = post("/api/query", "groups:listGroups", JSONObject()) ?: return null
        val arr = raw.optJSONArray("_primitive") ?: raw.optJSONArray("groups") ?: return null
        return try {
            parseGroups(arr)
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            android.util.Log.w("ConvexSync", "groups:listGroups parse error: ${e.message}")
            null
        }
    }

    /**
     * Authoritative group pull (`groups:groupsState`): the group list plus the collection
     * version, which the server keeps even when the list is intentionally empty. Returns
     * null on auth/network/parse failure; callers must skip the whole group sync when
     * null rather than treating it as an empty collection.
     */
    suspend fun groupsState(): GroupsState? {
        val raw = post("/api/query", "groups:groupsState", JSONObject()) ?: return null
        return try {
            // An object value is returned as-is by [post]; be defensive about wrappers.
            val obj = raw.optJSONObject("value") ?: raw
            val arr = obj.optJSONArray("groups") ?: return null
            GroupsState(
                groups = parseGroups(arr),
                updatedAt = obj.optLong("updatedAt", 0L).coerceAtLeast(0L),
            )
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            android.util.Log.w("ConvexSync", "groups:groupsState parse error: ${e.message}")
            null
        }
    }

    /**
     * Full-replace LWW push of the group list (`groups:saveGroups`). The server drops
     * groups with fewer than two members, lowercases member keys and clamps the limit
     * to 0..1440, so callers should not rely on the echo (there is none).
     *
     * [SaveGroupsResult.applied] is true only when the server accepted the write;
     * `applied == false` covers both a rejection (server version newer) and a failed
     * request. Callers must not re-stamp their local clock on a false result.
     */
    suspend fun saveGroups(groups: List<TargetGroup>, updatedAt: Long): SaveGroupsResult {
        val arr = JSONArray()
        groups.forEach { g ->
            val members = JSONArray()
            g.members.forEach { m -> members.put(JSONObject()
                .put("targetKind", m.targetKind).put("targetKey", m.targetKey)
                .put("targetLabel", m.targetLabel)) }
            val obj = JSONObject()
                .put("groupId", g.groupId).put("name", g.name).put("members", members)
            if (g.category != null) obj.put("category", g.category)
            if (g.dailyLimitMinutes != null) obj.put("dailyLimitMinutes", g.dailyLimitMinutes)
            if (g.limitEnabled != null) obj.put("limitEnabled", g.limitEnabled)
            arr.put(obj)
        }
        val raw = post("/api/mutation", "groups:saveGroups",
            JSONObject().put("groups", arr).put("updatedAt", updatedAt)) ?: return SaveGroupsResult(applied = false)
        return SaveGroupsResult(
            applied = raw.optBoolean("applied", false),
            updatedAt = raw.optLong("updatedAt", 0L).coerceAtLeast(0L),
        )
    }

    /**
     * Throttled-fallback read of userPrefs via `focus:getDashboard` for deployments whose
     * `focus:getSnapshot` payload does not carry prefs. Callers should throttle this; the
     * dashboard payload is large. Returns null when no prefs row exists.
     */
    suspend fun getPrefs(): Prefs? {
        val raw = post("/api/query", "focus:getDashboard", JSONObject()) ?: return null
        val prefs = raw.optJSONObject("prefs") ?: return null
        return try {
            parsePrefs(prefs)
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            null
        }
    }

    suspend fun pushRecord(r: RemoteRecord): Boolean {
        val args = JSONObject()
            .put("recordId", r.recordId).put("title", r.title)
            .put("durationMinutes", r.durationMinutes).put("timestamp", r.timestamp)
            .put("source", r.source).put("earnedMinutesCredited", r.earnedMinutesCredited)
        if (r.projectName != null) args.put("projectName", r.projectName)
        return post("/api/mutation", "focus:addWorkRecord", args) != null
    }

    // --- Nuke mode (phone+PC sync) ---
    suspend fun getNuke(): JSONObject? {
        return post("/api/query", "nuke:getNuke", JSONObject())
    }

    suspend fun activateNuke(): Boolean {
        return post("/api/mutation", "nuke:activate", JSONObject()) != null
    }

    suspend fun completeNukeMeditation(): Boolean {
        return post("/api/mutation", "nuke:completeMeditation", JSONObject()) != null
    }

    /** Returns Pair(approved, reply). Uses /api/action for the LLM check-in. */
    suspend fun checkinNuke(message: String, history: List<Pair<String, String>> = emptyList()): Pair<Boolean, String>? = withContext(Dispatchers.IO) {
        val token = tokenProvider() ?: return@withContext null
        val histArr = JSONArray()
        history.takeLast(6).forEach { (role, text) ->
            histArr.put(JSONObject().put("role", role).put("text", text))
        }
        val body = JSONObject().put("path", "nuke:checkin")
            .put("args", JSONObject().put("message", message).put("history", histArr)).toString()
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(convexUrl.trimEnd('/') + "/api/action")
            .addHeader("Authorization", "Bearer $token")
            .post(body)
            .build()
        try {
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return@withContext null
                val text = resp.body?.string() ?: return@withContext null
                val root = JSONObject(text)
                if (root.optString("status") != "success") return@withContext null
                val value = if (root.has("value")) root.optJSONObject("value") ?: JSONObject() else root
                val approved = value.optBoolean("approved", false)
                val reply = value.optString("reply", "Stay with it — tell me your plan.")
                Pair(approved, reply)
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            null
        }
    }

    // --- Device heartbeat & usage ---
    suspend fun heartbeatDevice(
        deviceId: String, name: String, appVersion: String,
        trackingStatus: String, statusDetail: String?, lastSeen: Long,
    ): Boolean {
        val args = JSONObject()
            .put("deviceId", deviceId).put("name", name)
            .put("appVersion", appVersion).put("platform", "android")
            .put("trackingStatus", trackingStatus)
            .put("lastSeen", lastSeen)
        if (statusDetail != null) args.put("statusDetail", statusDetail)
        return post("/api/mutation", "devices:heartbeat", args) != null
    }

    suspend fun recordUsageBatch(
        deviceId: String,
        buckets: List<UsageBucket>,
        heartbeat: DeviceHeartbeat? = null,
    ): UsageUploadResult {
        val arr = JSONArray()
        buckets.forEach { b ->
            arr.put(JSONObject()
                .put("date", b.date).put("targetKind", b.targetKind)
                .put("targetKey", b.targetKey).put("targetLabel", b.targetLabel)
                .put("trackedSeconds", b.trackedSeconds).put("updatedAt", b.updatedAt))
        }
        val args = JSONObject().put("deviceId", deviceId).put("buckets", arr)
        heartbeat?.let { presence ->
            val payload = JSONObject()
                .put("name", presence.name)
                .put("appVersion", presence.appVersion)
                .put("platform", "android")
                .put("trackingStatus", presence.trackingStatus)
                .put("lastSeen", presence.lastSeen)
            if (presence.statusDetail != null) payload.put("statusDetail", presence.statusDetail)
            args.put("heartbeat", payload)
        }
        val result = post("/api/mutation", "usage:recordUsageBatch", args)
            ?: return UsageUploadResult(success = false)
        return UsageUploadResult(
            success = true,
            expired = result.optInt("expired", 0).coerceAtLeast(0),
            oldestAcceptedDate = result.optString("oldestAcceptedDate").trim().ifEmpty { null },
        )
    }

    /**
     * Cross-device usage summary (`usage:getUsageSummary`). [fromDate]/[toDate] are
     * optional YYYY-MM-DD bounds; pass both as today's date to scope to one day.
     * Returns null on auth/network/parse failure — callers must tolerate that.
     */
    suspend fun getUsageSummary(fromDate: String? = null, toDate: String? = null): UsageSummary? {
        val args = JSONObject()
        if (fromDate != null) args.put("fromDate", fromDate)
        if (toDate != null) args.put("toDate", toDate)
        val raw = post("/api/query", "usage:getUsageSummary", args) ?: return null
        return try {
            parseUsageSummary(raw)
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            android.util.Log.w("ConvexSync", "usage:getUsageSummary parse error: ${e.message}")
            null
        }
    }

    /** Registered devices (`devices:listDevices`), sorted by lastSeen desc. Empty on failure. */
    suspend fun listDevices(): List<DeviceInfo> {
        val raw = post("/api/query", "devices:listDevices", JSONObject()) ?: return emptyList()
        return try {
            // An array query result is wrapped by [post] as {"_primitive":[...]}.
            parseDevices(raw.optJSONArray("_primitive") ?: raw.optJSONArray("devices"))
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            android.util.Log.w("ConvexSync", "devices:listDevices parse error: ${e.message}")
            emptyList()
        }
    }

    /**
     * Every target this account has ever been observed using, on any device
     * (`usage:listKnownTargets`, sorted by trackedSeconds desc). Returns **null** on
     * auth/network/parse failure — never a fake empty list, which would make remote-only
     * merge candidates silently disappear. The list is deliberately untyped server-side
     * (a target may be an Android package, a Windows executable or a domain), so callers
     * must read app-vs-website from [KnownTarget.targetKind].
     */
    suspend fun listKnownTargets(): List<KnownTarget>? {
        val raw = post("/api/query", "usage:listKnownTargets", JSONObject()) ?: return null
        val arr = raw.optJSONArray("_primitive") ?: raw.optJSONArray("targets") ?: return null
        return try {
            parseKnownTargets(arr)
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            android.util.Log.w("ConvexSync", "usage:listKnownTargets parse error: ${e.message}")
            null
        }
    }

    /** Defensive parse of the `usage:listKnownTargets` array; malformed rows are skipped. */
    private fun parseKnownTargets(arr: JSONArray): List<KnownTarget> {
        val out = mutableListOf<KnownTarget>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val targetKey = o.optString("targetKey").trim()
            if (targetKey.isEmpty()) continue
            val devices = mutableListOf<KnownTargetDevice>()
            o.optJSONArray("devices")?.let { darr ->
                for (j in 0 until darr.length()) {
                    val d = darr.optJSONObject(j) ?: continue
                    val deviceId = d.optString("deviceId").trim()
                    if (deviceId.isEmpty()) continue
                    devices += KnownTargetDevice(
                        deviceId = deviceId,
                        name = d.optString("name").trim().ifEmpty { "Unknown device" },
                        platform = d.optString("platform").trim().ifEmpty { "unknown" },
                    )
                }
            }
            out += KnownTarget(
                targetKind = o.optString("targetKind").trim().ifEmpty { "app" },
                targetKey = targetKey,
                targetLabel = o.optString("targetLabel").trim().ifEmpty { targetKey },
                trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                lastDate = o.optString("lastDate").trim().ifEmpty { null },
                devices = devices,
                groupId = o.optString("groupId").trim().ifEmpty { null },
                groupName = o.optString("groupName").trim().ifEmpty { null },
            )
        }
        return out
    }

    /**
     * Partial upsert of cross-platform user prefs. The server patches only the fields
     * supplied (see convex/focus.ts savePrefs); [updatedAt] is the LWW clock stamped on
     * whichever field(s) are set here, so callers must pass a non-null field only when
     * its local timestamp wins.
     */
    suspend fun savePrefs(
        workRatio: Int? = null,
        taskBonusMinutes: Int? = null,
        updatedAt: Long,
        strictMode: Boolean? = null,
        strictEndsAt: Long? = null,
        strictNukeAfterFive: Boolean? = null,
        strictPreset: String? = null,
        weeklyReport: Boolean? = null,
        dailyReminderMinutes: Int? = null,
        globalDailyCapMinutes: Int? = null,
    ): Boolean {
        val args = JSONObject().put("updatedAt", updatedAt)
        if (workRatio != null) {
            args.put("workRatio", workRatio)
            args.put("workRatioUpdatedAt", updatedAt)
        }
        if (taskBonusMinutes != null) {
            args.put("taskBonusMinutes", taskBonusMinutes)
            args.put("taskBonusMinutesUpdatedAt", updatedAt)
        }
        if (strictMode != null) args.put("strictMode", strictMode)
        if (strictEndsAt != null) args.put("strictEndsAt", strictEndsAt)
        if (strictNukeAfterFive != null) args.put("strictNukeAfterFive", strictNukeAfterFive)
        if (strictPreset != null) args.put("strictPreset", strictPreset)
        if (weeklyReport != null) args.put("weeklyReport", weeklyReport)
        if (dailyReminderMinutes != null) args.put("dailyReminderMinutes", dailyReminderMinutes)
        if (globalDailyCapMinutes != null) args.put("globalDailyCapMinutes", globalDailyCapMinutes)
        return post("/api/mutation", "focus:savePrefs", args) != null
    }

    /** Cross-platform user prefs subset Android owns (work ratio + task bonus + strict mode). */
    data class Prefs(
        val workRatio: Int?,
        val workRatioUpdatedAt: Long,
        val taskBonusMinutes: Int?,
        val taskBonusMinutesUpdatedAt: Long,
        val strictMode: Boolean? = null,
        val strictEndsAt: Long? = null,
        val strictApprovedEndsAt: Long? = null,
        val strictApprovedAt: Long? = null,
        val strictNukeAfterFive: Boolean? = null,
        val strictPreset: String? = null,
        val weeklyReport: Boolean? = null,
        val dailyReminderMinutes: Int? = null,
        val globalDailyCapMinutes: Int? = null,
        val updatedAt: Long = 0L,
    )

    data class Snapshot(
        val state: JSONObject?,
        val apps: List<RemoteApp>,
        val sites: List<RemoteSite>,
        val records: List<RemoteRecord>,
        val prefs: Prefs? = null,
        val stateUpdatedAt: Long = 0L,
        val appsUpdatedAt: Long = 0L,
        val sitesUpdatedAt: Long = 0L,
        val version: String = "",
        val groupsState: GroupsState? = null,
        val usageSummary: UsageSummary? = null,
        val usageSummaryIncluded: Boolean = false,
        val knownTargets: List<KnownTarget>? = null,
        val knownTargetsIncluded: Boolean = false,
        val nuke: JSONObject? = null,
        val permanentBlocks: List<RemotePermanentBlock> = emptyList(),
        val nukeIncluded: Boolean = false,
        val prefsIncluded: Boolean = false,
        val permanentUpdatedAt: Long = 0L,
        val usageUpdatedAt: Long = 0L,
        val catalogUpdatedAt: Long = 0L,
        val usageSummaryUnchanged: Boolean = false,
        val knownTargetsUnchanged: Boolean = false,
    )

    private fun parseSnapshot(root: JSONObject, cached: Snapshot? = null): Snapshot {
        val state = if (root.has("state")) root.optJSONObject("state") else cached?.state
        val stateUpdatedAt = root.optLong("stateUpdatedAt", 0L)
        val appsUpdatedAt = root.optLong("appsUpdatedAt", 0L)
        val sitesUpdatedAt = root.optLong("sitesUpdatedAt", 0L)
        fun obj(o: JSONObject, k: String, d: String = "") = o.optString(k, d)
        fun bool(o: JSONObject, k: String) = o.optBoolean(k, false)
        // optJSONObject + skip (like parseUsageSummary/parseDevices): one malformed
        // element used to throw and null the whole snapshot, permanently killing sync.
        val apps = mutableListOf<RemoteApp>()
        root.optJSONArray("apps")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                apps += RemoteApp(obj(o,"packageName"), obj(o,"appName"), bool(o,"isBlocked"), obj(o,"category","Social Media"), o.optBoolean("specificShortsOnly", false))
            }
        }
        if (!root.has("apps")) apps += cached?.apps.orEmpty()
        val sites = mutableListOf<RemoteSite>()
        root.optJSONArray("sites")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                sites += RemoteSite(obj(o,"domain"), obj(o,"displayName"), bool(o,"isBlocked"), obj(o,"category","Social Media"), o.optBoolean("isCustom", false))
            }
        }
        if (!root.has("sites")) sites += cached?.sites.orEmpty()
        val records = mutableListOf<RemoteRecord>()
        root.optJSONArray("records")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                records += RemoteRecord(obj(o,"recordId"), obj(o,"title"), o.optInt("durationMinutes", 0), o.optLong("timestamp", 0L), obj(o,"source","MANUAL_ENTRY"), o.optInt("earnedMinutesCredited", 0), o.optString("projectName").ifBlank { null })
            }
        }
        if (!root.has("records")) records += cached?.records.orEmpty()
        val prefsIncluded = root.has("prefs") || cached?.prefsIncluded == true
        val prefs = if (root.has("prefs")) root.optJSONObject("prefs")?.let { parsePrefs(it) } else cached?.prefs
        val nukeIncluded = root.has("nuke") || cached?.nukeIncluded == true
        val nuke = if (root.has("nuke")) root.optJSONObject("nuke") else cached?.nuke
        val permanentBlocks = if (root.has("permanentBlocks")) parsePermanentBlocks(root.optJSONArray("permanentBlocks")) else cached?.permanentBlocks.orEmpty()
        val groupsState = root.optJSONObject("groupsState")?.let(::parseGroupsState) ?: cached?.groupsState
        val usageSummary = root.optJSONObject("usageSummary")?.let(::parseUsageSummary)
        val knownTargets = root.optJSONArray("knownTargets")?.let(::parseKnownTargets)
        return Snapshot(state, apps, sites, records, prefs, stateUpdatedAt, appsUpdatedAt, sitesUpdatedAt,
            root.optString("version", ""), groupsState,
            usageSummary, root.has("usageSummary"), knownTargets, root.has("knownTargets"),
            nuke, permanentBlocks, nukeIncluded, prefsIncluded)
    }

    private fun parsePermanentBlocks(arr: JSONArray?): List<RemotePermanentBlock> {
        val out = mutableListOf<RemotePermanentBlock>()
        arr?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { o ->
            val kind = o.optString("targetKind").trim(); val key = o.optString("targetKey").trim()
            if (kind.isNotEmpty() && key.isNotEmpty()) out += RemotePermanentBlock(kind, key, o.optString("targetLabel").trim().ifEmpty { null })
        } }
        return out
    }

    private fun parseGroupsState(obj: JSONObject): GroupsState? {
        val groups = obj.optJSONArray("groups") ?: return null
        return GroupsState(parseGroups(groups), obj.optLong("updatedAt", 0L).coerceAtLeast(0L))
    }

    /**
     * Defensive parse of the `usage:getUsageSummary` value object. Every optional array
     * (`targets`, `days`, `groupedTargets`, `groups`) degrades to an empty list when the
     * deployment does not return it (older backend, partial payload).
     */
    private fun parseUsageSummary(root: JSONObject): UsageSummary {
        val devices = mutableListOf<UsageDeviceSummary>()
        root.optJSONArray("devices")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val deviceId = o.optString("deviceId").trim()
                if (deviceId.isEmpty()) continue
                devices += UsageDeviceSummary(
                    deviceId = deviceId,
                    deviceName = o.optString("deviceName").trim().ifEmpty { "Unknown device" },
                    trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                    blockedSeconds = o.optLong("blockedSeconds", 0L).coerceAtLeast(0L),
                )
            }
        }
        val targets = mutableListOf<UsageTarget>()
        root.optJSONArray("targets")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val targetKey = o.optString("targetKey").trim()
                if (targetKey.isEmpty()) continue
                targets += UsageTarget(
                    targetKind = o.optString("targetKind").trim().ifEmpty { "app" },
                    targetKey = targetKey,
                    targetLabel = o.optString("targetLabel").trim().ifEmpty { targetKey },
                    trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                    blockedSeconds = o.optLong("blockedSeconds", 0L).coerceAtLeast(0L),
                    deviceIds = optStringList(o, "deviceIds"),
                )
            }
        }
        val days = mutableListOf<UsageDay>()
        root.optJSONArray("days")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val date = o.optString("date").trim()
                if (date.isEmpty()) continue
                days += UsageDay(
                    date = date,
                    trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                    blockedSeconds = o.optLong("blockedSeconds", 0L).coerceAtLeast(0L),
                )
            }
        }
        val groupedTargets = mutableListOf<GroupedTarget>()
        root.optJSONArray("groupedTargets")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val targetKey = o.optString("targetKey").trim()
                if (targetKey.isEmpty()) continue
                groupedTargets += GroupedTarget(
                    targetKind = o.optString("targetKind").trim().ifEmpty { "app" },
                    targetKey = targetKey,
                    targetLabel = o.optString("targetLabel").trim().ifEmpty { targetKey },
                    trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                    blockedSeconds = o.optLong("blockedSeconds", 0L).coerceAtLeast(0L),
                    deviceIds = optStringList(o, "deviceIds"),
                    memberKeys = optStringList(o, "memberKeys"),
                    memberCount = o.optInt("memberCount", 1).coerceAtLeast(1),
                    groupId = o.optString("groupId").trim().ifEmpty { null },
                    dailyLimitMinutes = optIntOrNull(o, "dailyLimitMinutes"),
                    limitEnabled = optBooleanOrNull(o, "limitEnabled"),
                    category = o.optString("category").trim().ifEmpty { null },
                )
            }
        }
        val deviceTargets = root.optJSONArray("deviceTargets")?.let { arr ->
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val deviceId = o.optString("deviceId").trim()
                    val targetKey = o.optString("targetKey").trim()
                    if (deviceId.isEmpty() || targetKey.isEmpty()) continue
                    add(UsageDeviceTarget(
                        deviceId = deviceId,
                        targetKind = o.optString("targetKind").trim().ifEmpty { "app" },
                        targetKey = targetKey,
                        trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                    ))
                }
            }
        }
        val reportedTotal = root.optLong("totalTrackedSeconds", -1L)
        return UsageSummary(
            totalTrackedSeconds = if (reportedTotal >= 0L) reportedTotal else devices.sumOf { it.trackedSeconds },
            devices = devices.sortedByDescending { it.trackedSeconds },
            targets = targets,
            days = days,
            groupedTargets = groupedTargets,
            groups = parseGroups(root.optJSONArray("groups")),
            deviceTargets = deviceTargets,
        )
    }

    /** Defensive parse of a `groups:listGroups` / summary `groups[]` array. */
    private fun parseGroups(arr: JSONArray?): List<TargetGroup> {
        if (arr == null) return emptyList()
        val groups = mutableListOf<TargetGroup>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val groupId = o.optString("groupId").trim()
            if (groupId.isEmpty()) continue
            val members = mutableListOf<TargetGroupMember>()
            o.optJSONArray("members")?.let { marr ->
                for (j in 0 until marr.length()) {
                    val m = marr.optJSONObject(j) ?: continue
                    val targetKey = m.optString("targetKey").trim()
                    if (targetKey.isEmpty()) continue
                    members += TargetGroupMember(
                        targetKind = m.optString("targetKind").trim().ifEmpty { "app" },
                        targetKey = targetKey,
                        targetLabel = m.optString("targetLabel").trim().ifEmpty { targetKey },
                        trackedSeconds = m.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                        deviceIds = optStringList(m, "deviceIds"),
                    )
                }
            }
            groups += TargetGroup(
                groupId = groupId,
                name = o.optString("name").trim().ifEmpty { groupId },
                category = o.optString("category").trim().ifEmpty { null },
                members = members,
                trackedSeconds = o.optLong("trackedSeconds", 0L).coerceAtLeast(0L),
                blockedSeconds = o.optLong("blockedSeconds", 0L).coerceAtLeast(0L),
                deviceIds = optStringList(o, "deviceIds"),
                dailyLimitMinutes = optIntOrNull(o, "dailyLimitMinutes"),
                limitEnabled = optBooleanOrNull(o, "limitEnabled"),
                updatedAt = o.optLong("updatedAt", 0L).coerceAtLeast(0L),
            )
        }
        return groups
    }

    /** Non-empty trimmed strings from an optional JSON array; never throws. */
    private fun optStringList(o: JSONObject, key: String): List<String> {
        val arr = o.optJSONArray(key) ?: return emptyList()
        val out = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val value = arr.optString(i, "").trim()
            if (value.isNotEmpty()) out += value
        }
        return out
    }

    private fun optIntOrNull(o: JSONObject, key: String): Int? =
        if (o.has(key) && !o.isNull(key)) o.optInt(key) else null

    private fun optBooleanOrNull(o: JSONObject, key: String): Boolean? =
        if (o.has(key) && !o.isNull(key)) o.optBoolean(key) else null

    /** Defensive parse of the `devices:listDevices` array (already sorted server-side). */
    private fun parseDevices(arr: JSONArray?): List<DeviceInfo> {
        if (arr == null) return emptyList()
        val devices = mutableListOf<DeviceInfo>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val deviceId = o.optString("deviceId").trim()
            if (deviceId.isEmpty()) continue
            devices += DeviceInfo(
                deviceId = deviceId,
                name = o.optString("name").trim().ifEmpty { "Unknown device" },
                platform = o.optString("platform").trim().ifEmpty { "unknown" },
                appVersion = o.optString("appVersion").trim().ifEmpty { "unknown" },
                trackingStatus = o.optString("trackingStatus", "active").ifEmpty { "active" },
                statusDetail = o.optString("statusDetail").ifBlank { null },
                lastSeen = o.optLong("lastSeen", 0L),
            )
        }
        return devices.sortedByDescending { it.lastSeen }
    }

    companion object {
        /**
         * Process-wide OkHttp client shared by every [ConvexSyncClient] instance so the
         * connection pool, dispatcher threads, and DNS cache are reused across cycles.
         * Connection pool: 5 idle connections kept for 5 minutes (per audit item 9).
         */
        private val sharedHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectionPool(ConnectionPool(5, 5, TimeUnit.MINUTES))
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .callTimeout(60, TimeUnit.SECONDS)
                .retryOnConnectionFailure(true)
                .build()
        }
    }

    /** Defensive parse: missing/null fields stay null so callers can treat them as no-ops. */
    private fun parsePrefs(p: JSONObject): Prefs = Prefs(
        workRatio = if (p.has("workRatio") && !p.isNull("workRatio")) p.optInt("workRatio") else null,
        workRatioUpdatedAt = p.optLong("workRatioUpdatedAt", 0L),
        taskBonusMinutes = if (p.has("taskBonusMinutes") && !p.isNull("taskBonusMinutes")) p.optInt("taskBonusMinutes") else null,
        taskBonusMinutesUpdatedAt = p.optLong("taskBonusMinutesUpdatedAt", 0L),
        strictMode = if (p.has("strictMode") && !p.isNull("strictMode")) p.optBoolean("strictMode") else null,
        strictEndsAt = if (p.has("strictEndsAt") && !p.isNull("strictEndsAt")) p.optLong("strictEndsAt") else null,
        strictApprovedEndsAt = p.optLong("strictApprovedEndsAt", 0L),
        strictApprovedAt = p.optLong("strictApprovedAt", 0L),
        strictNukeAfterFive = if (p.has("strictNukeAfterFive") && !p.isNull("strictNukeAfterFive")) p.optBoolean("strictNukeAfterFive") else null,
        strictPreset = if (p.has("strictPreset") && !p.isNull("strictPreset")) p.optString("strictPreset") else null,
        weeklyReport = if (p.has("weeklyReport") && !p.isNull("weeklyReport")) p.optBoolean("weeklyReport") else null,
        dailyReminderMinutes = if (p.has("dailyReminderMinutes") && !p.isNull("dailyReminderMinutes")) p.optInt("dailyReminderMinutes") else null,
        globalDailyCapMinutes = if (p.has("globalDailyCapMinutes") && !p.isNull("globalDailyCapMinutes")) p.optInt("globalDailyCapMinutes") else null,
        updatedAt = p.optLong("updatedAt", 0L),
    )
}
