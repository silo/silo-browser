<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useTopbarTabsStore } from '@renderer/stores/topbar-tabs'
import { useGroupsStore } from '@renderer/stores/groups'
import { useUiStore } from '@renderer/stores/ui'
import { focusPage, useWebviewRegistry } from '@renderer/composables/useWebviewRegistry'
import { getNotificationInjectionScript } from '@renderer/utils/notification-injection'
import { usePageMessages } from '@renderer/composables/usePageMessages'
import type { ChildTab } from '@renderer/types'

const props = defineProps<{
  childTab: ChildTab
  isActive: boolean
}>()

const topbarStore = useTopbarTabsStore()
const groupsStore = useGroupsStore()
const uiStore = useUiStore()
const { registerChild, unregisterChild } = useWebviewRegistry()
const webviewRef = ref<Electron.WebviewTag | null>(null)

const parentTab = computed(() => groupsStore.findTab(props.childTab.parentTabId))

const partition = computed(() => `persist:silo-group-${props.childTab.groupId}`)
const webviewPreload = window.api.webviewPreloadPath

const effectiveUserAgent = computed(() => {
  const group = groupsStore.findGroup(props.childTab.groupId)
  return group?.userAgent || uiStore.defaultUserAgent || undefined
})

const handleFaviconUpdated = ((e: Event) => {
  const evt = e as Event & { favicons: string[] }
  if (evt.favicons?.length > 0) {
    topbarStore.setChildIconUrl(props.childTab.id, evt.favicons[0])
  }
}) as EventListener

const handleDidNavigate = ((e: Event) => {
  const evt = e as Event & { url: string }
  topbarStore.setChildCurrentUrl(props.childTab.id, evt.url)
  topbarStore.setChildCapture(props.childTab.id, undefined)
}) as EventListener

const handleDidNavigateInPage = ((e: Event) => {
  const evt = e as Event & { url: string }
  topbarStore.setChildCurrentUrl(props.childTab.id, evt.url)
}) as EventListener

const handleTitleUpdated = ((e: Event) => {
  const evt = e as Event & { title: string }
  topbarStore.setChildCurrentTitle(props.childTab.id, evt.title)
}) as EventListener

const handleIpcMessage = ((e: Event) => {
  const evt = e as Event & { channel: string; args: unknown[] }
  if (evt.channel === 'notification-click') {
    groupsStore.activateTab(props.childTab.parentTabId)
  } else if (evt.channel === 'zoom-change') {
    applyWebviewZoom(evt.args?.[0] as string, props.childTab.parentTabId)
  } else if (evt.channel === 'silo:open-external' && evt.args?.[0]) {
    window.api.openExternal(evt.args[0] as string)
  } else {
    handleCommonIpc(evt.channel, evt.args)
  }
}) as EventListener

// Camera / mic state, back / forward keys and held ⌘ — same for main and pop-up tabs
const handleCommonIpc = usePageMessages(
  () => webviewRef.value,
  (capture) => topbarStore.setChildCapture(props.childTab.id, capture)
)

function handleDidStartLoading(): void {
  topbarStore.setChildLoading(props.childTab.id, true)
}

function handleDidStopLoading(): void {
  topbarStore.setChildLoading(props.childTab.id, false)
}

// A new document (or a crashed one) can't still be capturing
function resetCapture(): void {
  topbarStore.setChildCapture(props.childTab.id, undefined)
}

const handleDidFailLoad = ((e: Event) => {
  const evt = e as Event & { errorDescription: string }
  console.error(`Child webview failed to load:`, evt.errorDescription)
}) as EventListener

const handleMediaStartedPlaying = (() => {
  topbarStore.setChildAudioPlaying(props.childTab.id, true)
}) as EventListener

const handleMediaPaused = (() => {
  topbarStore.setChildAudioPlaying(props.childTab.id, false)
}) as EventListener

const handleUpdateTargetUrl = ((e: Event) => {
  const evt = e as Event & { url: string }
  if (evt.url) {
    uiStore.setHoveredLinkUrl(evt.url)
  } else {
    uiStore.clearHoveredLinkUrl()
  }
}) as EventListener

function applyWebviewZoom(direction: string, tabId: string): void {
  const wv = webviewRef.value
  if (!wv) return
  const newLevel = wv.getZoomLevel() + (direction === 'in' ? 0.5 : -0.5)
  wv.setZoomLevel(newLevel)
  groupsStore.setTabZoomLevel(tabId, newLevel)
}

