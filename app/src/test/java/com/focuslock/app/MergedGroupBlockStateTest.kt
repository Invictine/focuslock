package com.focuslock.app

import com.focuslock.app.data.model.BlockedApp
import com.focuslock.app.data.model.BlockedWebsite
import com.focuslock.app.data.repository.TargetGroupMember
import com.focuslock.app.ui.apps.GroupBlockState
import com.focuslock.app.ui.apps.mergedGroupBlockState
import org.junit.Assert.assertEquals
import org.junit.Test

class MergedGroupBlockStateTest {
    private fun appMember(key: String) = TargetGroupMember("app", key, key)
    private fun siteMember(key: String) = TargetGroupMember("website", key, key)
    private fun app(key: String, blocked: Boolean, permanent: Boolean = false) =
        BlockedApp(packageName = key, appName = key, isBlocked = blocked, isPermanent = permanent)
    private fun site(domain: String, blocked: Boolean, permanent: Boolean = false) =
        BlockedWebsite(domain = domain, displayName = domain, isBlocked = blocked, isPermanent = permanent)

    @Test
    fun allResolvableMembersBlockedIsAllBlocked() {
        val state = mergedGroupBlockState(
            members = listOf(appMember("com.example.a"), siteMember("example.com")),
            blockedApps = listOf(app("com.example.a", blocked = true)),
            blockedWebsites = listOf(site("example.com", blocked = true)),
        )
        assertEquals(GroupBlockState.ALL_BLOCKED, state)
    }

    @Test
    fun noResolvableMembersBlockedIsNoneBlocked() {
        val state = mergedGroupBlockState(
            members = listOf(appMember("com.example.a"), siteMember("example.com")),
            blockedApps = listOf(app("com.example.a", blocked = false)),
            blockedWebsites = listOf(site("example.com", blocked = false)),
        )
        assertEquals(GroupBlockState.NONE_BLOCKED, state)
    }

    @Test
    fun someBlockedAndSomeUnblockedIsMixed() {
        val state = mergedGroupBlockState(
            members = listOf(appMember("com.example.a"), siteMember("example.com")),
            blockedApps = listOf(app("com.example.a", blocked = true)),
            blockedWebsites = listOf(site("example.com", blocked = false)),
        )
        assertEquals(GroupBlockState.MIXED, state)
    }

    @Test
    fun permanentStoredRowsAreExcludedFromTheVerdict() {
        // The blocked permanent app must not pull the verdict to MIXED.
        val state = mergedGroupBlockState(
            members = listOf(appMember("com.example.perm"), appMember("com.example.a")),
            blockedApps = listOf(
                app("com.example.perm", blocked = true, permanent = true),
                app("com.example.a", blocked = false),
            ),
            blockedWebsites = emptyList(),
        )
        assertEquals(GroupBlockState.NONE_BLOCKED, state)
    }

    @Test
    fun permanentSetsAreExcludedEvenWhenTheStoredRowIsNotFlagged() {
        val state = mergedGroupBlockState(
            members = listOf(appMember("com.example.perm"), siteMember("example.com")),
            blockedApps = listOf(app("com.example.perm", blocked = false)),
            blockedWebsites = listOf(site("example.com", blocked = true)),
            permanentPackages = setOf("com.example.perm"),
            permanentDomains = setOf("other.example.com"),
        )
        assertEquals(GroupBlockState.ALL_BLOCKED, state)
    }

    @Test
    fun permanentDomainCoversItsSubdomainMember() {
        val state = mergedGroupBlockState(
            members = listOf(siteMember("m.example.com"), appMember("com.example.a")),
            blockedApps = listOf(app("com.example.a", blocked = true)),
            blockedWebsites = listOf(site("m.example.com", blocked = false)),
            permanentDomains = setOf("example.com"),
        )
        assertEquals(GroupBlockState.ALL_BLOCKED, state)
    }

    @Test
    fun memberKeysMatchCaseInsensitivelyAndWebsitesIgnoreWwwPrefix() {
        val state = mergedGroupBlockState(
            members = listOf(appMember("COM.Example.App"), siteMember("YouTube.com")),
            blockedApps = listOf(app("com.example.app", blocked = true)),
            blockedWebsites = listOf(site("www.youtube.com", blocked = true)),
        )
        assertEquals(GroupBlockState.ALL_BLOCKED, state)
    }

    @Test
    fun membersWithoutALocalRowAreNotResolvable() {
        // Remote-only website member is excluded rather than pinning the group to MIXED.
        val allBlocked = mergedGroupBlockState(
            members = listOf(appMember("com.example.a"), siteMember("remote.example.com")),
            blockedApps = listOf(app("com.example.a", blocked = true)),
            blockedWebsites = emptyList(),
        )
        assertEquals(GroupBlockState.ALL_BLOCKED, allBlocked)

        // Nothing resolvable at all reads as none blocked (switch off, click blocks).
        val noneResolvable = mergedGroupBlockState(
            members = listOf(appMember("com.example.missing"), siteMember("remote.example.com")),
            blockedApps = emptyList(),
            blockedWebsites = emptyList(),
        )
        assertEquals(GroupBlockState.NONE_BLOCKED, noneResolvable)
    }

    @Test
    fun unknownMemberKindsAreIgnored() {
        val state = mergedGroupBlockState(
            members = listOf(TargetGroupMember("shortcut", "com.example.a", "A"), appMember("com.example.a")),
            blockedApps = listOf(app("com.example.a", blocked = true)),
            blockedWebsites = emptyList(),
        )
        assertEquals(GroupBlockState.ALL_BLOCKED, state)
    }
}