function setNotifEnabled(enabled: boolean): void {
  const wv = webviewRef.value
  if (!wv) return
  wv.executeJavaScript(`window.__siloNotifEnabled = ${enabled}`).catch(() => {})
}

// A pop-up tab opened in front takes keyboard focus once its page is there (App.vue focuses
// pages that already exist)
let firstDomReady = true

const handleDomReady = (() => {
  const wv = webviewRef.value
  if (!wv) return
  if (firstDomReady) {
    firstDomReady = false
    if (props.isActive) focusPage(wv)
  }
  const enabled = parentTab.value?.notificationsEnabled ?? true
  wv.executeJavaScript(getNotificationInjectionScript(enabled, props.childTab.parentTabId)).catch(() => {})
  if (parentTab.value?.isMuted) wv.setAudioMuted(true)
  wv.setZoomLevel(parentTab.value?.zoomLevel ?? 0)
  if (effectiveUserAgent.value) wv.setUserAgent(effectiveUserAgent.value)
}) as EventListener

watch(
  () => parentTab.value?.notificationsEnabled,
  (enabled) => {
    setNotifEnabled(enabled ?? true)
  }
)

watch(
  () => parentTab.value?.isMuted,
  (muted) => {
    const wv = webviewRef.value
    if (wv) wv.setAudioMuted(muted ?? false)
  }
)

watch(effectiveUserAgent, (ua) => {
  const wv = webviewRef.value
  if (!wv) return
  try {
    wv.setUserAgent(ua ?? '')
  } catch {
    // ignore — dom-ready will reapply on next load
  }
})

onMounted(() => {
  const wv = webviewRef.value
  if (!wv) return

  registerChild(props.childTab.id, wv)

  wv.addEventListener('page-favicon-updated', handleFaviconUpdated)
  wv.addEventListener('did-navigate', handleDidNavigate)
  wv.addEventListener('did-navigate-in-page', handleDidNavigateInPage)
  wv.addEventListener('page-title-updated', handleTitleUpdated)
  wv.addEventListener('ipc-message', handleIpcMessage)
  wv.addEventListener('did-fail-load', handleDidFailLoad)
  wv.addEventListener('media-started-playing', handleMediaStartedPlaying)
  wv.addEventListener('media-paused', handleMediaPaused)
  wv.addEventListener('dom-ready', handleDomReady)
  wv.addEventListener('update-target-url', handleUpdateTargetUrl)
  wv.addEventListener('did-start-loading', handleDidStartLoading)
  wv.addEventListener('did-stop-loading', handleDidStopLoading)
  wv.addEventListener('render-process-gone', resetCapture)
})

onUnmounted(() => {
  unregisterChild(props.childTab.id)
  topbarStore.setChildCapture(props.childTab.id, undefined)
  topbarStore.setChildLoading(props.childTab.id, false)
  const wv = webviewRef.value
  if (!wv) return

  wv.removeEventListener('page-favicon-updated', handleFaviconUpdated)
  wv.removeEventListener('did-navigate', handleDidNavigate)
  wv.removeEventListener('did-navigate-in-page', handleDidNavigateInPage)
  wv.removeEventListener('page-title-updated', handleTitleUpdated)
  wv.removeEventListener('ipc-message', handleIpcMessage)
  wv.removeEventListener('did-fail-load', handleDidFailLoad)
  wv.removeEventListener('media-started-playing', handleMediaStartedPlaying)
  wv.removeEventListener('media-paused', handleMediaPaused)
  wv.removeEventListener('dom-ready', handleDomReady)
  wv.removeEventListener('update-target-url', handleUpdateTargetUrl)
  wv.removeEventListener('did-start-loading', handleDidStartLoading)
  wv.removeEventListener('did-stop-loading', handleDidStopLoading)
  wv.removeEventListener('render-process-gone', resetCapture)
})
</script>

<template>
  <div
    :class="[
      'absolute inset-0',
      isActive ? 'z-10 visible' : uiStore.keepBackgroundTabsRendered ? 'z-0 visible' : 'z-0 invisible'
    ]"
  >
    <webview
      ref="webviewRef"
      :src="childTab.url"
      :partition="partition"
      :preload="webviewPreload"
      :data-child-tab-id="childTab.id"
      :useragent="effectiveUserAgent"
      class="w-full h-full"
      allowpopups
      webpreferences="backgroundThrottling=no"
    />
  </div>
</template>
